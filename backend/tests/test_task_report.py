"""Reports > Task report: the stage figures (completed / stopped in the period, in the stage now) of the candidate sheet and the people's Work by day / one Excel file (disposable PostgreSQL).

Agency zone Asia/Kolkata. The period under test is 1..5 December 2026 (agency days). Everyone and everything below is invented.

Prescreening records (stage 1), credited to the person who completed it:
  p1  Yuvaraj   Passed  1 Dec 00:10 IST (30 Nov in UTC)       now at Interview result (active)
  p2  Yuvaraj   Passed 30 Nov 23:50 IST (outside the period)  now at Forwarded
  p3  Yuvaraj   Passed  3 Dec, later rejected at interview (closed at stage 4)
  p4  Yuvaraj   Passed  2 Dec, travelled
  p5  Yuvaraj   Failed  2 Dec (closed at stage 1)
  p6  Srivathsala Passed 4 Dec
  p7  Yuvaraj   a Passed record of 2 Dec that was reopened (never counts); the placement is back at Prescreening
  p8  Yuvaraj   Passed  2 Dec, another client (Beta)
  p9  owned by Srivathsala, but Yuvaraj completed the prescreening on 2 Dec: Yuvaraj's
  p10 Yuvaraj   Passed  5 Dec 23:59 IST (the last minute of the period)
  p11 Yuvaraj   Passed  6 Dec 00:00:30 IST (just after it)
  p12 Yuvaraj   Completed manually 3 Dec
Later stages: p1 Forwarded (2) on 2 Dec; p3 Rejected at the interview result (4, a stop) on 3 Dec; p4 its ticket Booked (13) on 4 Dec.
"""
import os
from datetime import date, datetime, time, timezone
from io import BytesIO
from types import SimpleNamespace
from unittest.mock import patch
from zoneinfo import ZoneInfo

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from openpyxl import load_workbook
from sqlalchemy import create_engine, text
from sqlalchemy.orm import sessionmaker

from app.db.models import (
    Application, ApplicationStage, ApplicationStatus, Candidate, CandidateStatus, Client, ClosureReason, Company, CustomReport,
    CustomReportRow, Designation, Order, Role, Source, User,
)
from app.services import client_status
from test_database_naming import _guard_test_url, _migrate

IST = ZoneInfo("Asia/Kolkata")
NOW = datetime(2026, 12, 5, 12, 0, tzinfo=IST).astimezone(timezone.utc)
SETTINGS = SimpleNamespace(database_url="postgresql+psycopg://unused@127.0.0.1:1/unused", storage_dir="unused",
                           agency_timezone="Asia/Kolkata", instance_name="test")
PERIOD = {"from": "2026-12-01", "to": "2026-12-05"}


def ist(day: date, hour=0, minute=0, second=0):
    return datetime.combine(day, time(hour, minute, second), IST).astimezone(timezone.utc)


def dec(day: int) -> date:
    return date(2026, 12, day)


# key, name, owner, company, current stage, status, (outcome, completed at, credited, reopened?)
PLACEMENTS = [
    ("p1", "Prem One", "asha", "acme", 4, "active", ("Passed", ist(dec(1), 0, 10), "asha", False)),
    ("p2", "Prem Two", "asha", "acme", 2, "active", ("Passed", ist(date(2026, 11, 30), 23, 50), "asha", False)),
    ("p3", "Prem Three", "asha", "acme", 4, "closed", ("Passed", ist(dec(3), 11), "asha", False)),
    ("p4", "Prem Four", "asha", "acme", 13, "deployed", ("Passed", ist(dec(2), 11), "asha", False)),
    ("p5", "Prem Five", "asha", "acme", 1, "closed", ("Failed", ist(dec(2), 12), "asha", False)),
    ("p6", "Prem Six", "ravi", "acme", 2, "active", ("Passed", ist(dec(4), 10), "ravi", False)),
    ("p7", "Prem Seven", "asha", "acme", 1, "active", ("Passed", ist(dec(2), 10), "asha", True)),
    ("p8", "Prem Eight", "asha", "beta", 2, "active", ("Passed", ist(dec(2), 15), "asha", False)),
    ("p9", "Prem Nine", "ravi", "acme", 2, "active", ("Passed", ist(dec(2), 16), "asha", False)),
    ("p10", "Prem Ten", "asha", "acme", 2, "active", ("Passed", ist(dec(5), 23, 59), "asha", False)),
    ("p11", "Prem Eleven", "asha", "acme", 2, "active", ("Passed", ist(dec(6), 0, 0, 30), "asha", False)),
    ("p12", "Prem Twelve", "asha", "acme", 2, "active", ("Completed manually", ist(dec(3), 9), "asha", False)),
]
ASHA_PRESCREENED = {"Prem One", "Prem Three", "Prem Four", "Prem Eight", "Prem Nine", "Prem Ten", "Prem Twelve"}


@pytest.fixture(scope="module")
def world():
    raw = os.environ.get("TEST_DATABASE_URL")
    if not raw:
        pytest.skip("Set TEST_DATABASE_URL to an isolated loopback crm_schema_test* DB")
    engine = create_engine(_guard_test_url(raw), connect_args={"connect_timeout": 5, "options": "-c timezone=UTC"})

    def reset():
        with engine.begin() as connection:
            connection.execute(text("DROP SCHEMA public CASCADE"))
            connection.execute(text("CREATE SCHEMA public"))

    reset()
    try:
        _migrate(engine, "head")
        sessions = sessionmaker(bind=engine, autoflush=False, expire_on_commit=False)
        seed(sessions)
        yield SimpleNamespace(engine=engine, sessions=sessions)
    finally:
        reset()
        engine.dispose()


def seed(sessions):
    long_ago = datetime(2026, 1, 1, tzinfo=timezone.utc)
    with sessions() as db:
        for key, name, role in (("admin", "Gayathri", Role.admin), ("mdboss", "Md Boss", Role.manager),
                                ("asha", "Yuvaraj", Role.staff), ("ravi", "Srivathsala", Role.staff)):
            db.add(User(id=key, name=name, email=f"{key}@example.test", role=role, active=True, created_at=long_ago, updated_at=long_ago))
        db.add(Client(id="client", name="Mr Contact"))
        db.flush()
        db.add_all([Company(id="acme", client_id="client", name="Acme Test", country="UAE"),
                    Company(id="beta", client_id="client", name="Beta Test", country="Qatar"),
                    Designation(id="welder", title="Welder")])
        db.flush()
        db.add_all([Order(id="o-acme", company_id="acme", designation_id="welder", openings=40),
                    Order(id="o-beta", company_id="beta", designation_id="welder", openings=40)])
        db.flush()
        for number, (key, name, owner, company, stage, status, (outcome, at, by, reopened)) in enumerate(PLACEMENTS, 1):
            db.add(Candidate(id=f"c-{key}", ref=f"CND-{number:05d}", name=name, phone=f"98400000{number:02d}", source=Source.walk_in,
                             owner_id=owner, passport_no=f"T1234{number:03d}", status=CandidateStatus.in_process,
                             created_at=long_ago, updated_at=long_ago))
            db.flush()
            closure = {"p3": ClosureReason.interview_rejected, "p5": ClosureReason.prescreen_failed}.get(key)
            db.add(Application(id=f"a-{key}", candidate_id=f"c-{key}", order_id=f"o-{company}", owner_id=owner, current_stage=stage,
                               status=ApplicationStatus(status), closure_reason=closure, created_at=long_ago))
            db.flush()
            db.add(ApplicationStage(application_id=f"a-{key}", stage=1, attempt=1, outcome=outcome, data={}, completed_by=by, owner_id=by,
                                    completed_at=at, reopened_reason="Wrong result" if reopened else None))
        for key, number, outcome, at in (("p1", 2, "Forwarded", ist(dec(2), 12)), ("p3", 4, "Rejected", ist(dec(3), 16)),
                                         ("p4", 13, "Booked", ist(dec(4), 10))):
            db.add(ApplicationStage(application_id=f"a-{key}", stage=number, attempt=1, outcome=outcome, data={}, completed_by="asha",
                                    owner_id="asha", completed_at=at))
        db.add(CustomReport(id="cr-asha", owner_id="asha", title="Other work", is_primary=True, columns=[{"id": "col-a", "name": "Work"}]))
        db.flush()
        db.add(CustomReportRow(report_id="cr-asha", cells={"col-a": "Visa file checks for the MD"}, status="completed",
                               entry_at=ist(dec(3), 15), created_at=ist(dec(3), 15), updated_at=ist(dec(3), 15)))
        db.add(CustomReport(id="cr-ravi", owner_id="ravi", title="Other work", is_primary=True,
                            columns=[{"id": "col-a", "name": "Work"}, {"id": "col-b", "name": "Client"}]))
        db.flush()
        db.add(CustomReportRow(report_id="cr-ravi", cells={"col-a": "Office accounts", "col-b": "Acme Test"}, status="pending",
                               entry_at=ist(dec(1), 12), created_at=ist(dec(1), 12), updated_at=ist(dec(1), 12)))
        db.commit()


@pytest.fixture
def env(world):
    from app.api.routers import reports, task_report
    from app.core.deps import current_user
    from app.db.session import get_db

    state = SimpleNamespace(sessions=world.sessions, actor=SimpleNamespace(id="admin", role=Role.admin, name="Gayathri"))
    app = FastAPI()
    app.include_router(task_report.router)
    app.include_router(reports.router)

    def database():
        with world.sessions() as db:
            yield db

    app.dependency_overrides[get_db] = database
    app.dependency_overrides[current_user] = lambda: state.actor
    with patch.object(reports, "get_settings", return_value=SETTINGS), patch.object(task_report, "get_settings", return_value=SETTINGS), \
            patch("app.services.monthly_statement.utcnow", return_value=NOW), TestClient(app) as client:
        state.client = client
        yield state


def as_user(env, key, role):
    env.actor = SimpleNamespace(id=key, role=role, name=key)


def sheet(env, status=200, **params):
    response = env.client.get("/api/reports/client-status", params={"process": "current", "withStages": "true", **params})
    assert response.status_code == status, response.text
    return response.json()


def names(block, stage=1, kind="completed"):
    return {row["name"] for row in block["rows"] if row["completedStage"] == stage and row["completion"] == kind}


def count(block, stage, key):
    return next(item[key] for item in block["counts"] if item["no"] == stage)


# ------------------------------------------------------------------------------------------------ the stage figures

def test_completed_counts_everyone_who_completed_a_stage_in_the_period_even_if_they_moved_on(env):
    block = sheet(env, **PERIOD)["stages"]
    assert (block["from"], block["to"]) == ("2026-12-01", "2026-12-05")
    assert [item["no"] for item in block["counts"]] == list(range(1, 14))
    assert block["counts"][0]["label"] == "Prescreening"
    assert names(block) == ASHA_PRESCREENED | {"Prem Six"}
    assert names(block, 1, "stopped") == {"Prem Five"}                       # failed prescreening: a stop, never Completed
    assert (count(block, 1, "completed"), count(block, 1, "stopped")) == (len(ASHA_PRESCREENED) + 1, 1)
    assert names(block, 2) == {"Prem One"} and count(block, 2, "completed") == 1   # now at the interview result
    assert names(block, 4, "stopped") == {"Prem Three"} and count(block, 4, "completed") == 0
    assert names(block, 13) == {"Prem Four"}
    for item in block["counts"]:                                              # a figure is the number of rows its click lists
        assert item["completed"] == len(names(block, item["no"])) and item["stopped"] == len(names(block, item["no"], "stopped"))


def test_moved_on_rows_carry_the_sheet_cells_and_where_they_are_now(env):
    rows = {row["name"]: row for row in sheet(env, **PERIOD)["stages"]["rows"] if row["completedStage"] == 1}
    assert rows["Prem Four"]["status"] == "Travelled" and rows["Prem Four"]["travelled"] is True
    assert rows["Prem Three"]["status"] == "Stopped at Interview result"
    assert rows["Prem Five"]["status"] == "Stopped at Prescreening"
    assert rows["Prem One"]["status"] == "Waiting for interview result"
    one = rows["Prem One"]
    assert (one["client"], one["position"], one["passportNo"], one["completedOn"], one["completedOutcome"], one["completedStageLabel"]) == (
        "Acme Test", "Welder", "T1234001", "01.12.2026", "Passed", "Prescreening")
    assert rows["Prem Twelve"]["completedOutcome"] == "Completed manually"


def test_period_edges_are_agency_days(env):
    passed = names(sheet(env, **PERIOD)["stages"])
    assert "Prem One" in passed and "Prem Ten" in passed            # 1 Dec 00:10 and 5 Dec 23:59 IST
    assert "Prem Two" not in passed and "Prem Eleven" not in passed  # 30 Nov 23:50 and 6 Dec 00:00:30 IST
    assert names(sheet(env, **{"from": "2026-12-01", "to": "2026-12-01"})["stages"]) == {"Prem One"}
    assert names(sheet(env, **{"from": "2026-11-30", "to": "2026-11-30"})["stages"]) == {"Prem Two"}


def test_reopened_records_never_count(env):
    block = sheet(env, **PERIOD)["stages"]
    assert "Prem Seven" not in names(block) | names(block, 1, "stopped")


def test_client_job_and_recruiter_filters_follow_the_credited_person(env):
    assert names(sheet(env, clientId="beta", **PERIOD)["stages"]) == {"Prem Eight"}
    assert names(sheet(env, orderId="o-beta", **PERIOD)["stages"]) == {"Prem Eight"}
    assert names(sheet(env, ownerId="asha", **PERIOD)["stages"]) == ASHA_PRESCREENED   # Prem Nine: Srivathsala's candidate, Yuvaraj's prescreening
    assert names(sheet(env, ownerId="ravi", **PERIOD)["stages"]) == {"Prem Six"}
    assert {"asha", "ravi"} <= {person["id"] for person in sheet(env, **PERIOD)["recruiters"]}


def test_a_recruiter_sees_only_their_own_stage_work(env):
    as_user(env, "asha", Role.staff)
    block = sheet(env, **PERIOD)["stages"]
    assert names(block) == ASHA_PRESCREENED and names(block, 1, "stopped") == {"Prem Five"}
    sheet(env, 403, ownerId="ravi", **PERIOD)
    as_user(env, "ravi", Role.staff)
    assert names(sheet(env, **PERIOD)["stages"]) == {"Prem Six"}
    as_user(env, "mdboss", Role.manager)
    assert count(sheet(env, **PERIOD)["stages"], 1, "completed") == len(ASHA_PRESCREENED) + 1


def test_in_this_stage_now_is_the_current_process_at_that_stage(env):
    body = sheet(env, **PERIOD)
    current = sheet(env)   # no dates: the whole Current process
    for stage in range(1, 14):
        expected = sum(row["stageNo"] == stage and not row["travelled"] for row in current["rows"])
        assert count(body["stages"], stage, "inStage") == expected, stage
    at_prescreening = {row["candidateId"] for row in current["rows"] if row["stageNo"] == 1}
    assert "c-p7" in at_prescreening and "c-p5" not in at_prescreening      # back at Prescreening after a reopen; failed is closed


def test_without_the_flag_the_sheet_is_unchanged(env):
    body = env.client.get("/api/reports/client-status", params={"process": "current"}).json()
    assert "stages" not in body


def test_default_period_is_this_month_to_today():
    now = datetime(2026, 12, 28, 20, 0, tzinfo=timezone.utc)   # 29 Dec 01:30 IST
    assert client_status.report_period(None, None, "Asia/Kolkata", now) == (dec(1), dec(29))
    assert client_status.report_period("2026-12-03", None, "Asia/Kolkata", now) == (dec(3), dec(29))
    assert client_status.report_period(None, "2026-11-10", "Asia/Kolkata", now) == (date(2026, 11, 1), date(2026, 11, 10))


def test_the_stage_figures_agree_with_the_daily_work_stage_items(env):
    work = env.client.get("/api/reports/task-report/work", params={**PERIOD, "ownerId": "asha"}).json()
    items = [task["text"] for day in work["people"][0]["days"] for task in day["tasks"] if task["kind"] == "Stage completed"]
    block = sheet(env, ownerId="asha", **PERIOD)["stages"]
    assert len(items) == sum(item["completed"] + item["stopped"] for item in block["counts"])
    assert sum("Prescreening: Passed" in text or "Prescreening: Completed manually" in text for text in items) == count(block, 1, "completed")
    assert sum("Prescreening: Failed" in text for text in items) == count(block, 1, "stopped")


# ------------------------------------------------------------------------------------------------ work by day and the Excel file

def test_work_lists_the_recruiters_for_the_admin_and_one_person_when_chosen(env):
    work = env.client.get("/api/reports/task-report/work", params=PERIOD).json()
    assert [person["userId"] for person in work["people"]] == ["asha", "ravi"]   # not the Admin or MD accounts
    assert work["days"] == [f"2026-12-0{n}" for n in range(1, 6)]
    asha = work["people"][0]
    third = next(day for day in asha["days"] if day["date"] == "2026-12-03")
    assert [entry["text"] for entry in third["custom"]] == ["Work: Visa file checks for the MD"]
    assert any("Prem Three" in task["text"] for task in third["tasks"])
    chosen = env.client.get("/api/reports/task-report/work", params={**PERIOD, "ownerId": "ravi"}).json()
    assert [person["userId"] for person in chosen["people"]] == ["ravi"]


def test_a_recruiter_gets_only_their_own_work(env):
    as_user(env, "ravi", Role.staff)
    work = env.client.get("/api/reports/task-report/work", params=PERIOD).json()
    assert [person["userId"] for person in work["people"]] == ["ravi"]
    assert env.client.get("/api/reports/task-report/work", params={**PERIOD, "ownerId": "asha"}).status_code == 403
    assert env.client.get("/api/reports/task-report/work", params={**PERIOD, "ownerId": "ravi"}).status_code == 200


def test_work_period_is_checked(env):
    assert env.client.get("/api/reports/task-report/work", params={"from": "2026-12-05", "to": "2026-12-01"}).status_code == 422
    assert env.client.get("/api/reports/task-report/work", params={"from": "2024-01-01", "to": "2026-12-01"}).status_code == 422


def export(env, status=200, **extra):
    body = {"fileName": "Task report 2026-12-05.xlsx", "columns": ["S.No", "Candidate", "Status"],
            "rows": [[1, "Prem One", "Waiting for interview result"], [2, "=cmd", "Travelled"]], **PERIOD, **extra}
    response = env.client.post("/api/reports/task-report/export.xlsx", json=body)
    assert response.status_code == status, response.text
    return response


def test_export_is_one_file_with_the_screen_rows_and_the_work(env):
    response = export(env)
    assert "Task%20report%202026-12-05.xlsx" in response.headers["content-disposition"]
    book = load_workbook(BytesIO(response.content))
    assert book.sheetnames == ["Candidates"]           # no Work report sheet: the candidates and the Custom report entries are this sheet
    candidates = [[cell.value for cell in row] for row in book["Candidates"].iter_rows()]
    assert candidates[0][:3] == ["S.No", "Candidate", "Status"]
    assert candidates[1][:3] == [1, "Prem One", "Waiting for interview result"]
    assert book["Candidates"]["B3"].data_type != "f"                       # text the screen sent is never read as a formula
    # under the candidates, on the same sheet: one empty row, the heading, then every Custom report entry of the period, oldest first
    assert all(value is None for value in candidates[3])
    assert candidates[4][0] == "Custom report, 01.12.2026 to 05.12.2026"
    assert book["Candidates"]["A5"].font.b
    assert candidates[5][:5] == ["S.No", "Date", "Employee", "Work", "Status"]
    assert [row[:5] for row in candidates[6:]] == [
        [1, datetime(2026, 12, 1), "Srivathsala", "Work: Office accounts · Client: Acme Test", "Pending"],
        [2, datetime(2026, 12, 3), "Yuvaraj", "Work: Visa file checks for the MD", "Completed"]]
    assert book["Candidates"].auto_filter.ref is None          # a filter would mix the two tables


def test_a_recruiters_export_holds_only_their_own_work(env):
    as_user(env, "asha", Role.staff)
    book = load_workbook(BytesIO(export(env).content))
    candidates = [[cell.value for cell in row] for row in book["Candidates"].iter_rows()]
    assert [row[2:4] for row in candidates[6:]] == [["Yuvaraj", "Work: Visa file checks for the MD"]]       # only their own Custom report entries
    export(env, 403, ownerId="ravi")


def test_export_says_so_when_there_are_no_custom_report_entries(env):
    book = load_workbook(BytesIO(export(env, **{"from": "2026-11-30", "to": "2026-11-30"}).content))
    rows = [[cell.value for cell in row] for row in book["Candidates"].iter_rows()]
    assert rows[4][0] == "Custom report, 30.11.2026 to 30.11.2026"
    assert rows[5][0] == "No Custom report entries in this period."
    assert len(rows) == 6


def test_the_screen_no_longer_sends_stage_figures(env):
    export(env, 422, stages=[["Prescreening", 1, 0, 0]])       # the Stages sheet is gone: an unknown field is refused


def test_the_custom_report_section_lists_every_page_owner_not_only_the_roster(env):
    # Md Boss is not on the attendance roster (so not in Work by day), but their Custom report entry is still work of the period.
    with env.sessions() as db:
        db.add(CustomReport(id="cr-md", owner_id="mdboss", title="Other work", is_primary=True, columns=[{"id": "col-a", "name": "Work"}]))
        db.flush()
        db.add(CustomReportRow(id="crr-md", report_id="cr-md", cells={"col-a": "Client meeting"}, status="completed",
                               entry_at=ist(dec(2), 10), created_at=ist(dec(2), 10), updated_at=ist(dec(2), 10)))
        db.commit()
    try:
        candidates = [[cell.value for cell in row] for row in load_workbook(BytesIO(export(env).content))["Candidates"].iter_rows()]
        assert [row[2] for row in candidates[6:]] == ["Srivathsala", "Md Boss", "Yuvaraj"]
        chosen = [[cell.value for cell in row] for row in load_workbook(BytesIO(export(env, ownerId="mdboss").content))["Candidates"].iter_rows()]
        assert [row[2:5] for row in chosen[6:]] == [["Md Boss", "Work: Client meeting", "Completed"]]
    finally:
        with env.sessions() as db:
            db.query(CustomReportRow).filter(CustomReportRow.id == "crr-md").delete()
            db.query(CustomReport).filter(CustomReport.id == "cr-md").delete()
            db.commit()


# ------------------------------------------------------------------------------------------------ the Monthly statement's Work report: Current process

@pytest.fixture
def statement(env):
    """The Monthly statement's Work report on this world (its own router), the same actor as `env`."""
    from app.api.routers import monthly_statement
    from app.core.deps import current_user
    from app.db.session import get_db

    app = FastAPI()
    app.include_router(monthly_statement.router)

    def database():
        with env.sessions() as db:
            yield db

    app.dependency_overrides[get_db] = database
    app.dependency_overrides[current_user] = lambda: env.actor
    with patch.object(monthly_statement, "get_settings", return_value=SETTINGS), TestClient(app) as client:
        yield client


def work_report(statement, status=200, **params):
    response = statement.get("/api/reports/monthly-statement/work-report", params={**PERIOD, **params})
    assert response.status_code == status, response.text
    return response.json()


def test_the_work_report_lists_the_current_process_candidates_worked_on_in_the_period(env, statement):
    body = work_report(statement)
    current = {row["candidateId"]: row for row in sheet(env)["rows"]}            # the Task report's Current process, today
    listed = {(row["userId"], row["candidateId"]) for row in body["current"]}
    # Prem Three (rejected at the interview) and Prem Five (failed prescreening) were worked on, but are not in Current process
    assert not {cid for _, cid in listed} & {"c-p3", "c-p5"} and "c-p3" not in current and "c-p5" not in current
    # Prem Two (30 Nov) and Prem Eleven (6 Dec) are in Current process but had no work in the period; Prem Seven's only record was reopened
    assert not {cid for _, cid in listed} & {"c-p2", "c-p11", "c-p7"}
    worked = {("asha", f"c-{key}") for key in ("p1", "p4", "p8", "p9", "p10", "p12")} | {("ravi", "c-p6")}
    assert listed == {pair for pair in worked if pair[1] in current}
    assert {"c-p1", "c-p8", "c-p9", "c-p6"} <= {cid for _, cid in listed}
    # Prem One completed Prescreening (1 Dec) then Forwarded (2 Dec): one row, its status now, the day of the latest work
    one = [row for row in body["current"] if row["candidateId"] == "c-p1"]
    assert len(one) == 1 and (one[0]["employee"], one[0]["lastWork"], one[0]["status"]) == ("Yuvaraj", "2026-12-02", current["c-p1"]["status"])
    for key in ("doc", "client", "name", "passportNo", "position", "ref", "status", "remarks"):
        assert one[0][key] == current["c-p1"][key], key
    # Prem Nine is Srivathsala's candidate, but Yuvaraj completed its prescreening: Yuvaraj's work
    assert ("asha", "c-p9") in listed and ("ravi", "c-p9") not in listed
    assert [row["employee"] for row in body["current"]] == sorted((row["employee"] for row in body["current"]), key=str.lower)


def test_a_recruiter_and_a_chosen_employee_see_only_that_persons_candidates(env, statement):
    chosen = work_report(statement, userId="ravi")
    assert {(row["userId"], row["candidateId"]) for row in chosen["current"]} == {("ravi", "c-p6")}
    as_user(env, "asha", Role.staff)
    own = work_report(statement)
    assert own["current"] and {row["userId"] for row in own["current"]} == {"asha"}
    assert "c-p9" not in {row["candidateId"] for row in own["current"]}    # the Task report's Current process of a recruiter: their own candidates
    assert [row["employee"] for row in own["custom"]] == ["Yuvaraj"]
    work_report(statement, 403, userId="ravi")


def test_the_work_report_excel_has_the_current_process_and_custom_report_sheets(env, statement):
    body = work_report(statement)
    response = statement.post("/api/reports/monthly-statement/work-report/export.xlsx", json=PERIOD)
    assert response.status_code == 200, response.text
    book = load_workbook(BytesIO(response.content))
    assert book.sheetnames == ["Day by day", "Current process", "Custom report"]
    current = list(book["Current process"].values)
    assert list(current[0]) == ["S.No", "Employee", "Last work", *client_status.COLUMNS[1:]]
    assert [(row[1], row[5]) for row in current[1:]] == [(row["employee"], row["name"]) for row in body["current"]]
    custom = list(book["Custom report"].values)
    assert list(custom[0]) == ["S.No", "Date", "Employee", "Status", "Work", "Client"]
    assert [list(row[2:]) for row in custom[1:]] == [["Srivathsala", "Pending", "Office accounts", "Acme Test"],
                                                     ["Yuvaraj", "Completed", "Visa file checks for the MD", None]]
    status = body["current"][0]["status"]
    narrowed = load_workbook(BytesIO(statement.post("/api/reports/monthly-statement/work-report/export.xlsx", json={**PERIOD, "status": status}).content))
    assert narrowed.sheetnames == ["Current process"]
    assert {row[9] for row in list(narrowed["Current process"].values)[1:]} == {status}
