from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from uuid import uuid4

from fastapi import FastAPI
from fastapi.testclient import TestClient
import pytest

from app.api.routers import custom_reports
from app.core.deps import current_user
from app.db.models import CustomReport, CustomReportRow, User
from app.db.session import get_db
from test_database_naming import schema_database  # noqa: F401
from test_workflow_scheduler import workspace  # noqa: F401

URL = "/api/custom-reports"


def earlier_page(workspace, owner, title):
    """A page made before the one-sheet rule, with one entry."""
    with workspace() as db:
        column = str(uuid4())
        page = CustomReport(owner_id=owner, title=title, columns=[{"id": column, "name": "Work"}])
        db.add(page)
        db.flush()
        db.add(CustomReportRow(report_id=page.id, cells={column: "Old work"}, status="pending", position=0))
        db.commit()
        return {"id": page.id, "column": column}


@pytest.fixture
def reports_client(workspace):
    app = FastAPI()
    app.include_router(custom_reports.router)
    identity = ["owner"]

    def database():
        with workspace() as db:
            yield db

    def viewer():
        with workspace() as db:
            return db.get(User, identity[0])

    app.dependency_overrides[get_db] = database
    app.dependency_overrides[current_user] = viewer
    with TestClient(app) as client:
        yield client, identity


def test_custom_pages_fields_entries_filters_and_permissions(reports_client, workspace):
    client, identity = reports_client

    def request(method, path, status=200, **kwargs):
        result = client.request(method, URL + path, **kwargs)
        assert result.status_code == status, result.text
        return result.json()

    malaysia = request("GET", "/sheet")
    assert malaysia["editable"] and malaysia["canDesign"] and malaysia["isPrimary"] and malaysia["ownerId"] == "owner"
    assert malaysia["title"] == "Custom report" and malaysia["displayFields"] == [] and malaysia["columns"] == []
    assert malaysia["people"] == [{"id": "owner", "name": "Owner", "role": "staff"}]
    assert request("GET", "/sheet")["id"] == malaysia["id"]
    request("POST", "", 409, json={"title": "Second"})
    singapore = earlier_page(workspace, "owner", "Singapore")
    assert [page["title"] for page in request("GET", "")] == ["Singapore"]
    country_col, work_col = str(uuid4()), str(uuid4())
    path = "/" + malaysia["id"]
    columns = [{"id": country_col, "name": "Country"}, {"id": work_col, "name": "Work"}]
    request("PATCH", path, json={"columns": columns})
    assert request("PATCH", path, json={"displayFields": ["updatedAt"]})["displayFields"] == ["updatedAt"]
    rows_path = path + "/rows"
    row = request("POST", rows_path, 201, json={"cells": {country_col: "Malaysia", work_col: "Called 10% of applicants"}})
    newer = request("POST", rows_path, 201, json={"cells": {work_col: "Sent shortlist"}, "status": "completed"})
    assert row["createdAt"] == row["updatedAt"] and row["status"] == "pending"
    assert request("GET", "/" + singapore["id"] + "/rows")["total"] == 1
    for method, suffix, payload in (("POST", "/rows", {"cells": {singapore["column"]: "New"}}), ("PATCH", "", {"title": "No"}),
                                    ("DELETE", "/columns/" + singapore["column"], None)):
        request(method, "/" + singapore["id"] + suffix, 409, json=payload)
    old_entry = request("GET", "/" + singapore["id"] + "/rows")["items"][0]
    request("PATCH", "/" + singapore["id"] + "/rows/" + old_entry["id"], 409, json={"status": "completed"})
    request("POST", "/" + singapore["id"] + "/rows/" + old_entry["id"] + "/move", 409, json={"direction": "up"})

    columns[1]["name"] = "Work completed"
    changed = request("PATCH", path, json={"title": "Malaysia recruitment", "columns": columns[::-1]})
    assert changed["title"] == "Malaysia recruitment"
    assert [column["id"] for column in changed["columns"]] == [work_col, country_col]
    request("PATCH", path, 409, json={"columns": [columns[0]]})
    request("PATCH", path, 422, json={"columns": [columns[0], {**columns[1], "name": "country"}]})
    request("POST", rows_path, 422, json={"cells": {str(uuid4()): "Invalid column"}})
    request("POST", rows_path, 422, json={"cells": {work_col: "  "}})
    updated = request("PATCH", rows_path + "/" + row["id"], json={"cells": {work_col: "Called 10% of applicants again"}})
    assert updated["cells"] == {country_col: "Malaysia", work_col: "Called 10% of applicants again"}
    assert updated["createdAt"] == row["createdAt"] and updated["updatedAt"] > row["updatedAt"]

    with workspace() as db:
        db.get(CustomReportRow, row["id"]).updated_at = datetime(2026, 12, 9, 19, 0, tzinfo=timezone.utc)
        db.get(CustomReportRow, newer["id"]).updated_at = datetime(2026, 12, 10, 19, 0, tzinfo=timezone.utc)
        db.commit()
    params = {"q": "10%", "status": "pending", "from": "2026-12-10", "to": "2026-12-10"}
    assert [item["id"] for item in request("GET", rows_path, params=params)["items"]] == [row["id"]]
    assert request("GET", rows_path, params={"q": "%"})["total"] == 1
    assert request("GET", rows_path, params={"from": "2026-12-11", "to": "2026-12-10"}, status=422)
    page = request("GET", rows_path, params={"pageSize": 1, "page": 1})
    assert page["total"] == 2 and [item["id"] for item in page["items"]] == [newer["id"]]
    assert request("GET", rows_path, params={"pageSize": 1, "page": 9})["total"] == 2

    identity[0] = "other"
    assert request("GET", "") == []
    request("GET", "/sheet", 403, params={"userId": "owner"})
    request("GET", "", 403, params={"owner": "owner"})
    request("GET", rows_path, 404)
    request("PATCH", rows_path + "/" + row["id"], 404, json={"status": "completed"})
    for supervisor in ("admin", "manager"):
        identity[0] = supervisor
        assert [page["id"] for page in request("GET", "", params={"owner": "owner"})] == [singapore["id"]]
        monitored = request("GET", "/sheet", params={"userId": "owner"})
        # every access: an Admin or MD changes a recruiter's sheet as its owner can
        assert monitored["id"] == malaysia["id"] and monitored["canDesign"] and monitored["editable"]
        assert monitored["ownerName"] == "Owner" and monitored["columns"] == changed["columns"]
        assert request("GET", rows_path)["total"] == 2
        request("DELETE", path, 409)   # the sheet itself is never deleted, by anybody

    identity[0] = "owner"
    removed = request("DELETE", path + "/columns/" + work_col)
    assert removed["columns"] == [columns[0]]
    assert request("GET", rows_path, params={"q": "10%"})["total"] == 0
    kept = {item["id"]: item for item in request("GET", rows_path)["items"]}
    assert kept[row["id"]]["cells"] == {country_col: "Malaysia"}
    assert kept[newer["id"]]["cells"] == {}
    assert removed["deletedColumns"][0]["id"] == work_col
    restored = request("PATCH", path, json={"columns": columns})
    assert restored["deletedColumns"] == []
    assert request("GET", rows_path, params={"q": "10%"})["total"] == 1
    number_col = str(uuid4())
    typed = [*columns, {"id": number_col, "name": "Calls", "kind": "number"}]
    request("PATCH", path, json={"columns": typed})
    request("PATCH", rows_path + "/" + row["id"], 422, json={"cells": {number_col: "ten"}})
    assert request("PATCH", rows_path + "/" + row["id"], json={"cells": {number_col: "1,200"}})["cells"][number_col] == "1200"
    marked = request("PATCH", path, json={"columns": columns, "removedColumnIds": [number_col]})
    assert marked["deletedColumns"][0]["id"] == number_col
    assert client.delete(URL + rows_path + "/" + row["id"]).status_code == 204
    assert request("GET", rows_path)["total"] == 1
    request("DELETE", path, 409)  # the sheet can be emptied, not deleted
    assert client.delete(URL + rows_path + "/" + newer["id"]).status_code == 204
    assert request("GET", rows_path)["total"] == 0
    assert client.delete(URL + "/" + singapore["id"]).status_code == 204
    request("GET", "/" + singapore["id"] + "/rows", 404)
    with workspace() as db:
        assert db.query(CustomReportRow).filter_by(report_id=singapore["id"]).count() == 0


def test_entries_keep_a_manual_order_and_move_up_and_down(reports_client, workspace):
    client, identity = reports_client

    def request(method, path, status=200, **kwargs):
        result = client.request(method, URL + path, **kwargs)
        assert result.status_code == status, result.text
        return result.json()

    page = request("POST", "", 201, json={"title": "Extra work"})
    assert page["isPrimary"] and request("GET", "/sheet")["id"] == page["id"]
    path = "/" + page["id"]
    first, second, third = (str(uuid4()) for _ in range(3))
    columns = [{"id": first, "name": "Work"}, {"id": second, "name": "Client"}, {"id": third, "name": "Notes"}]
    request("PATCH", path, json={"columns": columns})
    # moving columns: the PATCH keeps the list order and the next read shows it
    reordered = [columns[2], columns[0], columns[1]]
    assert [column["id"] for column in request("PATCH", path, json={"columns": reordered})["columns"]] == [third, first, second]
    assert [column["id"] for column in request("GET", "/sheet")["columns"]] == [third, first, second]

    rows_path = path + "/rows"
    made = [request("POST", rows_path, 201, json={"cells": {first: f"Task {n}"}, **({"status": "completed"} if n == 2 else {})}) for n in range(4)]
    assert [item["position"] for item in made] == [0, 1, 2, 3]
    ids = [item["id"] for item in made]

    def order(**params):
        return [item["id"] for item in request("GET", rows_path, params=params)["items"]]

    assert order() == ids
    with workspace() as db:
        before = {row_id: db.get(CustomReportRow, row_id).updated_at for row_id in ids}

    moved = request("POST", rows_path + "/" + ids[2] + "/move", json={"direction": "up"})["items"]
    assert [item["id"] for item in moved] == [ids[2], ids[1]] and [item["position"] for item in moved] == [1, 2]
    assert order() == [ids[0], ids[2], ids[1], ids[3]]
    with workspace() as db:  # a move is not an edit of the entry: its Updated time stays
        assert {row_id: db.get(CustomReportRow, row_id).updated_at for row_id in ids} == before

    request("POST", rows_path + "/" + ids[0] + "/move", json={"direction": "down"})
    assert order() == [ids[2], ids[0], ids[1], ids[3]]
    # the ends: nothing to swap with, only the entry comes back
    assert [item["id"] for item in request("POST", rows_path + "/" + ids[2] + "/move", json={"direction": "up"})["items"]] == [ids[2]]
    assert [item["id"] for item in request("POST", rows_path + "/" + ids[3] + "/move", json={"direction": "down"})["items"]] == [ids[3]]
    assert order() == [ids[2], ids[0], ids[1], ids[3]]
    # filters keep the manual order, and a move under a filter acts on the full order (ids[2] passes ids[0], which the filter hides)
    assert order(status="pending") == [ids[0], ids[1], ids[3]]
    request("POST", rows_path + "/" + ids[1] + "/move", json={"direction": "up"})
    assert order() == [ids[2], ids[1], ids[0], ids[3]]
    assert order(pageSize=2, page=1) == [ids[0], ids[3]]
    # a new entry goes to the end, even after a delete left a gap
    assert client.delete(URL + rows_path + "/" + ids[3]).status_code == 204
    last = request("POST", rows_path, 201, json={"cells": {first: "Task 4"}})
    assert last["position"] == 3 and order()[-1] == last["id"]

    request("POST", rows_path + "/" + ids[0] + "/move", 422, json={"direction": "left"})
    request("POST", rows_path + "/" + str(uuid4()) + "/move", 404, json={"direction": "up"})
    for supervisor in ("admin", "manager"):   # Admin and MD move a recruiter's entries too (down and back up: the order is unchanged)
        identity[0] = supervisor
        request("POST", rows_path + "/" + ids[0] + "/move", json={"direction": "down"})
        request("POST", rows_path + "/" + ids[0] + "/move", json={"direction": "up"})
    identity[0] = "other"
    request("POST", rows_path + "/" + ids[0] + "/move", 404, json={"direction": "up"})


def test_one_sheet_per_person_made_once_and_admins_have_every_access(reports_client, workspace, monkeypatch):
    client, identity = reports_client

    def request(method, path, status=200, **kwargs):
        result = client.request(method, URL + path, **kwargs)
        assert result.status_code == status, result.text
        return result.json()

    def sheets(owner):
        with workspace() as db:
            return db.query(CustomReport).filter_by(owner_id=owner, is_primary=True).count()

    # an Admin opening somebody's sheet for the first time makes it for them (empty), ready to work in
    identity[0] = "admin"
    empty = request("GET", "/sheet", params={"userId": "other"})
    assert empty["id"] and empty["columns"] == [] and empty["canDesign"] and empty["editable"] and empty["ownerName"] == "Other"
    assert [person["id"] for person in empty["people"]] == ["admin", "manager", "other", "owner"]  # Admin, MD, then Recruiters by name
    assert sheets("other") == 1
    request("GET", "/sheet", 404, params={"userId": "nobody"})
    own = request("GET", "/sheet")
    assert own["canDesign"] and own["ownerId"] == "admin" and sheets("admin") == 1
    column = str(uuid4())
    request("PATCH", "/" + own["id"], json={"columns": [{"id": column, "name": "Work"}]})
    request("POST", "/" + own["id"] + "/rows", 201, json={"cells": {column: "Admin's own work"}})

    # two first calls at the same moment: the unique index lets one win, the other re-reads it
    identity[0] = "other"
    with ThreadPoolExecutor(4) as pool:
        ids = set(pool.map(lambda _: request("GET", "/sheet")["id"], range(4)))
    assert len(ids) == 1 and sheets("other") == 1
    real = custom_reports._primary
    calls = []

    def first_read_misses(db, owner):  # the sheet appears between this call's read and its insert
        calls.append(owner)
        return None if len(calls) == 1 else real(db, owner)

    monkeypatch.setattr(custom_reports, "_primary", first_read_misses)
    assert request("GET", "/sheet")["id"] in ids and sheets("other") == 1 and len(calls) == 2  # the insert lost: re-read, no 500
    monkeypatch.undo()
    request("POST", "", 409, json={"title": "Another"})

    # Admin and MD have every access to anybody's sheet: columns, entries, status, order
    sheet_id = ids.pop()
    request("PATCH", "/" + sheet_id, json={"columns": [{"id": column, "name": "Task"}]})
    entry = request("POST", "/" + sheet_id + "/rows", 201, json={"cells": {column: "Recruiter work"}})
    request("GET", "/" + own["id"] + "/rows", 404)
    for supervisor in ("admin", "manager"):
        identity[0] = supervisor
        seen = request("GET", "/sheet", params={"userId": "other"})
        assert seen["id"] == sheet_id and seen["canDesign"] and seen["columns"][0]["name"] == "Task"
        assert request("GET", "/" + sheet_id + "/rows")["items"][0]["cells"] == {column: "Recruiter work"}
        extra = str(uuid4())
        changed = request("PATCH", "/" + sheet_id, json={"columns": [{"id": column, "name": "Task"}, {"id": extra, "name": f"Note {supervisor}"}]})
        assert [item["name"] for item in changed["columns"]] == ["Task", f"Note {supervisor}"]
        typed = request("POST", "/" + sheet_id + "/rows", 201, json={"cells": {column: f"Typed by {supervisor}"}})
        assert request("PATCH", "/" + sheet_id + "/rows/" + typed["id"], json={"status": "completed"})["status"] == "completed"
        request("POST", "/" + sheet_id + "/rows/" + typed["id"] + "/move", json={"direction": "up"})
        assert client.delete(URL + "/" + sheet_id + "/rows/" + typed["id"]).status_code == 204
        request("DELETE", "/" + sheet_id + "/columns/" + extra)
    identity[0] = "admin"
    request("DELETE", "/" + own["id"], 409)
    assert request("GET", "") == []  # the sheets are not "earlier pages"

    # an earlier page: readable, deletable by its owner, otherwise read-only
    old = earlier_page(workspace, "other", "Old page")
    identity[0] = "other"
    failure = request("PATCH", "/" + old["id"], 409, json={"title": "New"})
    assert failure["detail"] == "Earlier pages are read-only; use your Custom report."
    assert [page["id"] for page in request("GET", "")] == [old["id"]]
    assert client.delete(URL + "/" + old["id"]).status_code == 204
    assert request("GET", "") == []


def test_owner_edits_the_entry_date_and_time(reports_client, workspace):
    client, identity = reports_client

    def request(method, path, status=200, **kwargs):
        result = client.request(method, URL + path, **kwargs)
        assert result.status_code == status, result.text
        return result.json()

    sheet = request("GET", "/sheet")
    path = "/" + sheet["id"]
    work = str(uuid4())
    request("PATCH", path, json={"columns": [{"id": work, "name": "Work"}]})
    rows_path = path + "/rows"
    made = request("POST", rows_path, 201, json={"cells": {work: "Called"}})
    assert made["entryAt"] == made["createdAt"]  # starts as when the entry was made
    assert request("GET", rows_path)["items"][0]["entryAt"] == made["createdAt"]

    row_path = rows_path + "/" + made["id"]
    changed = request("PATCH", row_path, json={"entryAt": "2026-12-12T11:00:00+05:30"})
    assert datetime.fromisoformat(changed["entryAt"]) == datetime(2026, 12, 12, 5, 30, tzinfo=timezone.utc)
    assert changed["createdAt"] == made["createdAt"] and changed["cells"] == {work: "Called"}
    listed = request("GET", rows_path)["items"][0]
    assert datetime.fromisoformat(listed["entryAt"]) == datetime(2026, 12, 12, 5, 30, tzinfo=timezone.utc)
    assert listed["createdAt"] == made["createdAt"]

    request("PATCH", row_path, 422, json={"entryAt": "2026-12-12T11:00:00"})  # no offset: whose eleven o'clock?
    request("PATCH", row_path, 422, json={"entryAt": "1999-12-31T23:00:00+00:00"})
    request("PATCH", row_path, 422, json={"entryAt": "2101-01-01T00:00:00+00:00"})

    identity[0] = "other"  # not the owner (a staff member): the sheet is not even visible
    request("PATCH", row_path, 404, json={"entryAt": "2026-12-01T09:00:00+00:00"})
    identity[0] = "admin"
    request("PATCH", row_path, json={"entryAt": "2026-12-01T09:00:00+00:00"})  # Admin/MD have every access to a recruiter's sheet
    identity[0] = "owner"
    assert datetime.fromisoformat(request("GET", rows_path)["items"][0]["entryAt"]) == datetime(2026, 12, 1, 9, 0, tzinfo=timezone.utc)
