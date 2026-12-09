"""POST /api/exports/table: the table on screen as an .xlsx, laid out by the shared workbook writer."""

import re
import zipfile
from io import BytesIO
from types import SimpleNamespace
from xml.etree import ElementTree as ET

from fastapi import FastAPI
from fastapi.testclient import TestClient

from app.api.routers import table_exports as subject


def client(signed_in=True) -> TestClient:
    app = FastAPI()
    app.include_router(subject.router)
    if signed_in:
        app.dependency_overrides[subject.current_user] = lambda: SimpleNamespace(id="u1", role="staff")
    return TestClient(app)


def sheet_xml(response) -> str:
    with zipfile.ZipFile(BytesIO(response.content)) as archive:
        return archive.read("xl/worksheets/sheet1.xml").decode("utf-8")


def cells(xml: str) -> list[str]:
    """Every cell's text or number, in order (inline strings and plain values)."""
    return [m.group(1) or m.group(2) for m in re.finditer(r"<t[^>]*>(.*?)</t>|<v>(.*?)</v>", xml)]


def test_the_rows_on_screen_come_back_as_a_workbook_with_a_frozen_filtered_header():
    body = {"fileName": "Clients 2026-12-09", "sheet": "Clients", "columns": ["S.No", "Company", "Openings"],
            "rows": [[1, "AAE - Sharjah", 4], [2, "Annapoorna Pte. Ltd.", 0]]}
    response = client().post("/api/exports/table", json=body)
    assert response.status_code == 200, response.text
    assert response.headers["content-type"] == subject.XLSX
    assert 'filename="Clients 2026-12-09.xlsx"' in response.headers["content-disposition"]
    assert response.headers["cache-control"] == "no-store"
    xml = sheet_xml(response)
    assert cells(xml) == ["S.No", "Company", "Openings", "1", "AAE - Sharjah", "4", "2", "Annapoorna Pte. Ltd.", "0"]
    assert "<pane" in xml and "autoFilter" in xml
    with zipfile.ZipFile(BytesIO(response.content)) as archive:
        assert 'name="Clients"' in archive.read("xl/workbook.xml").decode("utf-8")


def test_only_an_opted_in_last_data_row_uses_the_workbooks_bold_style():
    body = {"fileName": "Summary", "columns": ["S.No", "Name", "Count"],
            "rows": [[1, "Matched", 7], [None, "Total", 7]]}
    for options in ({}, {"boldLastRow": False}, {"boldLastRow": True}, {"boldLastRow": True, "rows": []}):
        response = client().post("/api/exports/table", json={**body, **options})
        assert response.status_code == 200, response.text
        with zipfile.ZipFile(BytesIO(response.content)) as archive:
            sheet = ET.fromstring(archive.read("xl/worksheets/sheet1.xml"))
            styles = ET.fromstring(archive.read("xl/styles.xml"))
        rows = sheet.findall(".//{*}row")
        formats = styles.find("{*}cellXfs")
        fonts = styles.find("{*}fonts")

        def bold(cell):
            style = formats[int(cell.get("s", 0))]
            return fonts[int(style.get("fontId"))].find("{*}b") is not None

        assert all(int(c.get("s")) == subject.lead_xlsx.HEADER for c in rows[0])
        if options.get("rows") == []:
            assert len(rows) == 1
            continue
        assert len(rows) == 3 and all(not bold(c) for c in rows[1])
        assert all(bold(c) == options.get("boldLastRow", False) for c in rows[2])
        if options.get("boldLastRow"):
            assert [c.get("r") for c in rows[2]] == ["A3", "B3", "C3"]  # includes the blank serial cell
        total = rows[2].find("{*}c[@r='C3']")
        assert total.findtext("{*}v") == "7" and total.get("t") != "inlineStr"


def test_cells_are_cleaned_numbers_stay_numbers_and_rows_match_the_header_width():
    body = {"fileName": "x", "columns": ["A", "B", "C"],
            "rows": [["=HYPERLINK(\"http://evil\")", True, None], [1.5], ["a", "b", "c"]]}
    response = client().post("/api/exports/table", json=body)
    assert response.status_code == 200, response.text
    xml = sheet_xml(response)
    # Text that looks like a formula is written as text, never as a formula.
    assert "<f>" not in xml and "HYPERLINK" in xml
    assert cells(xml) == ["A", "B", "C", "=HYPERLINK(&quot;http://evil&quot;)", "Yes", "1.5", "a", "b", "c"]


def test_file_names_are_made_safe_and_always_end_in_xlsx():
    assert subject.file_name('../a/b:"c".xlsx') == "a b c.xlsx"
    assert subject.file_name("   ") == "Export.xlsx"
    assert subject.file_name("Jobs.XLSX") == "Jobs.xlsx"
    response = client().post("/api/exports/table", json={"fileName": "Données clients", "columns": ["A"], "rows": []})
    assert response.status_code == 200
    assert "filename*=UTF-8''Donn%C3%A9es%20clients.xlsx" in response.headers["content-disposition"]


def test_limits_and_shape_are_checked():
    too_wide = {"fileName": "x", "columns": [str(n) for n in range(subject.MAX_COLUMNS + 1)], "rows": []}
    assert client().post("/api/exports/table", json=too_wide).status_code == 422
    assert client().post("/api/exports/table", json={"fileName": "x", "columns": [], "rows": []}).status_code == 422
    assert client().post("/api/exports/table", json={"fileName": "x", "columns": ["A"], "rows": [], "extra": 1}).status_code == 422
    for row in (["one", "extra"], ["x" * (subject.CELL_LIMIT + 1)], ["😀" * 16384]):
        response = client().post("/api/exports/table", json={"fileName": "x", "columns": ["A"], "rows": [row]})
        assert response.status_code == 422
    assert subject.cell("x" * subject.CELL_LIMIT) == "x" * subject.CELL_LIMIT
    assert subject.cell(float("nan")) == "" and subject.cell(float("inf")) == ""


def test_signing_in_is_required():
    response = client(signed_in=False).post("/api/exports/table", json={"fileName": "x", "columns": ["A"], "rows": []})
    assert response.status_code == 401
