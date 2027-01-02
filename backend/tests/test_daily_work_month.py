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
            db.add(Candidate(id=key, ref=f"CND-{key}", name=name, phone=f"90000{key[-1]}0000", source=Source.walk_in, owner_id=owner,
                             passport_no=f"p{key[-1]}234567"))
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
    assert set(asha["counts"]) == {"stages", "remarks", "added", "custom", "customCompleted", "customPending"}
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
    # initial calls are no longer work of the report (the MD asked for them out): a prescreening "yes" is its stage completion
    assert [item["kind"] for item in second["tasks"]] == ["Stage completed", "Remark", "Candidate added"]
    moved, remark, added = second["tasks"]
    assert moved["at"] == "2026-11-02T11:00:00+05:30"
    assert moved["text"] == "Ravi Kumar – Forwarded to client: Forwarded (Welder · Gulf Builders)"
    assert remark["text"].startswith("Ravi Kumar – xxx") and len(remark["text"]) <= len("Ravi Kumar – ") + service.REMARK_CHARS
    assert added["text"] == "New Person"
    assert second["custom"] == [] and second["off"] is False and second["tasksMore"] == 0
    assert second["counts"] == {"stages": 1, "remarks": 1, "added": 1, "custom": 0, "customCompleted": 0, "customPending": 0}


def test_a_day_on_the_custom_report_only_shows_every_page(world):
    third = day(build(world), "asha", "2026-11-03")
    assert third["tasks"] == []
    assert [(item["text"], item["status"]) for item in third["custom"]] == [
        ("Client: ABC Co · Work: Called 5 leads", "completed"), ("Note: Old page entry", "pending")]   # a deleted column never shows
    assert third["counts"] == {"stages": 0, "remarks": 0, "added": 0, "custom": 2, "customCompleted": 1, "customPending": 1}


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
    assert sixth["counts"] == {"stages": 0, "remarks": 55, "added": 0, "custom": 0, "customCompleted": 0, "customPending": 0}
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
    assert asha["counts"] == {"stages": 2, "remarks": 56, "added": 1, "custom": 55, "customCompleted": 53, "customPending": 2}


def test_the_figures_are_the_items_of_each_day_and_sum_to_the_person(world):
    kinds = {"Stage completed": "stages", "Remark": "remarks", "Candidate added": "added"}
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
    assert list(rows[0]) == ["S.No", "Employee", "Date", "Day", "Worked on", "Stages completed", "Remarks", "Candidates added", "Task total",
                             "Custom entries", "Completed", "Pending", "Details"]
    assert book["Daily work"].freeze_panes == "A2"
    assert len(rows) == 1 + 3 * 30 and [row[0] for row in rows[1:4]] == [1, 2, 3]
    by_day = {(row[1], row[2].date()): row for row in rows[1:]}
    assert by_day[("Yuvaraj", nov(2))][4] == "Tasks" and by_day[("Yuvaraj", nov(3))][4] == "Custom report"
    assert by_day[("Yuvaraj", nov(4))][4] == "Tasks and Custom report" and by_day[("Yuvaraj", nov(5))][4] == "No work"
    assert by_day[("Yuvaraj", nov(8))][4] == "Off" and by_day[("Yuvaraj", nov(2))][3] == "Mon"
    assert list(by_day[("Yuvaraj", nov(2))][5:12]) == [1, 1, 1, 3, 0, 0, 0]
    assert by_day[("Yuvaraj", nov(2))][12].split("\n")[0] == "11:00 Stage completed: Ravi Kumar – Forwarded to client: Forwarded (Welder · Gulf Builders)"
    assert list(by_day[("Yuvaraj", nov(3))][5:12]) == [0, 0, 0, 0, 2, 1, 1]
    assert by_day[("Yuvaraj", nov(3))][12].split("\n") == [
        "11:00 Custom report: Client: ABC Co · Work: Called 5 leads (completed)", "15:00 Custom report: Note: Old page entry (pending)"]
    assert by_day[("Yuvaraj", nov(6))][6] == 55 and by_day[("Yuvaraj", nov(6))][12].endswith("... and 5 more")   # the figure is exact past the cap
    assert by_day[("Yuvaraj", nov(7))][9:12] == (52, 52, 0)
    assert by_day[("Yuvaraj", nov(8))][12] is None                              # an off day with nothing: no details
    totals = list(book["Totals"].values)
    assert list(totals[0]) == ["S.No", "Employee", "Role", "Days on Tasks", "Days on Custom report", "Both", "No work days",
                               "Stages completed", "Remarks", "Candidates added", "Custom entries", "Completed", "Pending"]
    assert list(totals[1])[:3] == [1, "Gayathri", "Admin"]
    assert list(totals[2]) == [2, "Yuvaraj", "Recruiter", 3, 3, 1, 19, 2, 56, 1, 55, 53, 2]
    assert totals[-1][1] == "Total" and totals[-1][3:] == tuple(sum(row[c] for row in totals[1:-1]) for c in range(3, 13))
    assert len(totals) == 1 + 3 + 1
    # "No work" rows are exactly the No work total (Srivathsala has no attendance: none of her days is No work)
    assert [sum(row[4] == "No work" for row in rows[1:] if row[1] == name) for name in ("Yuvaraj", "Srivathsala")] == [19, totals[3][6]]
    named = client.get("/api/reports/monthly-statement/daily-work/export?year=2026&month=11&from_date=2026-11-30&to_date=2026-12-01")
    assert named.headers["content-disposition"] == 'attachment; filename="daily-work-2026-11-30-to-2026-12-01.xlsx"'


def test_custom_text_uses_the_page_columns():
    assert service.custom_text({"a": " x ", "b": "", "c": "z"}, [{"id": "a", "name": "A"}, {"id": "b", "name": "B"}, {"id": "c", "name": "C", "deleted": True}]) == "A: x"
    assert service.custom_text({}, None) == ""


# ------------------------------------------------------------------ the Work report (Tasks and Custom report merged, one row per item)

FIGURE_OF_WORK = {"Stage completed": "stages", "Remark": "remarks", "Candidate added": "added"}


def detailed(world, **kwargs):
    with world.sessions() as db:
        return service.build(db, db.get(User, "admin"), 2026, 11, now=NOW, detail=True, **kwargs)


def test_the_work_rows_are_exactly_the_figures_of_every_person_day_and_kind(world):
    report = detailed(world)
    rows = report["rows"]
    assert report["people"] == build(world)["people"]            # detail adds rows; the figures and lists are unchanged
    for row in report["people"]:
        for d in row["days"]:
            mine = [r for r in rows if r["userId"] == row["userId"] and r["date"] == d["date"]]
            for kind, key in FIGURE_OF_WORK.items():
                assert sum(r["work"] == kind for r in mine) == d["counts"][key], (row["name"], d["date"], kind)
            custom = [r for r in mine if r["work"] == "Custom report"]
            assert len(custom) == d["counts"]["custom"]
            assert sum(r["status"] == "Completed" for r in custom) == d["counts"]["customCompleted"]
            assert sum(r["status"] == "Pending" for r in custom) == d["counts"]["customPending"]
        assert sum(r["userId"] == row["userId"] for r in rows) == sum(row["counts"][key] for key in ("stages", "remarks", "added", "custom"))
    # past the 50-item lists: every item is a row
    assert sum(r["date"] == "2026-11-06" and r["work"] == "Remark" for r in rows) == 55
    assert sum(r["date"] == "2026-11-07" and r["work"] == "Custom report" for r in rows) == 52
    assert len({r["id"] for r in rows}) == len(rows)
    assert [r["at"] for r in rows] == sorted(r["at"] for r in rows)     # oldest first


def test_a_work_row_has_the_task_report_fields(world):
    rows = detailed(world)["rows"]
    second = [r for r in rows if r["date"] == "2026-11-02" and r["userId"] == "asha"]
    assert [r["work"] for r in second] == ["Stage completed", "Remark", "Candidate added"]
    stage, remark, added = second
    assert {k: stage[k] for k in ("time", "employee", "candidate", "passport", "jobTitle", "client", "stage", "status", "group")} == {
        "time": "11:00", "employee": "Yuvaraj", "candidate": "Ravi Kumar", "passport": "P1234567", "jobTitle": "Welder", "client": "Gulf Builders",
        "stage": "Forwarded to client", "status": "Forwarded", "group": "tasks"}
    assert stage["remarks"] == "Spoke to him, joining next week"       # the placement's latest remark (the deleted one never)
    assert (remark["candidate"], remark["client"], remark["stage"], remark["remarks"]) == ("Ravi Kumar", "Gulf Builders", "Stage", "x" * 400)
    assert (added["candidate"], added["remarks"]) == ("New Person", "Phone: 9100000001 · Source: Walk-in")
    third = [r for r in rows if r["date"] == "2026-11-03"]
    assert [(r["work"], r["client"], r["status"], r["remarks"], r["group"]) for r in third] == [
        ("Custom report", "ABC Co", "Completed", "Work: Called 5 leads", "custom"), ("Custom report", "", "Pending", "Note: Old page entry", "custom")]
    assert not any("hidden" in r["remarks"] for r in rows)                # a deleted column never shows


def test_the_work_rows_match_the_task_reports_stage_completions(world):
    from app.services import client_status
    first, last = nov(1), nov(30)
    rows = detailed(world)["rows"]
    titles = {title: no for no, title in statement_service.STAGE_TITLES.items()}
    with world.sessions() as db:
        completed = client_status.read_completed(db, db.get(User, "admin"), "Asia/Kolkata", first, last)
    for uid in ("asha", "ravi"):
        ours = {(r["candidateId"], titles[r["stage"]]) for r in rows if r["userId"] == uid and r["work"] == "Stage completed"}
        theirs = {(r["candidateId"], r["completedStage"]) for r in completed if r["ownerId"] == uid}
        assert ours == theirs and ours


def test_the_work_filters():
    current = [{"id": "a", "userId": "asha", "employee": "Yuvaraj", "name": "Ravi", "position": "Welder", "passportNo": "P1", "contact": "98400 00001",
                "ref": "Star", "client": "Gulf", "status": "Prescreening", "remarks": ""},
               {"id": "b", "userId": "ravi", "employee": "Srivathsala", "name": "Sam", "position": "Fitter", "passportNo": "P2", "contact": "",
                "ref": "", "client": "Acme", "status": "Waiting for visa", "remarks": "Visa soon"}]
    custom = [{"id": "c", "employee": "Yuvaraj", "status": "Completed", "fields": {"Work": "Office work"}},
              {"id": "d", "employee": "Srivathsala", "status": "Pending", "fields": {"Work": "Visa checks"}}]
    ids = lambda rows: [r["id"] for r in rows]      # noqa: E731
    assert ids(service.filter_current(current)) == ["a", "b"] and ids(service.filter_current(current, "waiting FOR visa")) == ["b"]
    assert ids(service.filter_current(current, q="  GULF ")) == ["a"] and ids(service.filter_current(current, q="visa")) == ["b"]
    assert ids(service.filter_current(current, q="srivathsala")) == ["b"]
    assert ids(service.filter_custom(custom, "pending")) == ["d"] and ids(service.filter_custom(custom, q="office")) == ["c"]
    assert service.shows("", "", "current") and service.shows("", "", "custom")
    assert service.shows("current", "", "current") and not service.shows("current", "", "custom")
    assert not service.shows("", "Pending", "current") and service.shows("", "Pending", "custom")
    assert service.shows("", "Prescreening", "current") and not service.shows("", "Prescreening", "custom")


def test_current_rows_one_per_employee_and_candidate_with_the_last_work():
    work = [{"group": "tasks", "candidateId": "c1", "userId": "asha", "employee": "Yuvaraj", "at": "2026-11-02T11:00:00+05:30", "date": "2026-11-02"},
            {"group": "tasks", "candidateId": "c1", "userId": "asha", "employee": "Yuvaraj", "at": "2026-11-06T10:00:00+05:30", "date": "2026-11-06"},
            {"group": "tasks", "candidateId": "c1", "userId": "ravi", "employee": "Srivathsala", "at": "2026-11-03T10:00:00+05:30", "date": "2026-11-03"},
            {"group": "tasks", "candidateId": "gone", "userId": "asha", "employee": "Yuvaraj", "at": "2026-11-04T10:00:00+05:30", "date": "2026-11-04"},
            {"group": "tasks", "candidateId": None, "userId": "asha", "employee": "Yuvaraj", "at": "2026-11-04T10:00:00+05:30", "date": "2026-11-04"},
            {"group": "custom", "candidateId": None, "userId": "asha", "employee": "Yuvaraj", "at": "2026-11-04T10:00:00+05:30", "date": "2026-11-04"}]
    placed = [{"candidateId": "c1", "applicationId": "a1", "clientId": "k", "client": "Gulf", "name": "Ravi Kumar", "position": "Welder",
               "passportNo": "P1", "contact": "", "ref": "", "doc": "", "status": "Waiting for visa", "remarks": "", "stageNo": 10, "travelled": False}]
    rows = service.current_rows(work, placed)
    assert [(r["id"], r["employee"], r["lastWork"], r["status"]) for r in rows] == [
        ("ravi:c1", "Srivathsala", "2026-11-03", "Waiting for visa"), ("asha:c1", "Yuvaraj", "2026-11-06", "Waiting for visa")]


def test_the_work_report_route_and_its_scope(client):
    period = {"from": "2026-11-01", "to": "2026-11-30"}
    answer = client.get("/api/reports/monthly-statement/work-report", params=period)
    assert answer.status_code == 200 and answer.headers["cache-control"] == "private, no-store"
    body = answer.json()
    assert set(body) == {"label", "from", "to", "timezone", "asOf", "monthComplete", "people", "current", "custom", "daily"}
    assert [p["name"] for p in body["people"]] == ["Gayathri", "Yuvaraj", "Srivathsala"] and "days" not in body["people"][0]
    # c1 (Yuvaraj's stages and remarks) and c3 (Srivathsala's stage) are in Current process; c2's only stage is October's: not worked on
    assert {(r["userId"], r["candidateId"]) for r in body["current"]} == {("asha", "c1"), ("ravi", "c3")}
    one = next(r for r in body["current"] if r["candidateId"] == "c1")
    assert (one["employee"], one["lastWork"], one["name"], one["client"], one["passportNo"], one["position"]) == (
        "Yuvaraj", "2026-11-06", "Ravi Kumar", "Gulf Builders", "P1234567", "Welder")
    assert set(one) == {"id", "userId", "employee", "lastWork", "lastAt", "candidateId", "applicationId", "clientId", "client", "name", "position",
                        "passportNo", "contact", "ref", "doc", "status", "remarks", "stageNo", "travelled"}
    assert len(body["custom"]) == sum(p["counts"]["custom"] for p in body["people"]) and {r["userId"] for r in body["custom"]} == {"asha"}
    assert set(body["custom"][0]) == {"id", "at", "date", "userId", "employee", "status", "fields"}
    assert body["custom"][0]["fields"] == {"Client": "ABC Co", "Work": "Called 5 leads"}         # the page's columns, the deleted one never
    one = client.get("/api/reports/monthly-statement/work-report", params={**period, "userId": "ravi"}).json()
    assert {r["userId"] for r in one["current"]} == {"ravi"} and one["custom"] == [] and [p["userId"] for p in one["people"]] == ["ravi"]
    client.role[0] = "asha"                                            # a recruiter: only themself
    own = client.get("/api/reports/monthly-statement/work-report", params=period).json()
    assert {r["userId"] for r in own["current"]} == {"asha"} and {r["userId"] for r in own["custom"]} == {"asha"}
    assert [p["userId"] for p in own["people"]] == ["asha"]
    assert client.get("/api/reports/monthly-statement/work-report", params={**period, "userId": "ravi"}).status_code == 403
    assert client.get("/api/reports/monthly-statement/work-report", params={"from": "2026-11-30", "to": "2026-11-01"}).status_code == 422


def test_the_work_report_excel(client):
    period = {"from": "2026-11-01", "to": "2026-11-30"}
    body = client.get("/api/reports/monthly-statement/work-report", params=period).json()
    response = client.post("/api/reports/monthly-statement/work-report/export.xlsx", json=period)
    assert response.status_code == 200 and response.headers["content-type"].startswith(XLSX)
    assert 'filename="work-report-2026-11-01-to-2026-11-30.xlsx"' in response.headers["content-disposition"]
    book = load_workbook(BytesIO(response.content))
    assert book.sheetnames == ["Current process", "Custom report", "Day by day"]
    days = list(book["Day by day"].values)
    assert list(days[0]) == ["S.No", "Date", "Day", "Employee", "Worked on", "Current process", "Custom report"] and len(days) == 1 + len(body["daily"])
    assert days[1][1].date().isoformat() == body["daily"][0]["date"] and days[1][4] == body["daily"][0]["workedOn"]
    assert book["Current process"].freeze_panes == "A2" and book["Current process"]["A1"].font.b
    current = list(book["Current process"].values)
    assert list(current[0]) == ["S.No", "Employee", "Last work", "DOC", "Client", "Candidate", "Passport", "Job title", "Agency", "Status", "Remarks"]
    assert len(current) == 1 + len(body["current"]) and [row[0] for row in current[1:]] == list(range(1, len(current)))
    ravi_kumar = next(row for row in current[1:] if row[5] == "Ravi Kumar")
    assert ravi_kumar[1] == "Yuvaraj" and ravi_kumar[2].date() == nov(6) and list(ravi_kumar[4:8]) == ["Gulf Builders", "Ravi Kumar", "P1234567", "Welder"]
    custom = list(book["Custom report"].values)
    assert list(custom[0][:4]) == ["S.No", "Date", "Employee", "Status"] and list(custom[0][4:]) == ["Client", "Work", "Note"]
    assert len(custom) == 1 + len(body["custom"]) and custom[1][1].date() == nov(3)
    pending = load_workbook(BytesIO(client.post("/api/reports/monthly-statement/work-report/export.xlsx", json={**period, "status": "pending"}).content))
    assert pending.sheetnames == ["Custom report"]                     # a Custom report status: only that table, as on screen
    assert [row[3] for row in list(pending["Custom report"].values)[1:]] == ["Pending", "Pending"]
    only = load_workbook(BytesIO(client.post("/api/reports/monthly-statement/work-report/export.xlsx", json={**period, "view": "current"}).content))
    assert only.sheetnames == ["Current process"]
    picked = [body["custom"][5]["id"], body["custom"][0]["id"], "nope"]   # the screen's own order (its sort and column filters)
    chosen = load_workbook(BytesIO(client.post("/api/reports/monthly-statement/work-report/export.xlsx",
                                               json={**period, "customIds": picked, "currentIds": []}).content))
    assert len(list(chosen["Current process"].values)) == 2            # none listed: the "no candidates" line
    assert [row[1].date().isoformat() for row in list(chosen["Custom report"].values)[1:]] == [body["custom"][5]["date"], body["custom"][0]["date"]]
    no_work = load_workbook(BytesIO(client.post("/api/reports/monthly-statement/work-report/export.xlsx",
                                                json={**period, "status": "No work"}).content))
    assert no_work.sheetnames == ["Day by day"] and {row[4] for row in list(no_work["Day by day"].values)[1:]} <= {"No work", None}
    assert client.post("/api/reports/monthly-statement/work-report/export.xlsx", json={**period, "kind": "custom"}).status_code == 422
    client.role[0] = "asha"
    assert client.post("/api/reports/monthly-statement/work-report/export.xlsx", json={**period, "userId": "ravi"}).status_code == 403


def test_day_by_day_lists_every_judged_day_in_date_order_and_names_the_no_work_dates(client):
    period = {"from": "2026-11-01", "to": "2026-11-30"}
    body = client.get("/api/reports/monthly-statement/work-report", params=period).json()
    daily, people = body["daily"], body["people"]
    order = [p["userId"] for p in people]
    assert daily == sorted(daily, key=lambda r: (r["date"], order.index(r["userId"])))        # date order, then the roster's
    assert len({r["id"] for r in daily}) == len(daily) and all(r["date"] <= body["asOf"] for r in daily)
    assert set(daily[0]) == {"id", "userId", "employee", "date", "workedOn", "tasks", "custom"}
    for person in people:                                   # the "No work" rows are exactly the No work days the card counts
        mine = [r for r in daily if r["userId"] == person["userId"]]
        assert sum(r["workedOn"] == "No work" for r in mine) == person["totals"]["noWorkDays"]
        assert sum(r["workedOn"] in ("Current process", "Current process and Custom report") for r in mine) == person["totals"]["taskDays"]
        assert sum(r["workedOn"] in ("Custom report", "Current process and Custom report") for r in mine) == person["totals"]["customDays"]
    yuvaraj = {r["date"]: r for r in daily if r["userId"] == "asha"}
    assert yuvaraj["2026-11-08"]["workedOn"] == "Off"                                           # Sunday
    assert yuvaraj["2026-11-06"]["tasks"] > 0 and yuvaraj["2026-11-06"]["workedOn"].startswith("Current process")
    assert service.shows("", "", "days") and service.shows("days", "", "days") and not service.shows("current", "", "days")
    assert not service.shows("", "Pending", "days") and not service.shows("days", "", "current")
    assert service.shows("", "No work", "days") and not service.shows("", "No work", "current") and not service.shows("", "Off", "custom")
    assert [r["id"] for r in service.filter_days(daily, q="  NO   work ")] == [r["id"] for r in daily if r["workedOn"] == "No work"]
    assert [r["id"] for r in service.filter_days(daily, "no WORK")] == [r["id"] for r in daily if r["workedOn"] == "No work"]
    assert {r["workedOn"] for r in service.filter_days(daily, "Current process days")} <= {"Current process", "Current process and Custom report"}
    assert len(service.filter_days(daily, "Custom report days")) == sum(p["totals"]["customDays"] for p in people)
    assert {r["workedOn"] for r in service.filter_days(daily, "Off")} == {"Off"}


def test_current_rows_of_an_employee_follow_the_days_worked():
    work = [{"group": "tasks", "candidateId": c, "userId": "asha", "employee": "Yuvaraj", "at": at, "date": at[:10]}
            for c, at in (("c1", "2026-12-22T10:00:00+05:30"), ("c2", "2026-12-05T10:00:00+05:30"), ("c3", "2026-12-15T10:00:00+05:30"))]
    placed = [{"candidateId": c, "applicationId": None, "clientId": None, "client": client, "name": c, "position": "", "passportNo": "",
               "contact": "", "ref": "", "doc": "", "status": "Prescreening", "remarks": "", "stageNo": 1, "travelled": False}
              for c, client in (("c1", "Alpha"), ("c2", "Zeta"), ("c3", "Beta"))]
    assert [r["lastWork"] for r in service.current_rows(work, placed)] == ["2026-12-05", "2026-12-15", "2026-12-22"]


# ------------------------------------------------------------------ the Staff report (Prescreened ... Travelled per employee)

def test_the_staff_report_counts_each_stage_like_the_task_report():
    from app.services.staff_stage_report import counted, stages
    assert [s["label"] for s in stages()][:5] == ["Prescreened", "Forwarded", "Interview scheduled", "Interview result", "Offer letter received"]
    assert [s["label"] for s in stages()][-4:] == ["Visa received", "Google review", "Visa stamping", "Travelled"] and len(stages()) == 13
    assert counted(1, "Failed") and counted(1, "Passed")                       # every prescreening is screening work
    assert counted(2, "Forwarded") and not counted(2, "Not forwarded")
    assert counted(5, "Agreed") and counted(5, "Declined") and not counted(5, "Not received")
    assert counted(10, "Arrived") and not counted(10, "Visa rejected") and counted(13, "Booked") and not counted(13, "Not travelling")
    assert counted(8, "Fit") and not counted(8, "Unfit")                        # a stage the Task report does not name: it did not end the placement


def test_the_staff_report_route_figures_candidates_and_scope(client):
    url = "/api/reports/monthly-statement/staff-report"
    period = {"from": "2026-11-01", "to": "2026-11-30"}
    answer = client.get(url, params=period)
    assert answer.status_code == 200 and answer.headers["cache-control"] == "private, no-store"
    body = answer.json()
    assert set(body) == {"from", "to", "timezone", "asOf", "monthComplete", "stages", "people", "rows"}
    people = {p["userId"]: p for p in body["people"]}
    assert [p["name"] for p in body["people"]] == ["Gayathri", "Yuvaraj", "Srivathsala"]      # the statement's roster, never the MD
    asha, ravi = people["asha"], people["ravi"]
    assert (asha["counts"]["2"], asha["counts"]["4"], asha["total"], asha["clients"]) == (1, 1, 2, 1)    # October's stage is left out
    assert (ravi["counts"]["2"], ravi["total"], ravi["clients"]) == (1, 1, 1) and people["admin"]["total"] == 0
    # every number's candidates are exactly its figure
    for person in body["people"]:
        for stage in body["stages"]:
            listed = [r for r in body["rows"] if r["userId"] == person["userId"] and r["stage"] == stage["no"]]
            assert len(listed) == person["counts"][str(stage["no"])]
    row = next(r for r in body["rows"] if r["userId"] == "asha" and r["stage"] == 4)
    assert (row["candidate"], row["passport"], row["client"], row["jobTitle"], row["stageLabel"], row["outcome"], row["date"]) == (
        "Ravi Kumar", "P1234567", "Gulf Builders", "Welder", "Interview result", "Selected", "2026-11-04")
    one = client.get(url, params={**period, "userId": "ravi"}).json()
    assert [p["userId"] for p in one["people"]] == ["ravi"] and {r["userId"] for r in one["rows"]} == {"ravi"}
    client.role[0] = "asha"                                                     # a recruiter: only themself
    assert [p["userId"] for p in client.get(url, params=period).json()["people"]] == ["asha"]
    assert client.get(url, params={**period, "userId": "ravi"}).status_code == 403
    client.role[0] = "admin"
    assert client.get(url, params={"from": "2026-11-30", "to": "2026-11-01"}).status_code == 422


def test_the_staff_report_excel(client):
    url = "/api/reports/monthly-statement/staff-report/export.xlsx"
    answer = client.post(url, json={"from": "2026-11-01", "to": "2026-11-30"})
    assert answer.status_code == 200 and answer.headers["content-type"] == XLSX
    assert "staff-report-2026-11-01-to-2026-11-30.xlsx" in answer.headers["content-disposition"]
    book = load_workbook(BytesIO(answer.content))
    assert book.sheetnames == ["Staff report", "Candidates"]
    table = [[cell.value for cell in row] for row in book["Staff report"].iter_rows()]
    assert table[0][:4] == ["S.No", "Employee", "Clients", "Prescreened"] and table[0][-1] == "Total" and len(table[0]) == 17
    assert table[2][1] == "Yuvaraj" and table[2][2] == 1 and table[2][4] == 1 and table[2][6] == 1 and table[2][-1] == 2
    assert table[-1][1] == "Total" and table[-1][2] == 1 and table[-1][4] == 2 and table[-1][-1] == 3     # one client in all
    listed = [[cell.value for cell in row] for row in book["Candidates"].iter_rows()]
    assert listed[0] == ["S.No", "Date", "Employee", "Stage", "Outcome", "Candidate", "Passport", "Client", "Job title"] and len(listed) == 4
    rows = client.get("/api/reports/monthly-statement/staff-report", params={"from": "2026-11-01", "to": "2026-11-30"}).json()["rows"]
    picked = [r["id"] for r in rows if r["userId"] == "asha" and r["stage"] == 2]           # a number clicked: only its candidates
    only = load_workbook(BytesIO(client.post(url, json={"from": "2026-11-01", "to": "2026-11-30", "rowIds": picked}).content))
    assert [[c.value for c in row][3] for row in only["Candidates"].iter_rows()][1:] == ["Forwarded"]
