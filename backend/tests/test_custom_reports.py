from datetime import datetime, timezone
from uuid import uuid4

from fastapi import FastAPI
from fastapi.testclient import TestClient
import pytest

from app.api.routers import custom_reports
from app.core.deps import current_user
from app.db.models import CustomReportRow, User
from app.db.session import get_db
from test_database_naming import schema_database  # noqa: F401
from test_workflow_scheduler import workspace  # noqa: F401

URL = "/api/custom-reports"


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

    malaysia = request("POST", "", 201, json={"title": "Malaysia"})
    singapore = request("POST", "", 201, json={"title": "Singapore"})
    assert malaysia["editable"] and malaysia["ownerId"] == "owner"
    assert malaysia["displayFields"] == []
    assert {page["title"] for page in request("GET", "")} == {"Malaysia", "Singapore"}
    country_col, work_col = str(uuid4()), str(uuid4())
    path = "/" + malaysia["id"]
    columns = [{"id": country_col, "name": "Country"}, {"id": work_col, "name": "Work"}]
    request("PATCH", path, json={"columns": columns})
    assert request("PATCH", path, json={"displayFields": ["updatedAt"]})["displayFields"] == ["updatedAt"]
    rows_path = path + "/rows"
    row = request("POST", rows_path, 201, json={"cells": {country_col: "Malaysia", work_col: "Called 10% of applicants"}})
    newer = request("POST", rows_path, 201, json={"cells": {work_col: "Sent shortlist"}, "status": "completed"})
    assert row["createdAt"] == row["updatedAt"] and row["status"] == "pending"
    assert request("GET", "/" + singapore["id"] + "/rows")["total"] == 0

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
    assert page["total"] == 2 and [item["id"] for item in page["items"]] == [row["id"]]
    assert request("GET", rows_path, params={"pageSize": 1, "page": 9})["total"] == 2

    identity[0] = "other"
    assert request("GET", "") == []
    request("GET", "", 403, params={"owner": "owner"})
    request("GET", rows_path, 404)
    request("PATCH", rows_path + "/" + row["id"], 404, json={"status": "completed"})
    for supervisor in ("admin", "manager"):
        identity[0] = supervisor
        assert len(request("GET", "", params={"owner": "owner"})) == 2
        assert all(not page["editable"] for page in request("GET", ""))
        assert request("GET", rows_path)["total"] == 2
        request("POST", rows_path, 403, json={"cells": {work_col: "No"}})
        request("PATCH", path, 403, json={"title": "No"})
        request("DELETE", path, 403)
        request("DELETE", rows_path + "/" + row["id"], 403)
        request("DELETE", path + "/columns/" + work_col, 403)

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
    assert client.delete(URL + path).status_code == 204
    request("GET", rows_path, 404)
    assert request("GET", "/" + singapore["id"] + "/rows")["total"] == 0
    with workspace() as db:
        assert db.get(CustomReportRow, newer["id"]) is None
