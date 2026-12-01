"""Daily Management Organizer: persistence, who may see what, carry-over, the report numbers and the Excel file."""
from datetime import datetime, timedelta, timezone
import re
from io import BytesIO
from pathlib import Path
from zipfile import ZipFile

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from sqlalchemy import select

from app.core.security import SESSION_COOKIE
from app.db.models import AuditEntry, Session as LoginSession, TodoSheetRow
from app.services import lead_xlsx, todo_register, todo_sheet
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


# ----------------------------------------------------------------------------------------------------------- activities (per module)

REAL_FILE = Path(r"M:\crm\Care_India_Daily_Organizer_Final-1.xlsx")
SHEET_URL = "/api/todo-sheet"


def workbook_bytes(rows, sheet=todo_sheet.REGISTER_SHEET, heading=None):
    return lead_xlsx.build_workbook([{"name": sheet, "rows": [heading or todo_sheet.REGISTER_HEADINGS, *rows], "header": True}])


def upload(api, data, day=TODAY, dry=True, user=None, name="organizer.xlsx"):
    form = {"date": day.isoformat(), "dryRun": "true" if dry else "false", **({"userId": user} if user else {})}
    return api.post(SHEET_URL + "/import", data=form, files={"file": (name, data, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")})


def test_each_module_has_its_own_activities_and_the_screen_uses_the_same_words():
    expected = {
        "recruitment": ["Client requirements", "Candidates", "Offers", "Visa", "Travel"],
        "admin": ["Staff", "Documents", "Office", "Compliance", "CRM"],
        "meetings": ["Clients", "Associates", "Government", "Internal"],
        "interviews": ["Client interviews", "Candidates", "Results", "Re-interviews"],
        "receivables": ["Invoices", "Client payments", "Overdue", "Collection"],
        "payables": ["Suppliers", "Associates", "Medical", "Expenses", "Due dates"],
    }
    assert {key: list(items) for key, items in todo_sheet.ACTIVITIES.items()} == expected
    # one source of truth: the screen's own list (frontend/src/screens/todos/sheet-model.ts) carries exactly these words
    source = (Path(__file__).resolve().parents[2] / "frontend" / "src" / "screens" / "todos" / "sheet-model.ts").read_text(encoding="utf-8")
    for section in todo_sheet.SECTIONS:
        block = re.search(r"key: '%s', label: '([^']+)', activities: \[([^\]]*)\]" % section["key"], source)
        assert block, section["key"]
        assert block.group(1) == section["label"]
        assert re.findall(r"'([^']+)'", block.group(2)) == section["activities"]


def test_activity_belongs_to_the_row_module(sheet_client):
    line = add(sheet_client, section="payables", activity="Medical")
    assert line["activity"] == "Medical"
    url = f"{SHEET_URL}/rows"
    assert sheet_client.post(url, json={"workDate": TODAY.isoformat(), "section": "payables", "client": "x", "activity": "Candidates"}).status_code == 422
    assert add(sheet_client, section="admin")["activity"] == ""
    # a line can be re-filed under another module: an activity that module does not have is dropped, one it has is kept
    moved = sheet_client.patch(f"{url}/{line['id']}", json={"section": "receivables"}).json()
    assert moved["section"] == "receivables" and moved["activity"] == ""
    again = sheet_client.patch(f"{url}/{line['id']}", json={"section": "meetings", "activity": "Clients"}).json()
    assert again["section"] == "meetings" and again["activity"] == "Clients" and again["position"] == 0
    assert sheet_client.patch(f"{url}/{line['id']}", json={"activity": "Invoices"}).status_code == 422
    assert sheet_client.patch(f"{url}/{line['id']}", json={"activity": ""}).json()["activity"] == ""
    report = sheet_client.get(f"{SHEET_URL}/report").json()
    assert {r["id"]: r["activity"] for r in report["rows"]}[line["id"]] == ""


def test_the_sheet_counts_equal_the_report_counts(sheet_client, workspace):
    seed(workspace, "owner", TODAY, "recruitment", "completed", datetime.now(timezone.utc))
    seed(workspace, "owner", TODAY, "payables")
    seed(workspace, "owner", YESTERDAY, "admin")
    seed(workspace, "other", TODAY, "meetings")
    mine = sheet_client.get(SHEET_URL, params={"date": TODAY.isoformat()}).json()["summary"]
    sheet_client.sign_in("manager")
    team = sheet_client.get(f"{SHEET_URL}/report", params={"rows": "false"}).json()["summary"]["byEmployee"]
    row = {p["id"]: p for p in team}["owner"]
    assert {k: row[k] for k in mine} == mine
    assert row["lastUpdate"] and {p["id"]: p for p in team}["admin"]["lastUpdate"] is None


# ---------------------------------------------------------------------------------------------------- the client's workbook: export

def test_client_format_download(sheet_client, workspace):
    add(sheet_client, section="payables", client="Visa Agency", status="completed", remarks="Line one\nLine two")
    add(sheet_client, section="recruitment", client="Al Ghurair, Dubai", purpose="Arrange air tickets for travelling workers", contact="Sabarish")
    response = sheet_client.get(f"{SHEET_URL}/register/export", params={"from": TODAY.isoformat(), "to": TODAY.isoformat()})
    assert response.status_code == 200 and f"daily-task-register-{TODAY.isoformat()}.xlsx" in response.headers["content-disposition"]
    import warnings
    import openpyxl
    with warnings.catch_warnings():
        warnings.simplefilter("ignore")
        book = openpyxl.load_workbook(BytesIO(response.content))
    assert book.sheetnames == ["Daily Task Register", "6 Modules & Activities"]
    register, modules = book["Daily Task Register"], book["6 Modules & Activities"]
    assert [c.value for c in register[1]] == ["Module", "Client / Vendor", "Purpose / Task", "To Whom to Contact", "Remarks", "Status (Pending / Completed)"]
    assert [register.column_dimensions[c].width for c in "ABCDEF"] == [25, 30, 43, 27, 48, 26]
    assert register.freeze_panes == "A2" and register.auto_filter.ref == "A1:F3"
    assert register["A1"].fill.fgColor.rgb.endswith("0876A8") and register["A1"].font.b
    assert [c.value for c in register[2]] == ["Recruitment Follow-up", "Al Ghurair, Dubai", "Arrange air tickets for travelling workers", "Sabarish", "Confirm names", "Pending"]
    assert [register.cell(3, c).value for c in (1, 2, 6)] == ["Payables", "Visa Agency", "Completed"]
    assert [c.value for c in modules[1]] == ["S.No", "Module", "Specific Activities"]
    assert [row[1].value for row in modules.iter_rows(min_row=2)] == [s["label"] for s in todo_sheet.SECTIONS]
    assert modules["C2"].value == "Client requirements • Candidates • Offers • Visa • Travel" and modules["A7"].value == 6
    # staff reach only their own lines; naming somebody else is refused
    sheet_client.sign_in("other")
    assert sheet_client.get(f"{SHEET_URL}/register/export", params={"userId": "owner"}).status_code == 403
    assert sheet_client.get(f"{SHEET_URL}/register/export", params={"from": "bad"}).status_code == 422


# ---------------------------------------------------------------------------------------------------- the client's workbook: import

def test_import_the_clients_real_file(sheet_client, workspace):
    if not REAL_FILE.exists():
        pytest.skip("the client's workbook is not on this machine")
    data = REAL_FILE.read_bytes()
    preview = upload(sheet_client, data).json()
    assert (preview["total"], preview["importable"], preview["skipped"], preview["unplaced"], preview["imported"]) == (5, 5, 0, 0, 0)
    assert {m["key"]: m["count"] for m in preview["byModule"]} == {"recruitment": 3, "admin": 0, "meetings": 0, "interviews": 0, "receivables": 2, "payables": 0}
    assert any("Receivables / Payables" in note for note in preview["notes"])
    with workspace() as db:
        assert db.scalar(select(TodoSheetRow).where(TodoSheetRow.owner_id == "owner")) is None  # a preview writes nothing
    done = upload(sheet_client, data, dry=False).json()
    assert done["imported"] == 5
    day = sheet_client.get(SHEET_URL, params={"date": TODAY.isoformat()}).json()
    rows = day["rows"]
    assert [r["section"] for r in rows].count("receivables") == 2 and [r["section"] for r in rows].count("recruitment") == 3
    first = next(r for r in rows if r["client"] == "Al Ghurair, Dubai")
    assert (first["purpose"], first["contact"], first["status"], first["createdByName"]) == ("Arrange air tickets for travelling workers", "Sabarish", "pending", "Owner")
    combined = next(r for r in rows if r["purpose"].startswith("Prepare estimated December"))
    assert combined["section"] == "receivables" and "[Receivables / Payables]" in combined["remarks"]
    # the same file again adds nothing: every line is already on the day
    again = upload(sheet_client, data, dry=False).json()
    assert (again["imported"], again["skipped"], again["importable"]) == (0, 5, 0)
    assert len(sheet_client.get(SHEET_URL, params={"date": TODAY.isoformat()}).json()["rows"]) == 5
    with workspace() as db:
        assert db.scalar(select(AuditEntry).where(AuditEntry.action == "Imported organizer lines"))


def test_import_status_places_and_refusals(sheet_client, workspace):
    heading = todo_sheet.REGISTER_HEADINGS
    data = workbook_bytes([
        ["Payables", "Visa Agency, Mumbai", "Pay stamping charges", "Accounts", "Due Friday", "Completed"],
        ["interviews", "Alpha, Doha", "6 electricians", "", "", ""],
        ["Meetings & Appointments", "Labour office", "Appointment", "Officer", "", "done"],
        ["Unknown module", "X", "Y", "", "", "Pending"],
        ["", "No module", "", "", "", "Pending"],
        ["Payables", "Y", "Z", "", "", "Maybe"],
        ["Payables", "", "", "", "", "Pending"],
        ["Admin Follow-up", "c" * 301, "", "", "", "Pending"],
        [None, None, None, None, None, None],
    ], heading=heading)
    preview = upload(sheet_client, data).json()
    assert (preview["total"], preview["importable"], preview["unplaced"]) == (8, 3, 5)
    reasons = {r["row"]: r["reason"] for r in preview["unplacedRows"]}
    assert "not one of the six modules" in reasons[5] and reasons[6] == "No module on this row." and "must be Pending or Completed" in reasons[7]
    assert "no client, task" in reasons[8] and "longer than 300" in reasons[9]
    done = upload(sheet_client, data, day=YESTERDAY, dry=False).json()
    assert done["imported"] == 3
    lines = sheet_client.get(SHEET_URL, params={"date": YESTERDAY.isoformat()}).json()["rows"]
    assert {r["client"]: r["status"] for r in lines} == {"Visa Agency, Mumbai": "completed", "Alpha, Doha": "pending", "Labour office": "completed"}
    assert next(r for r in lines if r["status"] == "completed" and r["client"] == "Visa Agency, Mumbai")["completedByName"] == "Owner"


def test_import_refuses_unusable_files_and_other_peoples_sheets(sheet_client, workspace):
    good_row = ["Payables", "A", "B", "", "", "Pending"]
    assert upload(sheet_client, b"").status_code == 422
    assert upload(sheet_client, b"just text, not a workbook").status_code == 422
    wrong_sheet = upload(sheet_client, workbook_bytes([good_row], sheet="Other sheet"))
    assert wrong_sheet.status_code == 422 and "Daily Task Register" in wrong_sheet.json()["detail"]
    wrong_columns = upload(sheet_client, workbook_bytes([["a", "b"]], heading=["Name", "Phone"]))
    assert wrong_columns.status_code == 422 and "Module" in wrong_columns.json()["detail"]
    empty = upload(sheet_client, workbook_bytes([]))
    assert empty.status_code == 200 and empty.json()["total"] == 0 and empty.json()["importable"] == 0
    too_many = upload(sheet_client, workbook_bytes([good_row] * (todo_sheet.MAX_IMPORT_ROWS + 1)))
    assert too_many.status_code == 422 and "at most" in too_many.json()["detail"]
    huge = upload(sheet_client, b"PK\x03\x04" + b"0" * (todo_sheet.MAX_IMPORT_BYTES + 10))
    assert huge.status_code == 413
    assert upload(sheet_client, workbook_bytes([good_row]), day=TODAY - timedelta(days=900)).status_code == 422
    # staff cannot fill somebody else's sheet; management can, and the lines are theirs with the manager's stamp
    assert upload(sheet_client, workbook_bytes([good_row]), user="other", dry=False).status_code == 403
    sheet_client.sign_in("manager")
    assert upload(sheet_client, workbook_bytes([good_row]), user="ghost").status_code == 404
    done = upload(sheet_client, workbook_bytes([good_row]), user="other", dry=False).json()
    assert done["imported"] == 1 and done["userName"] == "Other"
    with workspace() as db:
        row = db.scalar(select(TodoSheetRow).where(TodoSheetRow.owner_id == "other"))
        assert row.created_by_id == "manager" and row.section == "payables"
        assert db.scalar(select(TodoSheetRow).where(TodoSheetRow.owner_id == "manager")) is None
