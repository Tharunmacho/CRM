"""Reports > Monthly statement > Daily work: day by day, what each person worked on (Tasks, Custom report, both, nothing), kept apart from attendance.

Runs on the explicitly guarded disposable PostgreSQL DB. Agency zone Asia/Kolkata; "now" is frozen at 2026-12-05 12:00 IST, so November is finished.
November 2026 starts on a Sunday (weekly off): Sundays are the 1st, 8th, 15th, 22nd and 29th. Everyone is invented.

asha ("Yuvaraj") is in on every Mon-Sat of 2..30 except the 9th (paid leave). Her November:
  2nd  Tasks only: a call (twice, the same answer: listed once), a prescreening "yes" call (not repeated: its stage is), a stage, a remark, a candidate added
  3rd  Custom report only (one entry on the current sheet, one on an earlier page)
  4th  both: a stage, and an entry MADE on 2 December but DATED the 4th
  5th  nothing (a working day: "no work")
  6th  55 remarks (50 listed, 5 more);  7th: 52 Custom entries (50 listed, 2 more)
  8th  Sunday, 9th paid leave: off. A deleted remark on the 10th never counts.
  Outside: a stage on 31 Oct 23:50, an entry and a remark at 00:10 on 1 December.
ravi ("Srivathsala") has no attendance and one stage on the 10th; the MD ("Md Boss") is not on the attendance report roster;
the Admin ("Gayathri") is, first, with no attendance and no work.
"""
import os
from datetime import date, datetime, time, timezone
from io import BytesIO
from types import SimpleNamespace
from uuid import uuid4
from zoneinfo import ZoneInfo

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from openpyxl import load_workbook
from sqlalchemy import create_engine, text
from sqlalchemy.orm import sessionmaker

from app.core.deps import current_user
from app.db.models import (
    Application, ApplicationStage, ApplicationStatus, AttendanceCalendarDay, AuditEntry, Candidate, Client, Company, CustomReport, CustomReportRow,
    Designation, Order, Remark, Role, Source, StaffAttendanceSession, Task, TaskKind, User,
)
from app.db.session import get_db
from app.services import daily_work_month as service
from app.services import monthly_statement as statement_service
from test_database_naming import _guard_test_url, _migrate

IST = ZoneInfo("Asia/Kolkata")
NOW = datetime(2026, 12, 5, 12, 0, tzinfo=IST).astimezone(timezone.utc)
XLSX = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
COLUMNS = [{"id": "col-a", "name": "Client"}, {"id": "col-b", "name": "Work"}, {"id": "col-x", "name": "Old", "deleted": True}]


def ist(day: date, hour=0, minute=0, second=0):
    return datetime.combine(day, time(hour, minute, second), IST).astimezone(timezone.utc)


def nov(day: int) -> date:
    return date(2026, 11, day)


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
    with sessions() as db:
        long_ago = datetime(2026, 1, 1, tzinfo=timezone.utc)
        for key, name, role in (("admin", "Gayathri", Role.admin), ("mdboss", "Md Boss", Role.manager),
                                ("asha", "Yuvaraj", Role.staff), ("ravi", "Srivathsala", Role.staff)):
            db.add(User(id=key, name=name, email=f"{key}@example.test", role=role, active=True, created_at=long_ago, updated_at=long_ago))
        db.add(Client(id="client", name="Mr Contact"))
        db.flush()
        db.add(Company(id="company", client_id="client", name="Gulf Builders", country="UAE"))
        db.add(Designation(id="designation", title="Welder"))
        db.flush()
        db.add(Order(id="order", company_id="company", designation_id="designation", openings=40, country="Qatar"))
        db.flush()

        for number in range(2, 31):
            if nov(number).weekday() != 6 and number != 9:
                db.add(StaffAttendanceSession(user_id="asha", checked_in_at=ist(nov(number), 10), checked_out_at=ist(nov(number), 19),
                                              checkin_request_key=uuid4().hex, checkout_request_key=uuid4().hex))
        db.add(AttendanceCalendarDay(user_id="asha", attendance_date=nov(9), status="PL", reason="Approved leave", actor_id="admin"))

        for key, name, owner in (("c1", "Ravi Kumar", "asha"), ("c2", "Old Candidate", "asha"), ("c3", "Ravi's Candidate", "ravi")):
            db.add(Candidate(id=key, ref=f"CND-{key}", name=name, phone=f"90000{key[-1]}0000", source=Source.walk_in, owner_id=owner))
        db.flush()
        for key, owner in (("c1", "asha"), ("c2", "asha"), ("c3", "ravi")):
            db.add(Application(id=f"app-{key}", candidate_id=key, order_id="order", owner_id=owner, current_stage=2, status=ApplicationStatus.active))
        db.flush()

        def stage(key, number, outcome, at, by):
            db.add(ApplicationStage(application_id=f"app-{key}", stage=number, attempt=1, outcome=outcome, completed_by=by, owner_id=by, completed_at=at, data={}))

        stage("c1", 2, "Forwarded", ist(nov(2), 11), "asha")
        stage("c1", 4, "Selected", ist(nov(4), 11), "asha")
        stage("c2", 2, "Forwarded", ist(date(2026, 10, 31), 23, 50), "asha")    # October
        stage("c3", 2, "Forwarded", ist(nov(10), 12), "ravi")

        def call(at, interested="yes", **extra):
            db.add(AuditEntry(actor_id="asha", action="Recorded initial call", target="Ravi Kumar", entity_type="candidate", entity_id="c1",
                              meta={"called": True, "on_order": False, "interested": interested, **extra}, at=at))

        call(ist(nov(2), 10, 30))
        call(ist(nov(2), 10, 40))                                            # the same answer again that day: listed once
        call(ist(nov(2), 10, 50), source="prescreening")                     # written by finishing prescreening: the stage says it
        db.add(AuditEntry(actor_id="asha", action="Recorded initial call", target="Ravi Kumar", entity_type="candidate", entity_id="c1",
                          meta={"called": False, "on_order": False, "interested": "unreachable"}, at=ist(nov(5), 10)))   # not reached: no call

        db.add(Task(id="task-1", kind=TaskKind.stage, title="Stage", candidate_id="c1", application_id="app-c1", owner_id="asha"))
        db.flush()

        def remark(at, body="Spoke to him, joining next week", **extra):
            db.add(Remark(task_id="task-1", body=body, author_id="asha", created_at=at, **extra))

        remark(ist(nov(2), 12), "x" * 400)
        for n in range(55):
            remark(ist(nov(6), 10, n // 60, n % 60))
        remark(ist(nov(10), 12), deleted_at=ist(nov(10), 13))                 # deleted: never counts
        remark(ist(date(2026, 12, 1), 0, 10))                                 # December

        db.add(Candidate(id="added-1", ref="CND-added-1", name="New Person", phone="9100000001", source=Source.walk_in, created_by="asha",
                         created_at=ist(nov(2), 13), updated_at=ist(nov(2), 13)))

        db.add_all([CustomReport(id="cr-asha", owner_id="asha", title="Calls", is_primary=True, columns=COLUMNS),
                    CustomReport(id="cr-asha-old", owner_id="asha", title="Calls (earlier)", is_primary=False, columns=[{"id": "col-z", "name": "Note"}])])
        db.flush()

        def entry(report, made, cells, dated=None, status="completed"):
            db.add(CustomReportRow(report_id=report, cells=cells, status=status, entry_at=dated, created_at=made, updated_at=made))

        entry("cr-asha", ist(nov(3), 11), {"col-a": "ABC Co", "col-b": "Called  5 leads", "col-x": "hidden"})
        entry("cr-asha-old", ist(nov(3), 15), {"col-z": "Old page entry"}, status="pending")
        entry("cr-asha", ist(date(2026, 12, 2), 10), {"col-b": "Dated the 4th"}, dated=ist(nov(4), 12), status="pending")   # entry_at wins
        entry("cr-asha", ist(nov(5), 12), {"col-b": "Dated December"}, dated=ist(date(2026, 12, 1), 0, 10))                  # December
        for n in range(52):
            entry("cr-asha", ist(nov(7), 11, n % 60), {"col-b": f"Entry {n} " + "y" * 300})
        db.commit()


@pytest.fixture
def clock(monkeypatch):
    monkeypatch.setattr(statement_service, "utcnow", lambda: NOW)


def build(world, year=2026, month=11, **kwargs):
    with world.sessions() as db:
        return service.build(db, db.get(User, "admin"), year, month, now=NOW, **kwargs)


def person(report, uid):
    return next(row for row in report["people"] if row["userId"] == uid)


def day(report, uid, when):
    return next(row for row in person(report, uid)["days"] if row["date"] == when)


# ------------------------------------------------------------------ the shape

def test_the_answer_has_the_agreed_shape(world):
    report = build(world)
    assert set(report) == {"label", "from", "to", "timezone", "asOf", "monthComplete", "days", "people"}
    assert (report["label"], report["from"], report["to"], report["timezone"], report["asOf"], report["monthComplete"]) == (
        "November 2026", "2026-11-01", "2026-11-30", "Asia/Kolkata", "2026-12-05", True)
    assert report["days"][0] == "2026-11-01" and report["days"][-1] == "2026-11-30" and len(report["days"]) == 30
    assert [row["name"] for row in report["people"]] == ["Gayathri", "Yuvaraj", "Srivathsala"]   # the roster: the Admin first; never the MD
    assert [row["role"] for row in report["people"]] == ["Admin", "Recruiter", "Recruiter"]
    asha = person(report, "asha")
    assert set(asha) == {"userId", "name", "role", "totals", "counts", "days"} and asha["role"] == "Recruiter"
    assert set(asha["totals"]) == {"taskDays", "customDays", "bothDays", "noWorkDays"}
    assert set(asha["counts"]) == {"calls", "stages", "remarks", "added", "custom", "customCompleted", "customPending"}
    assert [row["date"] for row in asha["days"]] == report["days"]
    assert set(asha["days"][0]) == {"date", "off", "noWork", "counts", "tasks", "tasksMore", "custom", "customMore"}
    assert set(asha["days"][0]["counts"]) == set(asha["counts"])
    for row in report["people"]:   # the per-day flag marks exactly the days the No work total counts
        assert sum(d["noWork"] for d in row["days"]) == row["totals"]["noWorkDays"]
    second = day(report, "asha", "2026-11-02")
    assert all(set(item) == {"at", "kind", "text"} for item in second["tasks"])
    assert all(set(item) == {"at", "text", "status"} for item in day(report, "asha", "2026-11-03")["custom"])


# ------------------------------------------------------------------ the days

def test_a_day_on_tasks_only_lists_the_work_oldest_first(world):
    second = day(build(world), "asha", "2026-11-02")
    assert [item["kind"] for item in second["tasks"]] == ["Call", "Stage completed", "Remark", "Candidate added"]
    call, moved, remark, added = second["tasks"]
    assert call["text"] == "Ravi Kumar – Initial call: Interested" and call["at"] == "2026-11-02T10:30:00+05:30"
    assert moved["text"] == "Ravi Kumar – Forwarded to client: Forwarded (Welder · Gulf Builders)"
    assert remark["text"].startswith("Ravi Kumar – xxx") and len(remark["text"]) <= len("Ravi Kumar – ") + service.REMARK_CHARS
    assert added["text"] == "New Person"
    assert second["custom"] == [] and second["off"] is False and second["tasksMore"] == 0
    assert second["counts"] == {"calls": 1, "stages": 1, "remarks": 1, "added": 1, "custom": 0, "customCompleted": 0, "customPending": 0}


def test_a_day_on_the_custom_report_only_shows_every_page(world):
    third = day(build(world), "asha", "2026-11-03")
    assert third["tasks"] == []
    assert [(item["text"], item["status"]) for item in third["custom"]] == [
        ("Client: ABC Co · Work: Called 5 leads", "completed"), ("Note: Old page entry", "pending")]   # a deleted column never shows
    assert third["counts"] == {"calls": 0, "stages": 0, "remarks": 0, "added": 0, "custom": 2, "customCompleted": 1, "customPending": 1}


def test_a_day_on_both_and_entry_at_overrides_created_at(world):
    report = build(world)
    fourth = day(report, "asha", "2026-11-04")
    assert [item["kind"] for item in fourth["tasks"]] == ["Stage completed"]
    assert [item["text"] for item in fourth["custom"]] == ["Work: Dated the 4th"] and fourth["custom"][0]["at"].startswith("2026-11-04T12:00")
    assert day(report, "asha", "2026-11-05")["custom"] == []        # the entry made on the 5th is dated December
    december = build(world, 2026, 12)
    assert [item["text"] for item in day(december, "asha", "2026-12-01")["custom"]] == ["Work: Dated December"]


def test_a_working_day_with_nothing_and_the_off_days(world):
    report = build(world)
    fifth = day(report, "asha", "2026-11-05")
    assert fifth["tasks"] == [] and fifth["custom"] == [] and fifth["off"] is False      # an unreached call is not a call
    assert day(report, "asha", "2026-11-08")["off"] is True                               # Sunday
    assert day(report, "asha", "2026-11-09")["off"] is True                               # paid leave
    assert day(report, "asha", "2026-11-10")["tasks"] == []                               # the deleted remark


def test_lists_are_capped_and_the_rest_counted(world):
    report = build(world)
    sixth, seventh = day(report, "asha", "2026-11-06"), day(report, "asha", "2026-11-07")
    assert len(sixth["tasks"]) == 50 and sixth["tasksMore"] == 5
    assert len(seventh["custom"]) == 50 and seventh["customMore"] == 2
    # the figures count every real item, also the ones past the cap
    assert sixth["counts"] == {"calls": 0, "stages": 0, "remarks": 55, "added": 0, "custom": 0, "customCompleted": 0, "customPending": 0}
    assert seventh["counts"]["custom"] == 52 == len(seventh["custom"]) + seventh["customMore"]
    assert seventh["counts"]["customCompleted"] + seventh["counts"]["customPending"] == 52
    assert all(len(item["text"]) <= service.CUSTOM_CHARS for item in seventh["custom"])


def test_work_outside_the_period_and_other_peoples_work_are_left_out(world):
    report = build(world)
    asha = person(report, "asha")
    texts = [item["text"] for row in asha["days"] for item in row["tasks"]]
    assert not any("Old Candidate" in text or "Ravi's Candidate" in text for text in texts)
    ravi = person(report, "ravi")
    assert [item["text"] for item in day(report, "ravi", "2026-11-10")["tasks"]][0].startswith("Ravi's Candidate – ")
    december = build(world, 2026, 12)
    assert [item["kind"] for item in day(december, "asha", "2026-12-01")["tasks"]] == ["Remark"]
    assert ravi["totals"] == {"taskDays": 1, "customDays": 0, "bothDays": 0, "noWorkDays": 0}    # no attendance: no day is "no work"


def test_totals(world):
    asha = person(build(world), "asha")
    # Tasks: 2nd, 4th, 6th. Custom: 3rd, 4th, 7th. Both: 4th. No work: 24 working days in (25 Mon-Sat less the leave day) less those five.
    assert asha["totals"] == {"taskDays": 3, "customDays": 3, "bothDays": 1, "noWorkDays": 19}
    # every real item of the month: remarks 1 + 55 (past the cap too), entries 2 + 1 + 52 (52 completed on the 7th)
    assert asha["counts"] == {"calls": 1, "stages": 2, "remarks": 56, "added": 1, "custom": 55, "customCompleted": 53, "customPending": 2}


def test_the_figures_are_the_items_of_each_day_and_sum_to_the_person(world):
    kinds = {"Call": "calls", "Stage completed": "stages", "Remark": "remarks", "Candidate added": "added"}
    for row in build(world)["people"]:
        for d in row["days"]:
            c = d["counts"]
            assert sum(c[key] for key in kinds.values()) == len(d["tasks"]) + d["tasksMore"]
            assert c["custom"] == len(d["custom"]) + d["customMore"] == c["customCompleted"] + c["customPending"]
            if not d["tasksMore"]:
                for kind, key in kinds.items():
                    assert c[key] == sum(item["kind"] == kind for item in d["tasks"])
            if not d["customMore"]:
                assert c["customCompleted"] == sum(item["status"] == "completed" for item in d["custom"])
        assert row["counts"] == {key: sum(d["counts"][key] for d in row["days"]) for key in row["counts"]}


def test_a_month_in_progress_counts_no_work_only_before_today(world):
    with world.sessions() as db:
        report = service.build(db, db.get(User, "admin"), 2026, 11, now=datetime(2026, 11, 6, 12, tzinfo=IST))
    assert report["monthComplete"] is False and report["asOf"] == "2026-11-06"
    assert person(report, "asha")["totals"]["noWorkDays"] == 1          # the 5th; the 6th is today


def test_a_chosen_period(world):
    report = build(world, from_date=nov(30), to_date=date(2026, 12, 1))
    assert report["days"] == ["2026-11-30", "2026-12-01"] and report["label"] == "2026-11-30 to 2026-12-01"
    assert [item["kind"] for item in day(report, "asha", "2026-12-01")["tasks"]] == ["Remark"]


# ------------------------------------------------------------------ the routes and the workbook

@pytest.fixture
def client(world, clock):
    from app.api.routers.monthly_statement import router
    from app.api.routers import reports
    app = FastAPI()
    app.include_router(router)
    app.include_router(reports.router)
    role = ["admin"]

    def session():
        with world.sessions() as db:
            yield db

    def user():
        with world.sessions() as db:
            return db.get(User, role[0])

    app.dependency_overrides[get_db] = session
    app.dependency_overrides[current_user] = user
    handle = TestClient(app)
    handle.role = role
    return handle


@pytest.mark.parametrize("who,status", [("admin", 200), ("mdboss", 200), ("asha", 403), ("ravi", 403)])
def test_only_admin_and_md_may_read_it(client, who, status):
    client.role[0] = who
    assert client.get("/api/reports/monthly-statement/daily-work?year=2026&month=11").status_code == status
    assert client.get("/api/reports/monthly-statement/daily-work/export?year=2026&month=11").status_code == status


def test_the_route_answers_and_refuses_a_bad_period(client):
    response = client.get("/api/reports/monthly-statement/daily-work?year=2026&month=11")
    assert response.status_code == 200 and response.headers["cache-control"] == "private, no-store"
    assert person(response.json(), "asha")["totals"]["bothDays"] == 1
    assert client.get("/api/reports/monthly-statement/daily-work?year=2026&month=11&from_date=2026-12-02&to_date=2026-11-30").status_code == 422
    assert client.get("/api/reports/monthly-statement/daily-work?year=2026&month=13").status_code == 422


def test_the_export_opens_with_the_right_sheets_and_headers(client):
    response = client.get("/api/reports/monthly-statement/daily-work/export?year=2026&month=11")
    assert response.status_code == 200 and response.headers["content-type"].startswith(XLSX)
    assert response.headers["content-disposition"] == 'attachment; filename="daily-work-2026-11.xlsx"'
    book = load_workbook(BytesIO(response.content))
    assert book.sheetnames == ["Daily work", "Totals"]
    rows = list(book["Daily work"].values)
    assert list(rows[0]) == ["S.No", "Employee", "Date", "Day", "Worked on", "Calls", "Stages completed", "Remarks", "Candidates added", "Task total",
                             "Custom entries", "Completed", "Pending", "Details"]
    assert book["Daily work"].freeze_panes == "A2"
    assert len(rows) == 1 + 3 * 30 and [row[0] for row in rows[1:4]] == [1, 2, 3]
    by_day = {(row[1], row[2].date()): row for row in rows[1:]}
    assert by_day[("Yuvaraj", nov(2))][4] == "Tasks" and by_day[("Yuvaraj", nov(3))][4] == "Custom report"
    assert by_day[("Yuvaraj", nov(4))][4] == "Tasks and Custom report" and by_day[("Yuvaraj", nov(5))][4] == "No work"
    assert by_day[("Yuvaraj", nov(8))][4] == "Off" and by_day[("Yuvaraj", nov(2))][3] == "Mon"
    assert list(by_day[("Yuvaraj", nov(2))][5:13]) == [1, 1, 1, 1, 4, 0, 0, 0]
    assert by_day[("Yuvaraj", nov(2))][13].split("\n")[0] == "10:30 Call: Ravi Kumar – Initial call: Interested"
    assert list(by_day[("Yuvaraj", nov(3))][5:13]) == [0, 0, 0, 0, 0, 2, 1, 1]
    assert by_day[("Yuvaraj", nov(3))][13].split("\n") == [
        "11:00 Custom report: Client: ABC Co · Work: Called 5 leads (completed)", "15:00 Custom report: Note: Old page entry (pending)"]
    assert by_day[("Yuvaraj", nov(6))][7] == 55 and by_day[("Yuvaraj", nov(6))][13].endswith("... and 5 more")   # the figure is exact past the cap
    assert by_day[("Yuvaraj", nov(7))][10:13] == (52, 52, 0)
    assert by_day[("Yuvaraj", nov(8))][13] is None                              # an off day with nothing: no details
    totals = list(book["Totals"].values)
    assert list(totals[0]) == ["S.No", "Employee", "Role", "Days on Tasks", "Days on Custom report", "Both", "No work days", "Calls",
                               "Stages completed", "Remarks", "Candidates added", "Custom entries", "Completed", "Pending"]
    assert list(totals[1])[:3] == [1, "Gayathri", "Admin"]
    assert list(totals[2]) == [2, "Yuvaraj", "Recruiter", 3, 3, 1, 19, 1, 2, 56, 1, 55, 53, 2]
    assert totals[-1][1] == "Total" and totals[-1][3:] == tuple(sum(row[c] for row in totals[1:-1]) for c in range(3, 14))
    assert len(totals) == 1 + 3 + 1
    # "No work" rows are exactly the No work total (Srivathsala has no attendance: none of her days is No work)
    assert [sum(row[4] == "No work" for row in rows[1:] if row[1] == name) for name in ("Yuvaraj", "Srivathsala")] == [19, totals[3][6]]
    named = client.get("/api/reports/monthly-statement/daily-work/export?year=2026&month=11&from_date=2026-11-30&to_date=2026-12-01")
    assert named.headers["content-disposition"] == 'attachment; filename="daily-work-2026-11-30-to-2026-12-01.xlsx"'


def test_custom_text_uses_the_page_columns():
    assert service.custom_text({"a": " x ", "b": "", "c": "z"}, [{"id": "a", "name": "A"}, {"id": "b", "name": "B"}, {"id": "c", "name": "C", "deleted": True}]) == "A: x"
    assert service.custom_text({}, None) == ""
