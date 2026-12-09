"""POST /api/orders/export: the Jobs list as an .xlsx with the list's own columns, in the order the list shows the jobs."""
import re
import zipfile
from datetime import date, timedelta
from io import BytesIO

from app.db.models import Application, ApplicationStatus, Candidate, Source
from test_database_naming import _migrate, schema_database  # noqa: F401
from test_master_data import desk, post, setup_order  # noqa: F401

HEADER = ["S.No", "Job", "Client", "Location", "Salary (per month)", "Currency", "Openings", "Filled", "Number of profiles", "Deadline", "Status"]


def sheet_rows(response) -> list[list[str]]:
    """Each row's cell texts and numbers, in order (inline strings and plain values; an empty cell is left out)."""
    with zipfile.ZipFile(BytesIO(response.content)) as archive:
        xml = archive.read("xl/worksheets/sheet1.xml").decode("utf-8")
    return [[m.group(1) or m.group(2) for m in re.finditer(r"<t[^>]*>(.*?)</t>|<v>(.*?)</v>", row)]
            for row in re.findall(r"<row[^>]*>(.*?)</row>", xml)]


def excel_day(value: date) -> str:
    return str((value - date(1899, 12, 30)).days)


def test_the_export_mirrors_the_jobs_table_in_the_order_given(desk):
    contact, company, welder, first, payload = setup_order(desk)
    past = date.today() - timedelta(days=3)
    late = desk.client.put("/api/orders/" + first["id"], json={**payload, "country": "United Arab Emirates", "city": "Dubai", "deadline": past.isoformat(),
                                                                "interviewDate": None, "openings": 3})
    assert late.status_code == 200, late.text
    cook = post(desk, "designations", {"title": "Cook"})
    held = post(desk, "orders", {"companyId": company["id"], "designationId": cook["id"], "status": "on_hold"})
    with desk.sessions() as db:
        for key, state in (("one", ApplicationStatus.deployed), ("two", ApplicationStatus.active), ("three", ApplicationStatus.closed)):
            db.add(Candidate(id=key, ref=key.upper(), name=key.title(), phone="900000000" + str(len(key)), source=Source.walk_in, owner_id="staff"))
            db.flush()
            db.add(Application(id="app-" + key, candidate_id=key, order_id=first["id"], owner_id="staff", status=state))
        db.commit()

    response = desk.client.post("/api/orders/export", json=[held["id"], first["id"], "missing", first["id"]])
    assert response.status_code == 200, response.text
    assert response.headers["content-type"].startswith("application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")
    assert 'filename="Jobs.xlsx"' in response.headers["content-disposition"]
    rows = sheet_rows(response)
    assert rows[0] == HEADER
    # The list's order, each job once, an unknown id skipped. The held job has no salary, place or deadline: those cells stay empty.
    assert rows[1] == ["1", "Cook", "Synthetic employer", "AED", "1", "0", "0", "On hold"]
    # Salary and the openings are numbers; Filled counts the deployed candidates, the profiles every candidate still on the job;
    # an open job whose deadline has passed reads Overdue, as on the list.
    assert rows[2] == ["2", "Welder", "Synthetic employer", "United Arab Emirates, Dubai", "1200.50", "AED", "3", "1", "2", excel_day(past), "Overdue"]
    assert len(rows) == 3


def test_a_job_still_inside_its_deadline_keeps_its_status(desk):
    _, _, _, order, payload = setup_order(desk)
    ahead = date.today() + timedelta(days=10)
    assert desk.client.put("/api/orders/" + order["id"], json={**payload, "deadline": ahead.isoformat(), "interviewDate": None}).status_code == 200
    rows = sheet_rows(desk.client.post("/api/orders/export", json=[order["id"]]))
    assert rows[1][-2:] == [excel_day(ahead), "Open"]
    assert sheet_rows(desk.client.post("/api/orders/export", json=[])) == [HEADER]
