"""Daily Management Organizer: persistence, who may see what, carry-over, the report numbers and the Excel file."""
from datetime import datetime, timedelta, timezone
from io import BytesIO
from zipfile import ZipFile

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from sqlalchemy import select

from app.core.security import SESSION_COOKIE
from app.db.models import AuditEntry, Session as LoginSession, TodoSheetRow
from app.services import todo_sheet
from test_database_naming import schema_database  # noqa: F401  (fixture)
from test_workflow_scheduler import workspace  # noqa: F401  (fixture)

TODAY = todo_sheet.agency_today()
YESTERDAY = TODAY - timedelta(days=1)
TWO_DAYS_AGO = TODAY - timedelta(days=2)


@pytest.fixture
def sheet_client(workspace):
    from app.api.routers import todo_sheet as router
    from app.db.session import get_db
    with workspace() as db:
        db.add_all([LoginSession(id="sheet-" + uid, user_id=uid, expires_at=datetime.now(timezone.utc) + timedelta(days=1))
                    for uid in ("admin", "manager", "owner", "other")])
        db.commit()
    app = FastAPI()
    app.include_router(router.router)

    def database():
        with workspace() as db:
            yield db
    app.dependency_overrides[get_db] = database
    with TestClient(app) as client:
        client.sign_in = lambda uid: client.cookies.set(SESSION_COOKIE, "sheet-" + uid)
        client.sign_in("owner")
        yield client


def add(api, day=TODAY, section="recruitment", **fields):
    body = {"workDate": day.isoformat(), "section": section, "client": "Al Ghurair, Dubai", "purpose": "Arrange air tickets",
            "contact": "Sabarish", "remarks": "Confirm names", **fields}
    response = api.post("/api/todo-sheet/rows", json=body)
    assert response.status_code == 201, response.text
    return response.json()


def seed(workspace, owner, day, section, status="pending", completed_at=None, client="X"):
    with workspace() as db:
        row = TodoSheetRow(owner_id=owner, work_date=day, section=section, client=client, status=status,
                           completed_at=completed_at, completed_by_id=owner if completed_at else None, created_by_id=owner, updated_by_id=owner)
        db.add(row)
        db.commit()
        return row.id


def test_entries_persist_and_are_stamped(sheet_client, workspace):
    line = add(sheet_client, section="admin")
    assert line["section"] == "admin" and line["status"] == "pending" and line["createdByName"] == "Owner" and line["position"] == 0
    assert add(sheet_client, section="admin")["position"] == 1
    sheet = sheet_client.get("/api/todo-sheet", params={"date": TODAY.isoformat()}).json()
    assert [r["id"] for r in sheet["rows"]][0] == line["id"] and sheet["summary"]["total"] == 2
    assert [s["key"] for s in sheet["sections"]] == ["recruitment", "admin", "meetings", "interviews", "receivables", "payables"]
    changed = sheet_client.patch(f"/api/todo-sheet/rows/{line['id']}", json={"remarks": "Tickets booked", "status": "completed"}).json()
    assert changed["remarks"] == "Tickets booked" and changed["status"] == "completed"
    assert changed["completedByName"] == "Owner" and changed["completedAt"] and changed["updatedByName"] == "Owner"
    reopened = sheet_client.patch(f"/api/todo-sheet/rows/{line['id']}", json={"status": "pending"}).json()
    assert reopened["completedAt"] is None and reopened["completedByName"] == ""
    assert sheet_client.delete(f"/api/todo-sheet/rows/{line['id']}").status_code == 204
    assert sheet_client.delete(f"/api/todo-sheet/rows/{line['id']}").status_code == 204
    with workspace() as db:
        assert db.get(TodoSheetRow, line["id"]) is None
        assert db.scalar(select(AuditEntry).where(AuditEntry.entity_id == line["id"], AuditEntry.action == "Deleted organizer line"))


def test_validation(sheet_client):
    url = "/api/todo-sheet/rows"
    base = {"workDate": TODAY.isoformat(), "section": "payables", "client": "Vendor"}
    assert sheet_client.post(url, json={**base, "section": "reminders"}).status_code == 422
    assert sheet_client.post(url, json={**base, "status": "done"}).status_code == 422
    assert sheet_client.post(url, json={**base, "client": "  "}).status_code == 422
    assert sheet_client.post(url, json={**base, "workDate": "2001-01-01"}).status_code == 422
    assert sheet_client.post(url, json={**base, "ownerId": "x"}).status_code == 422
    line = add(sheet_client)
    assert sheet_client.patch(f"{url}/{line['id']}", json={"status": None}).status_code == 422
    assert sheet_client.patch(f"{url}/{line['id']}", json={"client": "", "purpose": "", "contact": "", "remarks": ""}).status_code == 422
    assert sheet_client.get("/api/todo-sheet", params={"date": "2026-13-45"}).status_code == 422


def test_everybody_reads_their_own_and_only_management_reads_others(sheet_client):
    mine = add(sheet_client)
    sheet_client.sign_in("other")
    assert sheet_client.get("/api/todo-sheet", params={"userId": "owner"}).status_code == 403
    assert sheet_client.post("/api/todo-sheet/rows", json={"workDate": TODAY.isoformat(), "section": "admin", "client": "x", "userId": "owner"}).status_code == 403
    assert sheet_client.patch(f"/api/todo-sheet/rows/{mine['id']}", json={"remarks": "hack"}).status_code == 404
    assert sheet_client.delete(f"/api/todo-sheet/rows/{mine['id']}").status_code == 404
    assert sheet_client.get("/api/todo-sheet").json()["rows"] == []
    for boss in ("manager", "admin"):
        sheet_client.sign_in(boss)
        seen = sheet_client.get("/api/todo-sheet", params={"userId": "owner"}).json()
        assert [r["id"] for r in seen["rows"]] == [mine["id"]] and seen["userName"] == "Owner"
        patched = sheet_client.patch(f"/api/todo-sheet/rows/{mine['id']}", json={"remarks": f"Checked by {boss}"})
        assert patched.status_code == 200 and patched.json()["updatedByName"] == boss.title()
    assert sheet_client.get("/api/todo-sheet", params={"userId": "nobody"}).status_code == 404
    created = sheet_client.post("/api/todo-sheet/rows", json={"workDate": TODAY.isoformat(), "section": "admin", "client": "x", "userId": "other"})
    assert created.status_code == 201 and created.json()["ownerId"] == "other" and created.json()["createdByName"] == "Admin"


def test_pending_lines_carry_over_until_completed(sheet_client, workspace):
    old = seed(workspace, "owner", TWO_DAYS_AGO, "interviews")
    seed(workspace, "owner", TWO_DAYS_AGO, "interviews", "completed", datetime.now(timezone.utc) - timedelta(days=2))
    add(sheet_client, day=YESTERDAY)
    today = sheet_client.get("/api/todo-sheet", params={"date": TODAY.isoformat()}).json()
    flags = {r["id"]: (r["carried"], r["overdue"]) for r in today["rows"]}
    assert flags[old] == (True, True) and len(today["rows"]) == 2  # the old completed one is not carried
    assert today["summary"]["carried"] == 2 and today["summary"]["overdue"] == 2
    yesterday = sheet_client.get("/api/todo-sheet", params={"date": YESTERDAY.isoformat()}).json()
    assert {r["id"]: r["carried"] for r in yesterday["rows"]}[old] is True and len(yesterday["rows"]) == 2
    first_day = sheet_client.get("/api/todo-sheet", params={"date": TWO_DAYS_AGO.isoformat()}).json()
    assert len(first_day["rows"]) == 2 and not any(r["carried"] for r in first_day["rows"])
    # completing it: it leaves every later day, except the day it was completed on, and stays on its own day
    assert sheet_client.patch(f"/api/todo-sheet/rows/{old}", json={"status": "completed"}).status_code == 200
    today = sheet_client.get("/api/todo-sheet", params={"date": TODAY.isoformat()}).json()
    assert {r["id"]: (r["carried"], r["status"], r["overdue"]) for r in today["rows"]}[old] == (True, "completed", False)
    tomorrow = sheet_client.get("/api/todo-sheet", params={"date": (TODAY + timedelta(days=1)).isoformat()}).json()
    assert old not in {r["id"] for r in tomorrow["rows"]}
    assert old in {r["id"] for r in sheet_client.get("/api/todo-sheet", params={"date": TWO_DAYS_AGO.isoformat()}).json()["rows"]}


def test_report_numbers_per_section_and_person(sheet_client, workspace):
    done = datetime.now(timezone.utc)
    seed(workspace, "owner", TODAY, "recruitment", "completed", done)
    seed(workspace, "owner", TODAY, "recruitment")
    seed(workspace, "owner", TODAY, "payables")
    seed(workspace, "owner", YESTERDAY, "admin")                       # pending from yesterday: carried + overdue
    seed(workspace, "other", TODAY, "meetings", "completed", done)
    seed(workspace, "other", TWO_DAYS_AGO, "admin", "completed", done - timedelta(days=2))  # finished long ago: not in today's report
    sheet_client.sign_in("manager")
    report = sheet_client.get("/api/todo-sheet/report", params={"from": TODAY.isoformat(), "to": TODAY.isoformat()}).json()
    totals = report["summary"]["totals"]
    assert totals == {"total": 5, "completed": 2, "pending": 3, "carried": 1, "overdue": 1, "rate": 40}
    by_section = {s["key"]: s for s in report["summary"]["bySection"]}
    assert (by_section["recruitment"]["total"], by_section["recruitment"]["completed"], by_section["recruitment"]["rate"]) == (2, 1, 50)
    assert by_section["admin"]["carried"] == 1 and by_section["admin"]["overdue"] == 1
    assert by_section["interviews"]["total"] == 0 and by_section["interviews"]["rate"] == 0
    people = {e["id"]: e for e in report["summary"]["byEmployee"]}
    assert (people["owner"]["total"], people["owner"]["pending"], people["owner"]["overdue"]) == (4, 3, 1)
    assert (people["other"]["total"], people["other"]["completed"], people["other"]["rate"]) == (1, 1, 100)
    assert people["admin"]["total"] == 0 and "manager" in people  # everybody is listed, even with nothing written
    assert len(report["rows"]) == 5 and report["scope"] == "team"
    # a range: both days' lines, nothing is double counted, and "overdue" is relative to the last day
    wide = sheet_client.get("/api/todo-sheet/report", params={"from": TWO_DAYS_AGO.isoformat(), "to": TODAY.isoformat()}).json()
    assert wide["summary"]["totals"]["total"] == 6 and wide["period"]["days"] == 3
    assert wide["summary"]["totals"]["overdue"] == 1 and wide["summary"]["totals"]["carried"] == 0
    # one person, and the summary-only form
    one = sheet_client.get("/api/todo-sheet/report", params={"userId": "other", "rows": "false"}).json()
    assert one["scope"] == "person" and one["forName"] == "Other" and one["rows"] == [] and one["summary"]["totals"]["total"] == 1
    assert [e["id"] for e in one["summary"]["byEmployee"]] == ["other"]
    assert sheet_client.get("/api/todo-sheet/report", params={"userId": "ghost"}).status_code == 404
    assert sheet_client.get("/api/todo-sheet/report", params={"from": TODAY.isoformat(), "to": YESTERDAY.isoformat()}).status_code == 422
    assert sheet_client.get("/api/todo-sheet/report", params={"from": "2020-01-01", "to": TODAY.isoformat()}).status_code == 422


def test_staff_report_is_only_their_own(sheet_client, workspace):
    seed(workspace, "owner", TODAY, "admin")
    seed(workspace, "other", TODAY, "admin")
    report = sheet_client.get("/api/todo-sheet/report").json()
    assert report["scope"] == "person" and report["summary"]["totals"]["total"] == 1
    assert [e["id"] for e in report["summary"]["byEmployee"]] == ["owner"]
    assert sheet_client.get("/api/todo-sheet/report", params={"userId": "all"}).json()["summary"]["totals"]["total"] == 1
    assert sheet_client.get("/api/todo-sheet/report", params={"userId": "other"}).status_code == 403
    assert sheet_client.get("/api/todo-sheet/report/export", params={"userId": "other"}).status_code == 403


def test_excel_download(sheet_client, workspace):
    add(sheet_client, section="payables", client="=HYPERLINK(\"http://x\")", remarks="Line one\nLine two")
    seed(workspace, "owner", YESTERDAY, "admin", client="Carried vendor")
    sheet_client.sign_in("admin")
    response = sheet_client.get("/api/todo-sheet/report/export", params={"from": TODAY.isoformat(), "to": TODAY.isoformat()})
    assert response.status_code == 200
    assert response.headers["content-type"].startswith("application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")
    assert f"daily-organizer-{TODAY.isoformat()}.xlsx" in response.headers["content-disposition"]
    with ZipFile(BytesIO(response.content)) as book:
        names = book.namelist()
        assert sum(n.startswith("xl/worksheets/sheet") for n in names) == 8
        workbook = book.read("xl/workbook.xml").decode()
        for label in ("By employee", "By section", "1 Recruitment Follow-up", "6 Payables"):
            assert label in workbook
        payables = book.read("xl/worksheets/sheet8.xml").decode()
        admin = book.read("xl/worksheets/sheet4.xml").decode()
    assert "HYPERLINK" in payables and "<f>" not in payables  # text, never a formula
    assert "Carried vendor" in admin and "Pending" in admin
    assert sheet_client.get("/api/todo-sheet/report/export", params={"from": "x"}).status_code == 422
