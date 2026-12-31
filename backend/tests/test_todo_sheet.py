"""Daily Management Organizer: columns defined by the Admin/MD, persistence, who may see what, carry-over, the report numbers and the Excel files."""
from datetime import datetime, timedelta, timezone
from io import BytesIO
from pathlib import Path
from zipfile import ZipFile

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from sqlalchemy import delete, select

from app.core.security import SESSION_COOKIE
from app.db.models import AuditEntry, Session as LoginSession, Role, TodoSheetColumn, TodoSheetRow, User
from app.services import lead_xlsx, todo_register, todo_sheet
from test_database_naming import schema_database  # noqa: F401  (fixture)
from test_workflow_scheduler import workspace  # noqa: F401  (fixture)

TODAY = todo_sheet.agency_today()
YESTERDAY = TODAY - timedelta(days=1)
TWO_DAYS_AGO = TODAY - timedelta(days=2)
URL = "/api/todo-sheet"
XLSX_TYPE = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"


def _client(workspace, keep_passport=False):
    from app.api.routers import todo_sheet as router
    from app.db.session import get_db
    with workspace() as db:
        wipe = delete(TodoSheetColumn)
        db.execute(wipe.where(TodoSheetColumn.section != "passport") if keep_passport else wipe)   # Start the boxes empty (Passport: as migrated)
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


@pytest.fixture
def sheet_client(workspace):
    yield from _client(workspace)


@pytest.fixture
def passport_client(workspace):
    """Like sheet_client, but the Passport box keeps the columns migration 0083 preset."""
    yield from _client(workspace, keep_passport=True)


def column(api, section="recruitment", name="Client", kind="text", options=None, who="admin"):
    """An Admin creates a column (nothing is preset, so every test makes the columns it needs); the caller signs back in as the staff member."""
    api.sign_in(who)
    response = api.post(f"{URL}/columns", json={"section": section, "name": name, "kind": kind, **({"options": options} if options is not None else {})})
    api.sign_in("owner")
    assert response.status_code == 201, response.text
    return response.json()


def add(api, cells, day=TODAY, section="recruitment", **fields):
    response = api.post(f"{URL}/rows", json={"workDate": day.isoformat(), "section": section, "cells": cells, **fields})
    assert response.status_code == 201, response.text
    return response.json()


def seed(workspace, owner, day, section, status="pending", completed_at=None, client="X", cells=None):
    """A line straight in the database: with only `client` it is a line written before columns existed (a legacy line)."""
    with workspace() as db:
        row = TodoSheetRow(owner_id=owner, work_date=day, section=section, client=client if cells is None else "", cells=cells, status=status,
                           completed_at=completed_at, completed_by_id=owner if completed_at else None, created_by_id=owner, updated_by_id=owner)
        db.add(row)
        db.commit()
        return row.id


# ------------------------------------------------------------------------------------------------------------------- columns

def test_nothing_is_preset_and_everybody_shapes_the_shared_columns(sheet_client):
    sheet = sheet_client.get(URL).json()
    assert sheet["columns"] == {key: [] for key in todo_sheet.SECTION_KEYS} and sheet["rows"] == [] and sheet["catalog"] == []
    assert "activities" not in sheet["sections"][0]
    body = {"section": "admin", "name": "Staff", "kind": "text"}
    sheet_client.sign_in("owner")                                            # a recruiter shapes the shared boxes too (the owner asked for it)
    made = sheet_client.post(f"{URL}/columns", json=body)
    assert made.status_code == 201
    made = made.json()
    sheet_client.sign_in("other")                                            # every recruiter sees it, and may rename, reorder and delete it
    seen = sheet_client.get(URL).json()
    assert [c["name"] for c in seen["columns"]["admin"]] == ["Staff"] and seen["catalog"] == ["Staff"]
    assert sheet_client.patch(f"{URL}/columns/{made['id']}", json={"name": "Staff list"}).status_code == 200
    assert sheet_client.put(f"{URL}/columns/order", json={"section": "admin", "ids": [made["id"]]}).status_code == 200
    assert sheet_client.delete(f"{URL}/columns/{made['id']}").status_code == 204
    assert [d["name"] for d in sheet_client.get(URL).json()["deletedColumns"]] == ["Staff list"]
    assert sheet_client.post(f"{URL}/columns/{made['id']}/restore").status_code == 200
    assert sheet_client.patch(f"{URL}/columns/{made['id']}", json={"name": "Staff"}).status_code == 200
    sheet_client.sign_in("manager")                                           # the MD (manager) shapes columns too
    assert sheet_client.post(f"{URL}/columns", json={"section": "admin", "name": "Office"}).status_code == 201
    assert sheet_client.get(URL, params={"userId": "owner"}).json()["catalog"] == ["Office", "Staff"]


def test_add_rename_reorder_options_and_delete_a_column(sheet_client, workspace):
    sheet_client.sign_in("admin")
    a = sheet_client.post(f"{URL}/columns", json={"section": "payables", "name": "  Vendor  "}).json()
    b = sheet_client.post(f"{URL}/columns", json={"section": "payables", "name": "Amount", "kind": "number"}).json()
    c = sheet_client.post(f"{URL}/columns", json={"section": "payables", "name": "Mode", "kind": "dropdown", "options": ["Cash", " Bank ", "cash", ""]}).json()
    assert (a["name"], a["kind"], a["options"], a["position"]) == ("Vendor", "text", [], 0) and (b["position"], c["position"]) == (1, 2)
    assert c["options"] == ["Cash", "Bank"]
    # rename and options
    assert sheet_client.patch(f"{URL}/columns/{a['id']}", json={"name": "Vendor / Payee"}).json()["name"] == "Vendor / Payee"
    assert sheet_client.patch(f"{URL}/columns/{c['id']}", json={"options": ["Cash", "Bank", "UPI"]}).json()["options"] == ["Cash", "Bank", "UPI"]
    assert sheet_client.patch(f"{URL}/columns/{a['id']}", json={"options": ["x"]}).status_code == 422       # only a dropdown has options
    assert sheet_client.patch(f"{URL}/columns/{c['id']}", json={"options": []}).status_code == 422
    assert sheet_client.patch(f"{URL}/columns/{a['id']}", json={"kind": "date"}).status_code == 422            # the type is fixed
    assert sheet_client.patch(f"{URL}/columns/{a['id']}", json={"name": "amount"}).status_code == 422         # names are unique in a box, ignoring case
    assert sheet_client.patch(f"{URL}/columns/nothing", json={"name": "X"}).status_code == 404
    # reorder
    order = [c["id"], a["id"], b["id"]]
    assert [x["id"] for x in sheet_client.put(f"{URL}/columns/order", json={"section": "payables", "ids": order}).json()["columns"]] == order
    assert sheet_client.put(f"{URL}/columns/order", json={"section": "payables", "ids": order[:2]}).status_code == 422
    assert sheet_client.put(f"{URL}/columns/order", json={"section": "payables", "ids": [*order, order[0]]}).status_code == 422
    assert [x["id"] for x in sheet_client.get(URL).json()["columns"]["payables"]] == order
    # validation of a new column
    bad = [{"section": "payables", "name": "   "}, {"section": "payables", "name": "x" * 81}, {"section": "payables", "name": "Mode", "kind": "dropdown", "options": ["A"]},
           {"section": "payables", "name": "Pick", "kind": "dropdown"}, {"section": "payables", "name": "Pick", "kind": "dropdown", "options": [" "]},
           {"section": "nowhere", "name": "X"}, {"section": "payables", "name": "X", "kind": "money"}, {"section": "payables", "name": "X", "extra": 1}]
    assert [sheet_client.post(f"{URL}/columns", json=item).status_code for item in bad] == [422] * len(bad)
    assert sheet_client.post(f"{URL}/columns", json={"section": "receivables", "name": "Amount"}).status_code == 201   # same name in another box is fine
    # delete: hidden, not destroyed; deleting twice is harmless
    sheet_client.sign_in("owner")
    line = add(sheet_client, {a["id"]: "Medical centre", b["id"]: "1,250.50"}, section="payables")
    assert line["cells"] == {a["id"]: "Medical centre", b["id"]: "1250.5"}
    sheet_client.sign_in("admin")
    assert sheet_client.delete(f"{URL}/columns/{a['id']}").status_code == 204 and sheet_client.delete(f"{URL}/columns/{a['id']}").status_code == 204
    after = sheet_client.get(URL, params={"userId": "owner"}).json()
    assert [x["id"] for x in after["columns"]["payables"]] == [c["id"], b["id"]]
    assert after["rows"][0]["cells"] == {b["id"]: "1250.5"}
    with workspace() as db:
        assert db.get(TodoSheetColumn, a["id"]).deleted is True
        assert db.get(TodoSheetRow, line["id"]).cells[a["id"]] == "Medical centre"        # the stored value is still there
        assert {e.action for e in db.scalars(select(AuditEntry).where(AuditEntry.entity_type == "todo_sheet_column"))} == {"Added To Do column", "Changed To Do column", "Deleted To Do column"}
    assert sheet_client.get(URL).json()["catalog"].count("Vendor / Payee") == 1               # the catalog remembers names of deleted columns
    assert sheet_client.post(f"{URL}/columns", json={"section": "payables", "name": "Vendor / Payee"}).status_code == 201   # and the name is free again
    assert sheet_client.patch(f"{URL}/columns/{a['id']}", json={"name": "Back"}).status_code == 404


def test_a_deleted_column_is_not_resurrected_by_a_new_one_but_can_be_restored_on_request(sheet_client, workspace):
    old = column(sheet_client, "payables", "Vendor")
    line = add(sheet_client, {old["id"]: "Medical centre"}, section="payables")
    sheet_client.sign_in("admin")
    assert sheet_client.get(URL).json()["deletedColumns"] == []
    assert sheet_client.delete(f"{URL}/columns/{old['id']}").status_code == 204
    assert sheet_client.get(URL).json()["deletedColumns"] == [{"id": old["id"], "section": "payables", "name": "Vendor", "kind": "text"}]
    again = sheet_client.post(f"{URL}/columns", json={"section": "payables", "name": "Vendor"}).json()     # same name, new column: starts empty
    assert again["id"] != old["id"]
    shown = sheet_client.get(URL, params={"userId": "owner"}).json()["rows"][0]
    assert shown["cells"] == {}
    assert sheet_client.post(f"{URL}/columns/{old['id']}/restore").status_code == 422                       # its name is taken by the new column now
    assert sheet_client.delete(f"{URL}/columns/{again['id']}").status_code == 204
    back = sheet_client.post(f"{URL}/columns/{old['id']}/restore")
    assert back.status_code == 200 and back.json()["name"] == "Vendor" and back.json()["position"] == 2
    assert sheet_client.post(f"{URL}/columns/{old['id']}/restore").status_code == 200                       # restoring twice is harmless
    assert sheet_client.get(URL, params={"userId": "owner"}).json()["rows"][0]["cells"] == {old["id"]: "Medical centre"}   # the values are back
    assert [d["id"] for d in sheet_client.get(URL).json()["deletedColumns"]] == [again["id"]]
    assert sheet_client.post(f"{URL}/columns/nothing/restore").status_code == 404
    sheet_client.sign_in("owner")                                            # a recruiter sees the deleted columns too (to bring one back)
    assert [d["id"] for d in sheet_client.get(URL).json()["deletedColumns"]] == [again["id"]]
    with workspace() as db:
        assert db.get(TodoSheetRow, line["id"]).cells == {old["id"]: "Medical centre"}


# ---------------------------------------------------------------------------------------------------------------------- lines

def test_entries_persist_and_are_stamped(sheet_client, workspace):
    who = column(sheet_client, "admin", "Staff")
    note = column(sheet_client, "admin", "Remarks", "longtext")
    line = add(sheet_client, {who["id"]: "Priya", note["id"]: "Review attendance"}, section="admin")
    assert line["section"] == "admin" and line["status"] == "pending" and line["createdByName"] == "Owner" and line["position"] == 0 and line["legacy"] is None
    assert line["cells"] == {who["id"]: "Priya", note["id"]: "Review attendance"}
    assert add(sheet_client, {who["id"]: "Anand"}, section="admin")["position"] == 1
    sheet = sheet_client.get(URL, params={"date": TODAY.isoformat()}).json()
    assert [r["id"] for r in sheet["rows"]][0] == line["id"] and sheet["summary"]["total"] == 2
    assert [s["key"] for s in sheet["sections"]] == ["recruitment", "admin", "passport", "meetings", "interviews", "receivables", "payables"]
    changed = sheet_client.patch(f"{URL}/rows/{line['id']}", json={"cells": {note["id"]: "Done", who["id"]: ""}, "status": "completed"}).json()
    assert changed["cells"] == {note["id"]: "Done"} and changed["status"] == "completed"       # an empty value clears a cell, the others stay
    assert changed["completedByName"] == "Owner" and changed["completedAt"] and changed["updatedByName"] == "Owner"
    reopened = sheet_client.patch(f"{URL}/rows/{line['id']}", json={"status": "pending"}).json()
    assert reopened["completedAt"] is None and reopened["completedByName"] == "" and reopened["cells"] == {note["id"]: "Done"}
    assert sheet_client.delete(f"{URL}/rows/{line['id']}").status_code == 204 and sheet_client.delete(f"{URL}/rows/{line['id']}").status_code == 204
    with workspace() as db:
        assert db.get(TodoSheetRow, line["id"]) is None
        assert db.scalar(select(AuditEntry).where(AuditEntry.entity_id == line["id"], AuditEntry.action == "Deleted organizer line"))


def test_values_are_checked_by_the_columns_type(sheet_client):
    text = column(sheet_client, "meetings", "With")
    long = column(sheet_client, "meetings", "Notes", "longtext")
    pick = column(sheet_client, "meetings", "Mode", "dropdown", ["In person", "Online"])
    when = column(sheet_client, "meetings", "On", "date")
    cost = column(sheet_client, "meetings", "Cost", "number")
    other = column(sheet_client, "interviews", "Candidate")
    ok = add(sheet_client, {text["id"]: " Labour office ", pick["id"]: "online", when["id"]: "2026-12-05", cost["id"]: "1,000.00"}, section="meetings")
    assert ok["cells"] == {text["id"]: "Labour office", pick["id"]: "Online", when["id"]: "2026-12-05", cost["id"]: "1000"}
    rows = f"{URL}/rows"
    base = {"workDate": TODAY.isoformat(), "section": "meetings"}
    refused = [{text["id"]: "x" * 301}, {long["id"]: "x" * 4001}, {pick["id"]: "Phone"}, {when["id"]: "05/12/2026"}, {when["id"]: "2026-13-45"},
               {cost["id"]: "abc"}, {cost["id"]: "NaN"}, {cost["id"]: "1" * 41}, {other["id"]: "wrong box"}, {"no-such-column": "x"}]
    for cells in refused:
        assert sheet_client.post(rows, json={**base, "cells": cells}).status_code == 422, cells
    assert sheet_client.post(rows, json={**base, "cells": {text["id"]: "  "}}).status_code == 422                 # "Type something in the line first"
    assert sheet_client.post(rows, json={**base, "cells": {}}).status_code == 422
    assert sheet_client.post(rows, json={**base, "cells": {long["id"]: "x" * 4000}}).status_code == 201
    assert sheet_client.post(rows, json={**base, "cells": {cost["id"]: 12.5}}).json()["cells"] == {cost["id"]: "12.5"}   # numbers may arrive as JSON numbers
    assert sheet_client.post(rows, json={**base, "section": "payables", "cells": {text["id"]: "x"}}).status_code == 422   # that box has no columns, and not this one's
    assert sheet_client.post(rows, json={**base, "section": "payables", "cells": {}}).status_code == 422
    assert sheet_client.post(rows, json={**base, "section": "reminders", "cells": {text["id"]: "x"}}).status_code == 422
    assert sheet_client.post(rows, json={**base, "cells": {text["id"]: "x"}, "status": "done"}).status_code == 422
    assert sheet_client.post(rows, json={**base, "cells": {text["id"]: "x"}, "workDate": "2001-01-01"}).status_code == 422
    assert sheet_client.post(rows, json={**base, "cells": {text["id"]: "x"}, "ownerId": "x"}).status_code == 422
    assert sheet_client.post(rows, json={**base, "cells": {text["id"]: "x"}, "client": "old field"}).status_code == 422   # the fixed fields are gone from the API
    assert sheet_client.patch(f"{rows}/{ok['id']}", json={"status": None}).status_code == 422
    assert sheet_client.patch(f"{rows}/{ok['id']}", json={"cells": {pick["id"]: "Phone"}}).status_code == 422
    assert sheet_client.patch(f"{rows}/{ok['id']}", json={"cells": {other["id"]: "x"}}).status_code == 422
    assert sheet_client.patch(f"{rows}/{ok['id']}", json={"cells": {k: "" for k in ok["cells"]}}).status_code == 422   # a line cannot be emptied
    assert sheet_client.get(URL, params={"date": "2026-13-45"}).status_code == 422


def test_everybody_reads_their_own_and_only_management_reads_others(sheet_client):
    name = column(sheet_client, "recruitment", "Client")
    admin_name = column(sheet_client, "admin", "Staff")
    mine = add(sheet_client, {name["id"]: "Al Ghurair"})
    sheet_client.sign_in("other")
    assert sheet_client.get(URL, params={"userId": "owner"}).status_code == 403
    assert sheet_client.post(f"{URL}/rows", json={"workDate": TODAY.isoformat(), "section": "admin", "cells": {admin_name["id"]: "x"}, "userId": "owner"}).status_code == 403
    assert sheet_client.patch(f"{URL}/rows/{mine['id']}", json={"cells": {name["id"]: "hack"}}).status_code == 404
    assert sheet_client.delete(f"{URL}/rows/{mine['id']}").status_code == 404
    assert sheet_client.get(URL).json()["rows"] == []
    for boss in ("manager", "admin"):
        sheet_client.sign_in(boss)
        seen = sheet_client.get(URL, params={"userId": "owner"}).json()
        assert [r["id"] for r in seen["rows"]] == [mine["id"]] and seen["userName"] == "Owner"
        patched = sheet_client.patch(f"{URL}/rows/{mine['id']}", json={"cells": {name["id"]: f"Checked by {boss}"}})
        assert patched.status_code == 200 and patched.json()["updatedByName"] == boss.title()
    assert sheet_client.get(URL, params={"userId": "nobody"}).status_code == 404
    created = sheet_client.post(f"{URL}/rows", json={"workDate": TODAY.isoformat(), "section": "admin", "cells": {admin_name["id"]: "x"}, "userId": "other"})
    assert created.status_code == 201 and created.json()["ownerId"] == "other" and created.json()["createdByName"] == "Admin"


def test_lines_written_before_the_columns_existed_are_kept_and_served_as_legacy(sheet_client, workspace):
    old = seed(workspace, "owner", TODAY, "recruitment", client="Al Ghurair")
    with workspace() as db:
        row = db.get(TodoSheetRow, old)
        row.purpose, row.remarks, row.activity = "Arrange tickets", "Confirm names", "Travel"
        db.commit()
    day = sheet_client.get(URL, params={"date": TODAY.isoformat()}).json()
    line = day["rows"][0]
    assert line["cells"] == {} and line["legacy"] == {"activity": "Travel", "client": "Al Ghurair", "purpose": "Arrange tickets", "contact": "", "remarks": "Confirm names"}
    assert day["summary"]["total"] == 1                                       # it still counts and still carries over
    done = sheet_client.patch(f"{URL}/rows/{old}", json={"status": "completed"}).json()
    assert done["status"] == "completed" and done["legacy"]["client"] == "Al Ghurair"
    name = column(sheet_client, "recruitment", "Client")
    both = sheet_client.patch(f"{URL}/rows/{old}", json={"cells": {name["id"]: "New words"}}).json()
    assert both["cells"] == {name["id"]: "New words"} and both["legacy"]["client"] == "Al Ghurair"     # nothing of the old line is lost
    assert sheet_client.patch(f"{URL}/rows/{old}", json={"cells": {name["id"]: ""}}).status_code == 200  # the legacy words keep it from being "empty"
    assert sheet_client.delete(f"{URL}/rows/{old}").status_code == 204


def test_pending_lines_carry_over_until_completed(sheet_client, workspace):
    name = column(sheet_client, "interviews", "Who")
    old = seed(workspace, "owner", TWO_DAYS_AGO, "interviews")
    seed(workspace, "owner", TWO_DAYS_AGO, "interviews", "completed", datetime.now(timezone.utc) - timedelta(days=2))
    add(sheet_client, {name["id"]: "Candidate batch"}, day=YESTERDAY, section="interviews")
    today = sheet_client.get(URL, params={"date": TODAY.isoformat()}).json()
    flags = {r["id"]: (r["carried"], r["overdue"]) for r in today["rows"]}
    assert flags[old] == (True, True) and len(today["rows"]) == 2  # the old completed one is not carried
    assert today["summary"]["carried"] == 2 and today["summary"]["overdue"] == 2
    yesterday = sheet_client.get(URL, params={"date": YESTERDAY.isoformat()}).json()
    assert old not in {r["id"] for r in yesterday["rows"]} and len(yesterday["rows"]) == 1      # a past day shows what was created or completed that day
    first_day = sheet_client.get(URL, params={"date": TWO_DAYS_AGO.isoformat()}).json()
    assert len(first_day["rows"]) == 2 and not any(r["carried"] for r in first_day["rows"])
    # Interviews still show on the day they were completed and on their original day.
    assert sheet_client.patch(f"{URL}/rows/{old}", json={"status": "completed"}).status_code == 200
    today = sheet_client.get(URL, params={"date": TODAY.isoformat()}).json()
    assert {r["id"]: (r["carried"], r["status"], r["overdue"]) for r in today["rows"]}[old] == (True, "completed", False)
    tomorrow = sheet_client.get(URL, params={"date": (TODAY + timedelta(days=1)).isoformat()}).json()
    assert old not in {r["id"] for r in tomorrow["rows"]}
    assert old in {r["id"] for r in sheet_client.get(URL, params={"date": TWO_DAYS_AGO.isoformat()}).json()["rows"]}


def ids(api, day, user=None):
    params = {"date": day.isoformat(), **({"userId": user} if user else {})}
    return {r["id"]: r for r in api.get(URL, params=params).json()["rows"]}


def test_the_day_rules_created_completed_carried_reopened_and_past(sheet_client, workspace):
    """Recruitment lines stay on their creation day and appear on later days only while pending."""
    tomorrow = TODAY + timedelta(days=1)
    name = column(sheet_client, "recruitment", "Client")
    pending = seed(workspace, "owner", TWO_DAYS_AGO, "recruitment")                       # created 2 days ago, still Pending
    finished_then = seed(workspace, "owner", TWO_DAYS_AGO, "recruitment", "completed", datetime.now(timezone.utc) - timedelta(days=2))
    made_today = add(sheet_client, {name["id"]: "Today's line"})["id"]
    # created-day visibility: a line is on its own day, whatever its status
    assert {pending, finished_then} <= set(ids(sheet_client, TWO_DAYS_AGO))
    assert made_today in ids(sheet_client, TODAY) and made_today not in ids(sheet_client, YESTERDAY)
    # completed lines of an earlier day never show on a later day; Pending ones carry over, flagged
    today = ids(sheet_client, TODAY)
    assert finished_then not in today and today[pending]["carried"] is True and today[pending]["overdue"] is True
    assert today[made_today]["carried"] is False
    # Completing the carried line removes it from later sheets immediately.
    done = sheet_client.patch(f"{URL}/rows/{pending}", json={"status": "completed"}).json()
    assert done["status"] == "completed" and done["completedAt"] and done["carried"] is False       # a single-line read: its own day
    today = ids(sheet_client, TODAY)
    assert pending not in today
    assert pending not in ids(sheet_client, tomorrow) and made_today in ids(sheet_client, tomorrow)   # made_today is still Pending
    assert pending not in ids(sheet_client, YESTERDAY)                                              # yesterday had neither created nor completed it
    assert pending in ids(sheet_client, TWO_DAYS_AGO)                                               # but its creation day still has it, now Completed
    # reopening: Pending again, carried from its original day, back on every day from tomorrow
    reopened = sheet_client.patch(f"{URL}/rows/{pending}", json={"status": "pending"}).json()
    assert reopened["status"] == "pending" and reopened["completedAt"] is None
    again = ids(sheet_client, tomorrow)[pending]
    assert (again["carried"], again["status"], again["workDate"]) == (True, "pending", TWO_DAYS_AGO.isoformat())
    # a past day shows only what happened on it (no carry-over reconstruction): yesterday has nothing
    assert ids(sheet_client, YESTERDAY) == {}
    # management follows the same rules for somebody else's sheet
    sheet_client.sign_in("manager")
    assert set(ids(sheet_client, tomorrow, "owner")) == {pending, made_today} and ids(sheet_client, YESTERDAY, "owner") == {}


def test_a_completion_belongs_to_the_agency_day_at_the_midnight_boundary(sheet_client, workspace):
    from datetime import time
    zone = lead_xlsx.agency_zone()
    tomorrow = TODAY + timedelta(days=1)
    # Interviews: a box where a completion counts on the day it happened (a completed follow-up belongs to its own day only, see below)
    before_midnight = seed(workspace, "owner", YESTERDAY, "interviews", "completed", datetime.combine(TODAY, time(23, 50), zone))
    after_midnight = seed(workspace, "owner", YESTERDAY, "interviews", "completed", datetime.combine(tomorrow, time(0, 10), zone))
    follow_up = seed(workspace, "owner", YESTERDAY, "recruitment", "completed", datetime.combine(TODAY, time(23, 50), zone))
    assert set(ids(sheet_client, TODAY)) == {before_midnight}                    # completed at 23:50 on the 1st: it is the 1st's line, not the 2nd's
    assert set(ids(sheet_client, tomorrow)) == {after_midnight}                   # completed at 00:10 on the 2nd: the 2nd's line only
    assert set(ids(sheet_client, YESTERDAY)) == {before_midnight, after_midnight, follow_up}   # created yesterday: shown on its own day
    report = sheet_client.get(f"{URL}/report", params={"from": TODAY.isoformat(), "to": tomorrow.isoformat()}).json()
    assert {r["id"] for r in report["rows"]} == {before_midnight, after_midnight}       # the follow-up is on no sheet of these days, nor here


def test_report_totals_equal_what_the_sheets_show_for_the_same_days(sheet_client, workspace):
    done = datetime.now(timezone.utc)
    name = column(sheet_client, "admin", "Task")
    seed(workspace, "owner", TWO_DAYS_AGO, "admin")                                   # Pending, carried
    seed(workspace, "owner", TWO_DAYS_AGO, "admin", "completed", done - timedelta(days=2))   # finished long ago: nowhere today
    seed(workspace, "owner", YESTERDAY, "admin", "completed", done)                    # a follow-up created yesterday, completed today: yesterday's line only
    seed(workspace, "owner", YESTERDAY, "interviews", "completed", done)               # an interview created yesterday, completed today: on both days
    add(sheet_client, {name["id"]: "Created today"}, section="admin", status="completed")
    for day in (YESTERDAY, TODAY):
        sheet = sheet_client.get(URL, params={"date": day.isoformat()}).json()
        sheet_client.sign_in("manager")
        report = sheet_client.get(f"{URL}/report", params={"from": day.isoformat(), "to": day.isoformat(), "userId": "owner"}).json()
        sheet_client.sign_in("owner")
        assert report["summary"]["totals"] == sheet["summary"] and {r["id"] for r in report["rows"]} == {r["id"] for r in sheet["rows"]}
    today = sheet["summary"]                                                            # the last pass was today's sheet
    assert (today["total"], today["completed"], today["carried"]) == (3, 2, 2)         # carried Pending + the interview + today's line
    sheet_client.sign_in("manager")
    wide = sheet_client.get(f"{URL}/report", params={"from": TWO_DAYS_AGO.isoformat(), "to": TODAY.isoformat(), "userId": "owner"}).json()["summary"]["totals"]
    assert wide["total"] == 5 and wide["completed"] == 4 and wide["pending"] == 1      # each line once, whichever days it showed on


# ---------------------------------------------------------------------------------------------------------------------- report

def test_report_numbers_per_section_and_person(sheet_client, workspace):
    done = datetime.now(timezone.utc)
    seed(workspace, "owner", TODAY, "recruitment", "completed", done)
    seed(workspace, "owner", TODAY, "recruitment")
    seed(workspace, "owner", TODAY, "payables")
    seed(workspace, "owner", YESTERDAY, "admin")                       # pending from yesterday: carried + overdue
    seed(workspace, "other", TODAY, "meetings", "completed", done)
    seed(workspace, "other", TWO_DAYS_AGO, "admin", "completed", done - timedelta(days=2))  # finished long ago: not in today's report
    sheet_client.sign_in("manager")
    report = sheet_client.get(f"{URL}/report", params={"from": TODAY.isoformat(), "to": TODAY.isoformat()}).json()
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
    assert len(report["rows"]) == 5 and report["scope"] == "team" and set(report["columns"]) == set(todo_sheet.SECTION_KEYS)
    # a range: both days' lines, nothing is double counted, and "overdue" is relative to the last day
    wide = sheet_client.get(f"{URL}/report", params={"from": TWO_DAYS_AGO.isoformat(), "to": TODAY.isoformat()}).json()
    assert wide["summary"]["totals"]["total"] == 6 and wide["period"]["days"] == 3
    assert wide["summary"]["totals"]["overdue"] == 1 and wide["summary"]["totals"]["carried"] == 0
    # one person, and the summary-only form
    one = sheet_client.get(f"{URL}/report", params={"userId": "other", "rows": "false"}).json()
    assert one["scope"] == "person" and one["forName"] == "Other" and one["rows"] == [] and one["summary"]["totals"]["total"] == 1
    assert [e["id"] for e in one["summary"]["byEmployee"]] == ["other"]
    assert sheet_client.get(f"{URL}/report", params={"userId": "ghost"}).status_code == 404
    assert sheet_client.get(f"{URL}/report", params={"from": TODAY.isoformat(), "to": YESTERDAY.isoformat()}).status_code == 422
    assert sheet_client.get(f"{URL}/report", params={"from": "2020-01-01", "to": TODAY.isoformat()}).status_code == 422


def test_the_report_lines_carry_the_boxes_own_columns(sheet_client):
    name = column(sheet_client, "receivables", "Client")
    amount = column(sheet_client, "receivables", "Amount", "number")
    add(sheet_client, {name["id"]: "Care India", amount["id"]: "4500"}, section="receivables")
    sheet_client.sign_in("manager")
    report = sheet_client.get(f"{URL}/report").json()
    assert [c["name"] for c in report["columns"]["receivables"]] == ["Client", "Amount"] and report["columns"]["payables"] == []
    assert report["rows"][0]["cells"] == {name["id"]: "Care India", amount["id"]: "4500"}


def test_staff_report_is_only_their_own(sheet_client, workspace):
    seed(workspace, "owner", TODAY, "admin")
    seed(workspace, "other", TODAY, "admin")
    report = sheet_client.get(f"{URL}/report").json()
    assert report["scope"] == "person" and report["summary"]["totals"]["total"] == 1
    assert [e["id"] for e in report["summary"]["byEmployee"]] == ["owner"]
    assert sheet_client.get(f"{URL}/report", params={"userId": "all"}).json()["summary"]["totals"]["total"] == 1
    assert sheet_client.get(f"{URL}/report", params={"userId": "other"}).status_code == 403
    assert sheet_client.get(f"{URL}/report/export", params={"userId": "other"}).status_code == 403


def test_the_sheet_counts_equal_the_report_counts(sheet_client, workspace):
    seed(workspace, "owner", TODAY, "recruitment", "completed", datetime.now(timezone.utc))
    seed(workspace, "owner", TODAY, "payables")
    seed(workspace, "owner", YESTERDAY, "admin")
    seed(workspace, "other", TODAY, "meetings")
    mine = sheet_client.get(URL, params={"date": TODAY.isoformat()}).json()["summary"]
    sheet_client.sign_in("manager")
    team = sheet_client.get(f"{URL}/report", params={"rows": "false"}).json()["summary"]["byEmployee"]
    row = {p["id"]: p for p in team}["owner"]
    assert {k: row[k] for k in mine} == mine
    assert row["lastUpdate"] and {p["id"]: p for p in team}["admin"]["lastUpdate"] is None


# ---------------------------------------------------------------------------------------------------------------------- Excel

def load_book(content):
    import warnings
    import openpyxl
    with warnings.catch_warnings():
        warnings.simplefilter("ignore")
        return openpyxl.load_workbook(BytesIO(content))


def test_report_workbook_has_one_sheet_per_box_with_that_boxes_columns(sheet_client, workspace):
    vendor = column(sheet_client, "payables", "Vendor")
    amount = column(sheet_client, "payables", "Amount", "number")
    admin_col = column(sheet_client, "admin", "Office")
    add(sheet_client, {vendor["id"]: "=HYPERLINK(\"http://x\")", amount["id"]: "1250.5"}, section="payables")
    seed(workspace, "owner", YESTERDAY, "admin", client="Carried vendor")
    sheet_client.sign_in("admin")
    response = sheet_client.get(f"{URL}/report/export", params={"from": TODAY.isoformat(), "to": TODAY.isoformat()})
    assert response.status_code == 200 and response.headers["content-type"].startswith(XLSX_TYPE)
    assert f"daily-organizer-{TODAY.isoformat()}.xlsx" in response.headers["content-disposition"]
    with ZipFile(BytesIO(response.content)) as book:
        assert sum(n.startswith("xl/worksheets/sheet") for n in book.namelist()) == 9
        assert "<f>" not in book.read("xl/worksheets/sheet9.xml").decode()        # text, never a formula
    sheets = load_book(response.content)
    assert sheets.sheetnames[:2] == ["By employee", "By section"] and sheets.sheetnames[2:] == [f"{i} {s['label']}" for i, s in enumerate(todo_sheet.SECTIONS, 1)]
    payables = sheets["7 Payables"]
    assert [c.value for c in payables[1]][:5] == ["Employee", "Date", "Vendor", "Amount", "Status"]
    assert payables["C2"].value == '=HYPERLINK("http://x")' and payables["D2"].value == 1250.5 and payables["E2"].value == "Pending"
    admin = sheets["2 Admin Follow-up"]
    assert [c.value for c in admin[1]][:4] == ["Employee", "Date", "Office", "Status"]
    assert [c.value for c in admin[2]][3:5] == ["Pending", "Carried vendor"]          # the legacy line keeps its words in "Earlier entry"
    assert [c.value for c in sheets["1 Recruitment Follow-up"][1]][:3] == ["Employee", "Date", "Status"]    # a box without columns: Status only
    assert sheet_client.get(f"{URL}/report/export", params={"from": "x"}).status_code == 422


def test_download_writes_each_boxes_own_columns_and_status(sheet_client):
    vendor = column(sheet_client, "payables", "Vendor")
    notes = column(sheet_client, "payables", "Notes", "longtext")
    who = column(sheet_client, "recruitment", "Client")
    add(sheet_client, {vendor["id"]: "Visa Agency", notes["id"]: "Line one\nLine two"}, section="payables", status="completed")
    add(sheet_client, {who["id"]: "Al Ghurair, Dubai"})
    response = sheet_client.get(f"{URL}/register/export", params={"from": TODAY.isoformat(), "to": TODAY.isoformat()})
    assert response.status_code == 200 and f"daily-organizer-sheets-{TODAY.isoformat()}.xlsx" in response.headers["content-disposition"]
    book = load_book(response.content)
    assert book.sheetnames == [s["label"] for s in todo_sheet.SECTIONS]
    assert [c.value for c in book["Payables"][1]] == ["Vendor", "Notes", "Status"]
    assert [c.value for c in book["Payables"][2]] == ["Visa Agency", "Line one\nLine two", "Completed"]
    assert [c.value for c in book["Recruitment Follow-up"][1]] == ["Client", "Status"] and [c.value for c in book["Recruitment Follow-up"][2]] == ["Al Ghurair, Dubai", "Pending"]
    assert [c.value for c in book["Interviews"][1]] == ["Status"]
    assert book["Payables"]["A1"].fill.fgColor.rgb.endswith("0876A8") and book["Payables"].freeze_panes == "A2"
    wide = load_book(sheet_client.get(f"{URL}/register/export", params={"from": YESTERDAY.isoformat(), "to": TODAY.isoformat()}).content)
    assert [c.value for c in wide["Payables"][1]] == ["Date", "Vendor", "Notes", "Status"]      # a range adds the Date column
    sheet_client.sign_in("manager")
    team = load_book(sheet_client.get(f"{URL}/register/export").content)
    assert [c.value for c in team["Payables"][1]] == ["Employee", "Vendor", "Notes", "Status"] and team["Payables"]["A2"].value == "Owner"
    sheet_client.sign_in("other")
    assert sheet_client.get(f"{URL}/register/export", params={"userId": "owner"}).status_code == 403
    assert sheet_client.get(f"{URL}/register/export", params={"from": "bad"}).status_code == 422


# ---------------------------------------------------------------------------------------------------------------------- import

REAL_FILE = Path(r"M:\crm\Care_India_Daily_Organizer_Final-1.xlsx")


def workbook_bytes(rows, sheet="Payables", heading=None):
    return lead_xlsx.build_workbook([{"name": sheet, "rows": [heading or ["Vendor", "Amount", "Status"], *rows], "header": True}])


def upload(api, data, day=TODAY, dry=True, user=None, create=False, name="organizer.xlsx", section=None):
    form = {"date": day.isoformat(), "dryRun": "true" if dry else "false", "createColumns": "true" if create else "false", **({"userId": user} if user else {})}
    if section:
        form["section"] = section
    return api.post(f"{URL}/import", data=form, files={"file": (name, data, XLSX_TYPE)})


def test_import_the_clients_real_file_creating_the_missing_columns(sheet_client, workspace):
    if not REAL_FILE.exists():
        pytest.skip("the client's workbook is not on this machine")
    data = REAL_FILE.read_bytes()
    sheet_client.sign_in("admin")
    plain = upload(sheet_client, data).json()                                 # boxes have no columns yet: nothing can be placed, and it says why
    assert (plain["importable"], plain["unplaced"], plain["canCreateColumns"]) == (0, 5, True)
    assert {(m["label"], m["name"]) for m in plain["missingColumns"]} >= {("Recruitment Follow-up", "Client / Vendor"), ("Receivables", "Remarks")}
    preview = upload(sheet_client, data, create=True).json()
    assert (preview["total"], preview["importable"], preview["skipped"], preview["unplaced"], preview["imported"]) == (5, 5, 0, 0, 0)
    assert {m["key"]: m["count"] for m in preview["byModule"]} == {"recruitment": 3, "admin": 0, "passport": 0, "meetings": 0, "interviews": 0, "receivables": 2, "payables": 0}
    assert any("Receivables / Payables" in note for note in preview["notes"]) and any("only lists activities" in note for note in preview["notes"])
    assert {m["name"] for m in preview["missingColumns"]} == {"Client / Vendor", "Purpose / Task", "To Whom to Contact", "Remarks"}
    with workspace() as db:
        assert db.scalar(select(TodoSheetRow).where(TodoSheetRow.owner_id == "admin")) is None and db.scalar(select(TodoSheetColumn)) is None   # a preview writes nothing
    done = upload(sheet_client, data, dry=False, create=True).json()
    assert (done["imported"], done["createdColumns"]) == (5, 8)
    day = sheet_client.get(URL, params={"date": TODAY.isoformat()}).json()
    names = {s: [c["name"] for c in cols] for s, cols in day["columns"].items()}
    assert names["recruitment"] == ["Client / Vendor", "Purpose / Task", "To Whom to Contact", "Remarks"] == names["receivables"] and names["payables"] == []
    ident = {c["name"]: c["id"] for c in day["columns"]["recruitment"]}
    first = next(r for r in day["rows"] if r["cells"].get(ident["Client / Vendor"]) == "Al Ghurair, Dubai")
    assert (first["cells"][ident["Purpose / Task"]], first["cells"][ident["To Whom to Contact"]], first["status"], first["createdByName"]) == ("Arrange air tickets for travelling workers", "Sabarish", "pending", "Admin")
    assert len([r for r in day["rows"] if r["section"] == "receivables"]) == 2 and len(day["rows"]) == 5
    # the same file again adds nothing: every line is already on the day, and no column is made twice
    again = upload(sheet_client, data, dry=False, create=True).json()
    assert (again["imported"], again["skipped"], again["createdColumns"]) == (0, 5, 0)
    with workspace() as db:
        assert len(db.scalars(select(TodoSheetColumn)).all()) == 8
        assert db.scalar(select(AuditEntry).where(AuditEntry.action == "Imported organizer lines"))
    # and a download of that day imports back into the same boxes (round trip)
    exported = sheet_client.get(f"{URL}/register/export", params={"from": TODAY.isoformat(), "to": TODAY.isoformat()}).content
    other = upload(sheet_client, exported, user="other", dry=False).json()
    assert other["imported"] == 5 and other["missingColumns"] == []


def test_import_matches_columns_by_name_and_creates_none_unless_asked(sheet_client, workspace):
    vendor = column(sheet_client, "payables", "Vendor")
    amount = column(sheet_client, "payables", "Amount", "number")
    pick = column(sheet_client, "payables", "Mode", "dropdown", ["Cash", "Bank"])
    data = workbook_bytes([["Visa Agency", "1,200", "Completed", "Bank", "Due Friday"], ["Medical centre", "abc", "Pending", "Cash", ""],
                           ["Courier", "50", "Maybe", "", ""], ["", "", "", "", ""], ["Taxi", "10", "", "Barter", ""], ["Office", 25, "Pending", "cash", ""]],
                          heading=["vendor", "AMOUNT", "Status", "Mode", "Remarks"])
    staff = upload(sheet_client, data).json()                                 # a recruiter previews; the unknown "Remarks" heading is left out, not created
    assert (staff["total"], staff["importable"], staff["unplaced"]) == (5, 2, 3) and staff["canCreateColumns"] is True
    assert [m["name"] for m in staff["missingColumns"]] == ["Remarks"] and any("Left out" in n for n in staff["notes"])
    reasons = {r["row"]: r["reason"] for r in staff["unplacedRows"]}
    assert "must be a number" in reasons[3] and "must be Pending or Completed" in reasons[4] and "choose one of the options" in reasons[6]
    done = upload(sheet_client, data, dry=False).json()
    assert done["imported"] == 2 and done["createdColumns"] == 0
    lines = sheet_client.get(URL, params={"date": TODAY.isoformat()}).json()["rows"]
    by_vendor = {r["cells"][vendor["id"]]: r for r in lines}
    assert by_vendor["Visa Agency"]["status"] == "completed" and by_vendor["Visa Agency"]["cells"][amount["id"]] == "1200" and by_vendor["Visa Agency"]["cells"][pick["id"]] == "Bank"
    assert by_vendor["Office"]["cells"][pick["id"]] == "Cash" and by_vendor["Office"]["completedByName"] == ""
    with workspace() as db:
        assert len(db.scalars(select(TodoSheetColumn)).all()) == 3


def test_import_refuses_unusable_files_and_other_peoples_sheets(sheet_client, workspace):
    vendor = column(sheet_client, "payables", "Vendor")
    good_row = ["A", "B", "Pending"]
    assert upload(sheet_client, b"").status_code == 422
    assert upload(sheet_client, b"just text, not a workbook").status_code == 422
    wrong_sheet = upload(sheet_client, workbook_bytes([good_row], sheet="Other sheet"))
    assert wrong_sheet.status_code == 422 and "named after a box" in wrong_sheet.json()["detail"]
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
        assert row.created_by_id == "manager" and row.section == "payables" and row.cells == {vendor["id"]: "A"}
        assert db.scalar(select(TodoSheetRow).where(TodoSheetRow.owner_id == "manager")) is None
    # a "Module" column routes rows to boxes one by one
    routed = workbook_bytes([["Payables", "Pay charges", "Completed"], ["nowhere", "X", "Pending"], ["", "Y", "Pending"]], sheet="Register", heading=["Module", "Vendor", "Status"])
    result = upload(sheet_client, routed, day=YESTERDAY).json()
    assert (result["importable"], result["unplaced"]) == (1, 2)
    assert {r["row"]: r["reason"] for r in result["unplacedRows"]} == {3: "“nowhere” is not one of the six boxes.", 4: "No module on this row."}


PRIORITY_COLUMNS = ["Doc", "Client", "Sector", "No’s", "Stage"]
PRIORITY_HEADERS = ["SL.No", *PRIORITY_COLUMNS, "Status"]


def test_priority_columns_and_rows_are_private_to_each_md(sheet_client, workspace):
    api = sheet_client
    with workspace() as db:
        db.add(User(id="second-md", name="Second MD", email="second-md@example.test", role=Role.manager))
        db.flush()
        db.add(LoginSession(id="sheet-second-md", user_id="second-md", expires_at=datetime.now(timezone.utc) + timedelta(days=1)))
        db.commit()

    api.sign_in("manager")
    initial = api.get(URL).json()
    assert [s["key"] for s in initial["sections"]] == ["recruitment", "admin", "priority", "passport", "meetings", "interviews", "receivables", "payables"]
    mine = initial["columns"]["priority"]
    assert [c["name"] for c in mine] == PRIORITY_COLUMNS
    custom = api.post(f"{URL}/columns", json={"section": "priority", "name": "Private reference"}).json()
    row = add(api, {mine[0]["id"]: "Sensitive doc", custom["id"]: "Sensitive value"}, section="priority")
    assert row["cells"] == {mine[0]["id"]: "Sensitive doc", custom["id"]: "Sensitive value"}
    assert api.patch(f"{URL}/rows/{row['id']}", json={"status": "completed"}).json()["status"] == "completed"
    assert api.patch(f"{URL}/columns/{mine[0]['id']}", json={"name": "Private doc"}).status_code == 200
    assert api.delete(f"{URL}/columns/{custom['id']}").status_code == 204
    new_order = [c["id"] for c in reversed(mine)]
    assert api.put(f"{URL}/columns/order", json={"section": "priority", "ids": new_order}).status_code == 200

    for name in ("admin", "owner", "second-md"):
        api.sign_in(name)
        visible = api.get(URL).json()
        assert "Private reference" not in visible["catalog"] and "Private doc" not in visible["catalog"]
        assert visible["deletedColumns"] == [] and visible["rows"] == []
        if name == "second-md":
            theirs = visible["columns"]["priority"]
            assert [c["name"] for c in theirs] == PRIORITY_COLUMNS
            assert {c["id"] for c in theirs}.isdisjoint(new_order)
            own_order = [c["id"] for c in theirs]
            order_url = f"{URL}/columns/order"
            assert api.put(order_url, json={"section": "priority", "ids": [*own_order[:-1], mine[0]["id"]]}).status_code == 422
            assert api.get(URL, params={"userId": "manager"}).json()["columns"] == {key: [] for key in todo_sheet.SECTION_KEYS}
            assert api.patch(f"{URL}/columns/{mine[0]['id']}", json={"name": "Intrusion"}).status_code == 404
            assert api.delete(f"{URL}/columns/{mine[0]['id']}").status_code == 204
            assert api.post(f"{URL}/columns/{custom['id']}/restore").status_code == 404
            assert api.post(f"{URL}/columns", json={"section": "priority", "name": "Private reference"}).status_code == 201
        else:
            assert "priority" not in visible["columns"]
            assert api.post(f"{URL}/columns", json={"section": "priority", "name": "Extra"}).status_code == 403
            assert api.put(f"{URL}/columns/order", json={"section": "priority", "ids": new_order}).status_code == 403
        assert api.patch(f"{URL}/rows/{row['id']}", json={"status": "pending"}).status_code == 404
        assert api.delete(f"{URL}/rows/{row['id']}").status_code == 404
        assert api.post(f"{URL}/rows", json={"section": "priority", "workDate": TODAY.isoformat(),
                                             "userId": "manager", "cells": {mine[0]["id"]: "Forbidden"}}).status_code == 403

    api.sign_in("manager")
    retained = api.get(URL).json()
    assert [c["id"] for c in retained["columns"]["priority"]] == new_order
    assert retained["rows"][0]["id"] == row["id"]
    assert api.post(f"{URL}/columns/{custom['id']}/restore").status_code == 200
    assert api.get(URL).json()["rows"][0]["cells"][custom["id"]] == "Sensitive value"
    with workspace() as db:
        assert list(db.scalars(select(AuditEntry).where(AuditEntry.entity_type.in_(["todo_sheet_column", "todo_sheet_row"])))) == []


def test_priority_has_a_dedicated_excel_workbook(sheet_client):
    api = sheet_client
    api.sign_in("manager")
    private_file = workbook_bytes([[7, "Contract", "Private client", "Transport", 4, "Offer", "Completed"]],
                                  sheet="Priority", heading=PRIORITY_HEADERS)
    assert upload(api, private_file, create=True).status_code == 422
    preview = upload(api, private_file, section="priority").json()
    assert preview["importable"] == 1 and preview["missingColumns"] == []
    assert preview["byModule"] == [{"key": "priority", "label": "Priority", "count": 1}]
    assert upload(api, private_file, dry=False, section="priority").json()["imported"] == 1
    assert upload(api, private_file, section="priority").json()["skipped"] == 1
    assert upload(api, private_file, section="priority", user="owner").status_code == 403
    assert upload(api, workbook_bytes([["Regular", 5, "Pending"]]), section="priority").status_code == 422
    assert api.get(f"{URL}/register/export", params={"section": "priority", "userId": "owner"}).status_code == 403

    response = api.get(f"{URL}/register/export", params={"section": "priority", "userId": "manager"})
    assert response.status_code == 200 and response.headers["cache-control"] == "private, no-store"
    book = load_book(response.content)
    assert book.sheetnames == ["Priority"]
    assert list(book["Priority"].values) == [tuple(PRIORITY_HEADERS), (1, "Contract", "Private client", "Transport", 4, "Offer", "Completed")]
    assert upload(api, response.content, section="priority").json()["skipped"] == 1

    for name in ("manager", "admin", "owner"):
        api.sign_in(name)
        report = api.get(f"{URL}/report", params={"userId": "manager"} if name != "owner" else {}).json()
        assert report["rows"] == [] and report["summary"]["totals"]["total"] == 0
        assert "priority" not in report["columns"]
        for path in ("register/export", "report/export"):
            regular = load_book(api.get(f"{URL}/{path}").content)
            assert all("Priority" not in sheet_name for sheet_name in regular.sheetnames)
        if name != "manager":
            assert api.get(f"{URL}/register/export", params={"section": "priority"}).status_code == 403
            assert upload(api, private_file, section="priority").status_code == 403


# ------------------------------------------------------------------------------------------------------------------- row move
def test_rows_move_up_and_down_within_their_day_and_section(sheet_client):
    name = column(sheet_client, name="Task")
    first, second, third = (add(sheet_client, {name["id"]: label})["id"] for label in ("A", "B", "C"))
    order = lambda: [r["id"] for r in sheet_client.get(URL, params={"date": TODAY.isoformat()}).json()["rows"]]
    moved = sheet_client.post(f"{URL}/rows/{third}/move", json={"direction": "up"})
    assert moved.status_code == 200, moved.text
    assert len(moved.json()["items"]) == 2
    assert order() == [first, third, second]
    sheet_client.post(f"{URL}/rows/{first}/move", json={"direction": "down"})
    assert order() == [third, first, second]
    assert sheet_client.post(f"{URL}/rows/{third}/move", json={"direction": "up"}).status_code == 200    # already first: unchanged
    assert order() == [third, first, second]
    assert sheet_client.post(f"{URL}/rows/{third}/move", json={"direction": "sideways"}).status_code == 422
    sheet_client.sign_in("other")
    assert sheet_client.post(f"{URL}/rows/{third}/move", json={"direction": "down"}).status_code == 404
    sheet_client.sign_in("admin")
    assert sheet_client.post(f"{URL}/rows/{second}/move", json={"direction": "up"}).status_code == 200
    sheet_client.sign_in("owner")
    assert order() == [third, second, first]


# ---------------------------------------------------------------------------------------------------------------------- passport

PASSPORT_COLUMNS = [("S.NO.", "number", []), ("DOR", "date", []), ("Name", "text", []), ("PP No", "text", []), ("PP Exp Dt", "date", []), ("PP Type", "dropdown", ["ECR", "ECNR"]),
                    ("Company Name", "text", []), ("Country", "text", []), ("Ref", "text", []), ("DOS", "date", []), ("Remarks", "longtext", [])]


def test_passport_box_sits_after_admin_for_everybody_and_after_priority_for_the_md(passport_client):
    assert [s["key"] for s in todo_sheet.SECTIONS][:3] == ["recruitment", "admin", "passport"]
    assert todo_sheet.LABELS["passport"] == "Passport"
    for who in ("owner", "admin"):
        passport_client.sign_in(who)
        keys = [s["key"] for s in passport_client.get(URL).json()["sections"]]
        assert keys == ["recruitment", "admin", "passport", "meetings", "interviews", "receivables", "payables"], who
    passport_client.sign_in("manager")
    assert [s["key"] for s in passport_client.get(URL).json()["sections"]][:4] == ["recruitment", "admin", "priority", "passport"]


def test_passport_box_comes_with_the_register_headings_as_shared_columns(passport_client, workspace):
    columns = passport_client.get(URL).json()["columns"]["passport"]
    assert [(c["name"], c["kind"], c["options"]) for c in columns] == PASSPORT_COLUMNS        # S.No is the sheet's own serial, not a column
    assert [c["position"] for c in columns] == list(range(-1, 10))
    with workspace() as db:
        stored = db.scalars(select(TodoSheetColumn).where(TodoSheetColumn.section == "passport")).all()
        assert len(stored) == 11 and all(c.owner_id is None and c.created_by_id is None and not c.deleted for c in stored)
    passport_client.sign_in("other")                                          # every recruiter sees the same columns
    assert [c["id"] for c in passport_client.get(URL).json()["columns"]["passport"]] == [c["id"] for c in columns]
    assert passport_client.post(f"{URL}/columns", json={"section": "passport", "name": "Visa"}).status_code == 201    # a recruiter adds one too
    assert passport_client.delete(f"{URL}/columns/{passport_client.get(URL).json()['columns']['passport'][-1]['id']}").status_code == 204
    extra = column(passport_client, "passport", "Visa No")                    # the Admin/MD shapes it like any other box
    passport_client.sign_in("admin")
    assert passport_client.patch(f"{URL}/columns/{columns[2]['id']}", json={"name": "Candidate Name"}).status_code == 200
    order = [extra["id"], *(c["id"] for c in columns)]
    assert passport_client.put(f"{URL}/columns/order", json={"section": "passport", "ids": order}).status_code == 200
    assert passport_client.delete(f"{URL}/columns/{columns[-1]['id']}").status_code == 204
    names = [c["name"] for c in passport_client.get(URL).json()["columns"]["passport"]]
    assert names == ["Visa No", "S.NO.", "DOR", "Candidate Name", "PP No", "PP Exp Dt", "PP Type", "Company Name", "Country", "Ref", "DOS"]


def test_a_recruiter_writes_a_passport_line_and_it_counts_in_the_report(passport_client):
    ids = {c["name"]: c["id"] for c in passport_client.get(URL).json()["columns"]["passport"]}
    line = add(passport_client, {ids["DOR"]: "2023-04-04", ids["Name"]: "S.SAKTHIVEL", ids["PP No"]: "N4924754", ids["PP Type"]: "ecnr",
                                 ids["Company Name"]: "SRI MURUGAN STORES", ids["Country"]: "MALAYSIA", ids["Ref"]: "NK"}, section="passport")
    assert passport_client.delete(f"{URL}/rows/{line['id']}").status_code == 409
    assert line["section"] == "passport" and line["cells"][ids["PP Type"]] == "ECNR" and line["cells"][ids["DOR"]] == "2023-04-04"
    assert ids["PP Exp Dt"] not in line["cells"]                               # a blank heading stays empty
    bad = {"workDate": TODAY.isoformat(), "section": "passport", "status": "pending"}
    assert passport_client.post(f"{URL}/rows", json={**bad, "cells": {ids["PP Type"]: "Diplomatic"}}).status_code == 422
    assert passport_client.post(f"{URL}/rows", json={**bad, "cells": {ids["DOS"]: "04.04.2023"}}).status_code == 422
    assert passport_client.patch(f"{URL}/rows/{line['id']}", json={"status": "completed"}).json()["status"] == "completed"
    passport_client.sign_in("manager")
    report = passport_client.get(f"{URL}/report").json()
    by_section = {s["key"]: s for s in report["summary"]["bySection"]}
    assert [s["key"] for s in report["summary"]["bySection"]][:3] == ["recruitment", "admin", "passport"] and by_section["passport"]["label"] == "Passport"
    assert (by_section["passport"]["total"], by_section["passport"]["completed"], by_section["passport"]["rate"]) == (1, 1, 100)
    assert {e["id"]: e for e in report["summary"]["byEmployee"]}["owner"]["sections"]["passport"]["total"] == 1
    assert [c["name"] for c in report["columns"]["passport"]] == [name for name, _, _ in PASSPORT_COLUMNS]


def test_passport_moves_across_carried_and_new_entries(passport_client):
    from datetime import timedelta

    columns = {c["name"]: c["id"] for c in passport_client.get(URL).json()["columns"]["passport"]}
    carried = add(passport_client, {columns["Name"]: "Carried"}, TODAY - timedelta(days=1), "passport")
    latest = add(passport_client, {columns["Name"]: "New"}, TODAY, "passport")
    move = passport_client.post(f"{URL}/rows/{carried['id']}/move", json={"direction": "up", "visibleDate": TODAY.isoformat()})
    assert move.status_code == 200, move.text
    rows = [row for row in passport_client.get(URL, params={"date": TODAY.isoformat()}).json()["rows"] if row["section"] == "passport"]
    assert [row["id"] for row in rows] == [carried["id"], latest["id"]]
    assert [row["cells"][columns["S.NO."]] for row in rows] == ["1429", "1430"]


def test_passport_workbook_preserves_the_editable_serial_and_template_columns(passport_client):
    from app.services.lead_parsing import read_xlsx

    raw = lead_xlsx.build_workbook([{"name": "Sheet1", "rows": [
        list(todo_register.PASSPORT_HEADINGS),
        [42, "17.12.2026", "Example", "TEST42", "", "ECNR", "", "", "", "", ""],
        [43, "18.12.2026", " example ", "TEST-42", "", "ECNR", "", "", "", "", "Changed remarks"],
    ]}])
    fields = {"date": TODAY.isoformat(), "dryRun": "false"}
    result = passport_client.post(f"{URL}/import", data=fields, files={"file": ("PASSPORT.xlsx", raw)})
    assert result.status_code == 200, result.text
    assert result.json()["imported"] == 1
    assert result.json()["skipped"] == 1
    repeated = passport_client.post(f"{URL}/import", data={**fields, "date": YESTERDAY.isoformat()}, files={"file": ("PASSPORT.xlsx", raw)})
    assert repeated.status_code == 200, repeated.text
    assert repeated.json()["imported"] == 0 and repeated.json()["skipped"] == 2
    assert repeated.json()["remarksRestored"] == 1
    exported = passport_client.get(f"{URL}/passport/export", params={"date": TODAY.isoformat()})
    assert exported.status_code == 200, exported.text
    header, row = read_xlsx(exported.content, sheet_name="Sheet1")
    assert tuple(header) == todo_register.PASSPORT_HEADINGS
    assert row[0] == "42" and row[2] == "Example" and row[-1] == "Changed remarks"


def test_passport_export_lists_the_highest_serial_first():
    """The Excel file follows the screen: highest S.No at the top, numbers compared as numbers, rows without one last."""
    columns = [{"id": "s", "name": "S.NO."}, {"id": "n", "name": "NAME"}]
    rows = [{"cells": {"s": value, "n": f"row {index}"}} for index, value in enumerate(["9", "", "120", "1,003", "10"])]
    ordered = todo_register.passport_order(rows, columns)
    assert [row["cells"]["s"] for row in ordered] == ["1,003", "120", "10", "9", ""]
    assert todo_register.passport_order(rows, [{"id": "n", "name": "NAME"}]) == rows   # no S.No column: order kept


def test_download_excel_keeps_date_cells_as_dates():
    """The box sheets wrap text, but a date cell keeps its date format (a wrap style on it made Excel show 46384 instead of the date)."""
    from openpyxl import load_workbook
    columns = {"passport": [{"id": "d", "name": "DOR", "kind": "date"}, {"id": "n", "name": "NAME", "kind": "text"}]}
    rows = [{"id": "r1", "section": "passport", "workDate": "2026-12-28", "position": 1, "cells": {"d": "2026-12-28", "n": "Ravi\nKumar"},
             "legacy": None, "status": "pending", "ownerName": "Gayathri"}]
    book = load_workbook(BytesIO(todo_register.register_workbook(rows, columns)))
    sheet = book["Passport"]
    assert sheet["A2"].value == datetime(2026, 12, 28) and sheet["A2"].is_date
    assert sheet["B2"].value == "Ravi\nKumar" and sheet["B2"].alignment.wrap_text
