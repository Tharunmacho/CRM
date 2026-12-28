"""Reports > Monthly statement: attendance and work numbers per employee, the pay basis, month boundaries in agency time, the workbook
(real formulas, yellow salary cell, detail sheets) and the admin/MD-only routes.

Runs on the explicitly guarded disposable PostgreSQL DB. Agency zone Asia/Kolkata (UTC+5:30); "now" is frozen at 2026-12-05 12:00 IST so November
is a finished month. Everyone is invented.

November 2026 starts on a Sunday (the default weekly off): Sundays are the 1st, 8th, 15th, 22nd and 29th. Attendance is tracked from a person's
first record, so the 1st never counts for anyone.
  asha   standard day = 10:00-19:00 on every Mon-Sat of 2..30 except: 3rd in 10:30 out 19:30 (late, still a full day), 4th in 11:00 (60 min short,
         the monthly 60-minute grace pays it), 5th in 11:30 (90 min short, grace spent: 90 unpaid), 6th nothing (absent), 9th paid leave, 10th unpaid
         leave, 12th in 10:00 never out (a missed check-out the policy has by now turned into an absent day).
  ravi   standard days except the 2nd in 12:00 (120 short: 60 grace, 60 unpaid) and 30 minutes of approved overtime on the 3rd, which cancels 30 of them.
  mdboss (manager) one full day only; nobody (a recruiter) has no attendance at all; admin has attendance but is never listed.
Work: boundary rows sit at 2026-11-01 00:05, 2026-11-30 23:30 (November) and 2026-12-01 00:10 IST (December).
Custom report (asha): the current sheet has entries on the 3rd (completed), the 4th (made on 2 Dec, dated the 4th: pending), the 30th 23:30
(completed) and 1 Dec 00:10 (made on the 5th: December); an earlier page has one more on the 3rd (pending), one on Sunday the 8th (completed)
and one on 31 Oct 23:50 (October). ravi has an empty current sheet.
"""
import os
from datetime import date, datetime, time, timedelta, timezone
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
    Application, ApplicationStage, ApplicationStatus, AttendanceCalendarDay, AttendanceHRRequest, AuditEntry, Candidate, Client, Company, CustomReport, CustomReportRow,
    Designation, Order, Role, Source, StaffAttendanceSession, TodoItem, TodoSheetRow, User,
)
from app.db.session import get_db
from app.services import monthly_statement as statement_service
from app.services import monthly_statement_export as export
from test_database_naming import _guard_test_url, _migrate

IST = ZoneInfo("Asia/Kolkata")
NOW = datetime(2026, 12, 5, 12, 0, tzinfo=IST).astimezone(timezone.utc)
XLSX = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"


def ist(day: date, hour=0, minute=0):
    return datetime.combine(day, time(hour, minute), IST).astimezone(timezone.utc)


def nov(day: int) -> date:
    return date(2026, 11, day)


# ------------------------------------------------------------------ the data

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
        for key, name, role in (("admin", "Administrator", Role.admin), ("mdboss", "Md Boss", Role.manager), ("asha", "Gayathri", Role.staff),
                                ("ravi", "Yuvaraj", Role.staff), ("nobody", "Sangeetha", Role.staff), ("sri", "Srivathsala", Role.staff), ("sudhagar", "Sudhagar", Role.staff)):
            db.add(User(id=key, name=name, email=f"{key}@example.test", role=role, active=True, created_at=long_ago, updated_at=long_ago))
        db.add(Client(id="client", name="Mr Contact"))
        db.flush()
        db.add(Company(id="company", client_id="client", name="Gulf Builders", country="UAE"))
        db.add(Designation(id="designation", title="Welder"))
        db.flush()
        db.add(Order(id="order", company_id="company", designation_id="designation", openings=40, country="Qatar"))
        db.flush()

        def punch(user, day: date, start=(10, 0), end=(19, 0)):
            db.add(StaffAttendanceSession(user_id=user, checked_in_at=ist(day, *start), checked_out_at=ist(day, *end) if end else None,
                                          checkin_request_key=uuid4().hex, checkout_request_key=uuid4().hex if end else None))

        def standard_days(user, skip):
            for number in range(2, 31):
                if nov(number).weekday() != 6 and number not in skip:
                    punch(user, nov(number))

        # asha
        standard_days("asha", {3, 4, 5, 6, 9, 10, 12})
        punch("asha", nov(3), (10, 30), (19, 30))
        punch("asha", nov(4), (11, 0), (19, 0))
        punch("asha", nov(5), (11, 30), (19, 0))
        punch("asha", nov(12), (10, 0), None)
        db.add_all([AttendanceCalendarDay(user_id="asha", attendance_date=nov(9), status="PL", reason="Approved leave", actor_id="admin"),
                    AttendanceCalendarDay(user_id="asha", attendance_date=nov(10), status="UL", reason="Unpaid leave taken", actor_id="admin")])
        # ravi
        standard_days("ravi", {2})
        punch("ravi", nov(2), (12, 0), (19, 0))
        db.add(AttendanceHRRequest(user_id="ravi", request_key=uuid4().hex, attendance_date=nov(3), kind="extra_ot", minutes=30,
                                   reason="Stayed late for a client", status="approved"))
        # the MD, and the administrator (who is never listed)
        punch("mdboss", nov(2))
        punch("admin", nov(2))
        # December: one early session for ravi that must not touch November (00:10 on the 1st)
        db.add(StaffAttendanceSession(user_id="ravi", checked_in_at=ist(date(2026, 12, 1), 0, 10), checked_out_at=ist(date(2026, 12, 1), 9, 0),
                                      checkin_request_key=uuid4().hex, checkout_request_key=uuid4().hex))

        made = set()

        def did(key, stage, outcome, at, by, *, owner="asha"):
            if key not in made:
                made.add(key)
                db.add(Candidate(id=key, ref=f"CND-{key}", name=f"Candidate {key}", phone=f"90000{len(made):05}", source=Source.walk_in, owner_id=owner))
                db.flush()
                db.add(Application(id=f"app-{key}", candidate_id=key, order_id="order", owner_id=owner, current_stage=1, status=ApplicationStatus.active))
                db.flush()
            db.add(ApplicationStage(application_id=f"app-{key}", stage=stage, attempt=1, outcome=outcome, completed_by=by, owner_id=owner,
                                    completed_at=at, data={}))

        did("c1", 1, "Passed", ist(nov(3), 11), "asha")
        did("c1", 2, "Forwarded", ist(nov(4), 11), "asha")
        did("c1", 3, "Scheduled", ist(nov(30), 23, 30), "asha")             # the last half hour of November
        did("c1", 4, "Selected", ist(date(2026, 12, 1), 0, 10), "asha")     # December
        did("c2", 2, "Forwarded", ist(date(2026, 10, 31), 23, 50), "asha")  # October
        did("c3", 2, "Forwarded", ist(nov(1), 0, 5), "asha")                # the first five minutes of November
        did("c4", 13, "Booked", ist(nov(15), 12), "ravi", owner="ravi")
        did("c5", 5, "Declined", ist(nov(16), 12), "ravi", owner="ravi")
        did("c6", 2, "Not forwarded", ist(nov(17), 12), "ravi", owner="ravi")   # not a counted outcome, still a stage completed
        db.add(Candidate(id="c-call", ref="CND-call", name="Candidate call", phone="9000099999", source=Source.walk_in))
        db.add(AuditEntry(actor_id="asha", action="Recorded initial call", target="c-call", entity_type="candidate", entity_id="c-call",
                          meta={"called": True, "on_order": False, "interested": "no"}, at=ist(nov(6), 15)))

        def candidate(key, created_at, by, intake):
            db.add(Candidate(id=key, ref=f"CND-{key}", name=f"Candidate {key}", phone=f"9100{key[-3:]}00", source=Source.walk_in, created_by=by,
                             intake_owner_id=intake, created_at=created_at, updated_at=created_at))

        candidate("add-001", ist(nov(1), 0, 5), "asha", "asha")
        candidate("add-002", ist(nov(30), 23, 30), "asha", "ravi")
        candidate("add-003", ist(date(2026, 12, 1), 0, 10), "asha", "asha")
        candidate("add-004", ist(date(2026, 10, 31), 23, 59), "asha", "asha")
        # asha's to-dos: due in November (one done, one open), after the month, before it
        for title, due, done in (("Call agent", ist(nov(10), 10), True), ("Send letters", ist(nov(30), 23, 30), False),
                                 ("Next month", ist(date(2026, 12, 1), 0, 10), True), ("Last month", ist(date(2026, 10, 31), 23, 50), True)):
            db.add(TodoItem(owner_id="asha", title=title, due_at=due, done=done))
        # Distinct persisted lines can share a purpose. Carry-over never creates another work date.
        for owner, day, status in (("asha", nov(1), "completed"), ("asha", nov(1), "completed"),
                                   ("asha", nov(30), "pending"), ("asha", date(2026, 10, 31), "pending"),
                                   ("ravi", nov(30), "completed")):
            db.add(TodoSheetRow(owner_id=owner, work_date=day, section="admin", purpose="Call agent", status=status))
        # day closes: the 3rd, the 30th (handed in just after midnight, on December 1st) and December 1st itself
        for day, at in (("2026-11-03", ist(nov(3), 19, 30)), ("2026-11-30", ist(date(2026, 12, 1), 0, 20)), ("2026-12-01", ist(date(2026, 12, 1), 19, 0))):
            db.add(AuditEntry(actor_id="asha", action="Daily report submitted", target="Gayathri", entity_type="user", entity_id="asha",
                              meta={"date": day}, at=at))
        # Custom report pages: asha's current sheet and an earlier page; ravi's sheet is empty
        db.add_all([CustomReport(id="cr-asha", owner_id="asha", title="Calls", is_primary=True),
                    CustomReport(id="cr-asha-old", owner_id="asha", title="Calls (earlier)", is_primary=False),
                    CustomReport(id="cr-ravi", owner_id="ravi", title="Calls", is_primary=True)])
        db.flush()
        for report, status, made, dated in (("cr-asha", "completed", ist(nov(3), 11), None),
                                             ("cr-asha", "pending", ist(date(2026, 12, 2), 10), ist(nov(4), 12)),   # entry_at wins over created_at
                                             ("cr-asha", "completed", ist(nov(30), 23, 30), None),
                                             ("cr-asha", "completed", ist(nov(5), 12), ist(date(2026, 12, 1), 0, 10)),   # dated December
                                             ("cr-asha-old", "pending", ist(nov(3), 15), None),
                                             ("cr-asha-old", "completed", ist(nov(8), 12), None),                     # a Sunday
                                             ("cr-asha-old", "completed", ist(date(2026, 10, 31), 23, 50), None)):    # October
            db.add(CustomReportRow(report_id=report, cells={}, status=status, entry_at=dated, created_at=made, updated_at=made))
        db.commit()


@pytest.fixture
def clock(monkeypatch):
    monkeypatch.setattr(statement_service, "utcnow", lambda: NOW)


def build(world, year=2026, month=11, who="admin"):
    with world.sessions() as db:
        return statement_service.build(db, db.get(User, who), year, month, now=NOW)


def people(statement):
    return {person["userId"]: person for person in statement["people"]}


# ------------------------------------------------------------------ attendance and pay basis

def test_one_line_per_employee_never_the_administrator(world):
    statement = build(world)
    assert [person["name"] for person in statement["people"]] == ["Gayathri", "Yuvaraj", "Srivathsala", "Sangeetha"]
    assert {person["role"] for person in statement["people"]} == {"Recruiter"}
    assert statement["label"] == "November 2026" and statement["calendarDays"] == 30 and statement["monthComplete"] is True
    assert statement["workMinutesPerDay"] == 480 and statement["timezone"] == "Asia/Kolkata"


def test_attendance_numbers_are_the_policys_own(world):
    asha = people(build(world))["asha"]
    a = asha["attendance"]
    assert a["workingDays"] == 25                    # 2..30 is 29 days, less the four Sundays
    assert a["presentDays"] == 21 and a["absentDays"] == 2 and a["paidLeaveDays"] == 1 and a["unpaidLeaveDays"] == 1 and a["offDays"] == 4
    assert a["lateDays"] == 3                        # the 3rd (30 min after the start, a full day), the 4th and the 5th
    assert a["missedCheckOuts"] == 1                 # the 12th: logged in, never out (the policy charges it as absent, it is not a second absence here)
    assert a["workedMinutes"] == 18 * 480 + 480 + 420 + 390
    assert a["unpaidMinutes"] == 480 * 3 + 90        # two absent days and the unpaid leave day at a full day each, plus 90 minutes short
    assert asha["trackedFrom"] == "2026-11-02"
    assert asha["notes"] == ["Attendance recorded from 02 Nov: earlier days are not deducted."]     # the 1st was before the first record


def test_pay_basis_counts_a_whole_day_once_and_short_time_in_days(world):
    asha = people(build(world))["asha"]["pay"]
    assert asha["calendarDays"] == 30 and asha["shortMinutes"] == 90
    assert asha["shortDays"] == 0.19                 # 90 / 480
    assert asha["daysToDeduct"] == 3.19              # 2 absent + 1 unpaid leave + 0.1875, NOT also the 1440 minutes of those full days
    assert asha["payableDays"] == 26.81


def test_approved_overtime_cancels_short_time_before_it_becomes_days(world):
    ravi = people(build(world))["ravi"]
    assert ravi["attendance"]["absentDays"] == 0 and ravi["attendance"]["presentDays"] == 25
    assert ravi["pay"]["shortMinutes"] == 30         # 60 unpaid after the grace, less the 30 minutes of overtime
    assert ravi["pay"]["daysToDeduct"] == 0.06 and ravi["pay"]["payableDays"] == 29.94


def test_a_person_with_no_attendance_is_listed_with_a_warning_not_a_deduction(world):
    nobody = people(build(world))["nobody"]
    assert nobody["attendance"]["presentDays"] == 0 and nobody["attendance"]["workingDays"] == 0
    assert nobody["pay"]["daysToDeduct"] == 0 and nobody["pay"]["payableDays"] == 30
    assert nobody["trackedFrom"] is None and nobody["notes"] == ["No attendance record: nothing is deducted."]
    assert nobody["work"]["stagesCompleted"] == 0 and nobody["work"]["todosDue"] == 0 and nobody["work"]["dayReportsExpected"] == 0


def test_monthly_statement_has_only_the_attendance_report_roster(world):
    assert set(people(build(world))) == {"asha", "ravi", "nobody", "sri"}


def test_a_month_in_progress_is_flagged_provisional(world):
    with world.sessions() as db:
        statement = statement_service.build(db, db.get(User, "admin"), 2026, 11, now=datetime(2026, 11, 20, 12, tzinfo=IST))
    assert statement["monthComplete"] is False
    assert "Month not finished: provisional." in people(statement)["asha"]["notes"]


def test_the_pay_rule_is_a_pure_function_of_the_policy_summary():
    days = [{"lateUnpaidMinutes": 120}, {"lateUnpaidMinutes": 0}, {"lateUnpaidMinutes": 240}]
    pay = statement_service.pay_basis({"absentDays": 1, "unpaidLeaveDays": 2, "otOffsetMinutes": 60}, days, 31, 480)
    assert pay["shortMinutes"] == 300 and pay["shortDays"] == 0.62
    assert pay["daysToDeduct"] == 3.62 and pay["payableDays"] == 27.38
    assert statement_service.pay_basis({"absentDays": 40}, [], 30, 480)["payableDays"] == 0     # never below zero
    assert statement_service.pay_basis({}, [], 30, 480)["daysToDeduct"] == 0


# ------------------------------------------------------------------ work done and month boundaries

def test_work_done_counts_the_agency_month(world):
    work = people(build(world))["asha"]["work"]
    assert work["prescreened"] == 1 and work["shortlisted"] == 1      # c1 stage 1 (3rd) and stage 3 at 23:30 on the 30th
    assert work["forwarded"] == 2                                     # c1 on the 4th and c3 at 00:05 on the 1st; c2 on 31 Oct 23:50 is October's
    assert work["interviews"] == 0                                    # c1's result came at 00:10 on 1 December
    assert work["stages"][1] == 2                                     # the Passed prescreening and the initial call that ended in a no
    assert work["stages"][2] == 2 and work["stages"][3] == 1 and work["stages"][4] == 0
    assert work["stagesCompleted"] == 2 + 2 + 1


def test_candidates_added_and_assigned_use_the_month_boundaries(world):
    asha, ravi = people(build(world))["asha"]["work"], people(build(world))["ravi"]["work"]
    assert asha["candidatesAdded"] == 2                               # 00:05 on the 1st and 23:30 on the 30th; not 00:10 on 1 Dec, not 31 Oct
    assert asha["candidatesAssigned"] == 1                            # intake recruiter asha: only the one on the 1st (the 30th went to ravi)
    assert ravi["candidatesAssigned"] == 1 and ravi["candidatesAdded"] == 0


def test_other_work_figures_come_from_the_daily_report_definitions(world):
    ravi = people(build(world))["ravi"]["work"]
    assert ravi["travelled"] == 1 and ravi["offers"] == 1 and ravi["forwarded"] == 0   # 'Not forwarded' is not a forward
    assert ravi["stages"][2] == 1 and ravi["stages"][13] == 1 and ravi["stagesCompleted"] == 3


def test_organizer_lines_and_legacy_todos_count_once_per_owner_and_original_month(world):
    november = people(build(world))
    work = november["asha"]["work"]
    assert (work["todosDue"], work["todosDone"], work["todosPending"]) == (5, 3, 2)
    assert november["ravi"]["work"]["todosDue"] == 1
    assert people(build(world, 2026, 12))["asha"]["work"]["todosDue"] == 1


def test_day_reports_submitted_against_the_days_present(world):
    work = people(build(world))["asha"]["work"]
    assert work["dayReportsSubmitted"] == 2                           # the 3rd and the 30th (handed in after midnight); not the 1st of December
    assert work["dayReportsExpected"] == 21


def test_december_gets_what_november_did_not(world):
    december = people(build(world, 2026, 12))
    asha = december["asha"]["work"]
    assert asha["interviews"] == 1 and asha["forwarded"] == 0 and asha["candidatesAdded"] == 1 and asha["todosDue"] == 1 and asha["dayReportsSubmitted"] == 1
    assert december["ravi"]["attendance"]["presentDays"] == 1         # the 00:10 session on 1 December
    assert december["ravi"]["trackedFrom"] == "2026-11-02"


def test_detail_inputs_hold_every_day_and_every_work_item(world):
    asha = people(build(world))["asha"]
    days = {day["date"]: day for day in asha["days"]}
    assert len(days) == 29 and days["2026-11-06"]["mark"] == "A" and days["2026-11-12"]["mark"] == "M" and days["2026-11-09"]["status"] == "Paid leave"
    assert days["2026-11-05"]["checkIn"] == "11:30" and days["2026-11-05"]["lateMinutes"] == 90
    kinds = [item["kind"] for item in asha["items"]]
    assert kinds.count("Stage completed") == 5 and kinds.count("Candidate added") == 2
    assert any(item["detail"] == "Prescreening: Not interested at the initial call" for item in asha["items"])
    assert not any("Call agent" in str(item) for item in asha["items"])   # a to-do's text is private
    assert {item["order"] for item in asha["items"] if item["kind"] == "Stage completed" and item["order"]} == {"Welder · Gulf Builders"}   # no generated order number
    assert not any("candidateId" in item for item in asha["items"])                                                     # no generated candidate ID


# ------------------------------------------------------------------ custom report

def test_custom_report_entries_count_by_their_date_across_every_page(world):
    november = people(build(world))
    report = november["asha"]["customReport"]
    # the 3rd (two, one per page), the 4th (entry_at, not the December created_at), the 30th at 23:30 and Sunday the 8th; not 1 Dec, not 31 Oct
    assert (report["entries"], report["completed"], report["pending"]) == (5, 3, 2)
    assert report["daysWithEntries"] == 3                             # the 3rd, 4th and 30th; the 8th is a weekly off, not a day present
    # every past day she came in (21 present plus the missed check-out on the 12th) less the three days with entries
    assert report["daysMissed"] == 22 - 3
    days = {day["date"]: day for day in november["asha"]["days"]}
    assert days["2026-11-03"]["customEntries"] == 2 and days["2026-11-04"]["customEntries"] == 1 and days["2026-11-05"]["customEntries"] == 0
    assert november["ravi"]["customReport"] == {"daysWithEntries": 0, "daysMissed": 25, "entries": 0, "completed": 0, "pending": 0}
    assert november["nobody"]["customReport"] == {"daysWithEntries": 0, "daysMissed": 0, "entries": 0, "completed": 0, "pending": 0}
    december = people(build(world, 2026, 12))["asha"]["customReport"]
    assert (december["entries"], december["completed"], december["pending"]) == (1, 1, 0)


def test_custom_report_days_missed_count_only_days_before_today():
    zone = ZoneInfo("Asia/Kolkata")
    days = [{"date": f"2026-11-{n:02d}", "status": "P", "checkIn": ist(nov(n), 10), "checkOut": ist(nov(n), 19)} for n in (2, 3, 4)]
    days.append({"date": "2026-11-05", "status": "A"})
    work = statement_service.custom_report_work(days, {"2026-11-02": (2, 1), "2026-11-05": (1, 0)}, "2026-11-04", zone)
    # the 2nd has entries; the 3rd is missed; the 4th is today (not missed yet); the 5th was absent (its entry still counts)
    assert work == {"daysWithEntries": 1, "daysMissed": 1, "entries": 3, "completed": 1, "pending": 2}


def test_custom_report_is_in_the_screen_view_also_when_attendance_only(client):
    for params in ({"year": 2026, "month": 11}, {"year": 2026, "month": 11, "attendance_only": True}):
        body = client.get("/api/reports/monthly-statement", params=params).json()
        asha = next(person for person in body["people"] if person["userId"] == "asha")
        assert asha["customReport"] == {"daysWithEntries": 3, "daysMissed": 19, "entries": 5, "completed": 3, "pending": 2}
        assert any(line.startswith("Custom report:") for line in body["definitions"])


# ------------------------------------------------------------------ the workbook

def workbook(world):
    return load_workbook(BytesIO(export.xlsx_bytes(build(world))))


def column(sheet, header):
    return next(cell.column_letter for cell in sheet[1] if cell.value == header)


def test_workbook_has_a_summary_first_then_one_sheet_per_employee(world):
    book = workbook(world)
    assert book.sheetnames == ["Summary", "Gayathri", "Yuvaraj", "Srivathsala", "Sangeetha"]
    summary = book["Summary"]
    assert [cell.value for cell in summary[1]][:3] == ["Employee", "Role", "Days in month"]
    assert [summary.cell(row=row, column=1).value for row in range(2, 6)] == ["Gayathri", "Yuvaraj", "Srivathsala", "Sangeetha"]
    asha = {cell.value: summary.cell(row=2, column=cell.column).value for cell in summary[1]}
    assert asha["Present days"] == 21 and asha["Absent days"] == 2 and asha["Days to deduct"] == 3.19 and asha["Payable days"] == 26.81
    assert asha["Stages completed"] == 5 and asha["Candidates added"] == 2 and asha["Day reports expected"] == 21


def test_summary_has_the_custom_report_columns_after_the_salary(world):
    summary = workbook(world)["Summary"]
    headers = [cell.value for cell in summary[1]]
    at = headers.index("Payable salary")
    assert headers[at + 1:at + 5] == list(export.CUSTOM_HEADERS) and headers[at + 5] == "Candidates added" and headers[-1] == "Notes"
    assert len(export.WIDTHS) == len(headers)
    # the formulas still point at the same columns: salary P, per-day Q, deduction R, payable S
    assert (export.SALARY, export.PER_DAY, export.DEDUCTION, export.PAYABLE) == ("P", "Q", "R", "S")
    assert [column(summary, h) for h in ("Monthly salary", "Per-day amount", "Deduction", "Payable salary")] == ["P", "Q", "R", "S"]
    assert summary["Q2"].value == '=IF(P2="","",P2/C2)' and summary["R2"].value == '=IF(P2="","",ROUND(N2*Q2,2))' and summary["S2"].value == '=IF(P2="","",P2-R2)'
    asha = {cell.value: summary.cell(row=2, column=cell.column).value for cell in summary[1]}
    assert [asha[h] for h in export.CUSTOM_HEADERS] == [3, 19, 3, 2]


def test_attendance_only_summary_keeps_the_custom_report_columns():
    statement = {"attendanceOnly": True, "customPeriod": False, "label": "November 2026", "monthComplete": True, "definitions": [],
                 "people": [{"name": "A", "role": "Recruiter", "notes": [], "customReport": {"daysWithEntries": 4, "daysMissed": 1, "completed": 6, "pending": 2},
                             "attendance": {key: 0 for key in ("workingDays", "presentDays", "lateDays", "absentDays", "paidLeaveDays", "unpaidLeaveDays",
                                                               "offDays", "missedCheckOuts", "workedMinutes")},
                             "pay": {"calendarDays": 30, "shortMinutes": 0, "daysToDeduct": 0, "payableDays": 30}}]}
    sheet = export.summary_sheet(statement)
    headers, row = sheet["rows"][0], sheet["rows"][1]
    assert headers == [*export.ATTENDANCE_HEADERS, *export.SALARY_HEADERS, *export.CUSTOM_HEADERS, "Notes"]
    assert len(sheet["widths"]) == len(headers) == len(row)
    assert row[len(export.ATTENDANCE_HEADERS) + 4:-1] == [4, 1, 6, 2]
    assert row[len(export.ATTENDANCE_HEADERS) + 1:len(export.ATTENDANCE_HEADERS) + 4] == ['IF(P2="","",P2/C2)', 'IF(P2="","",ROUND(N2*Q2,2))', 'IF(P2="","",P2-R2)']


def test_salary_cells_are_blank_and_yellow_and_the_rest_are_real_formulas(world):
    summary = workbook(world)["Summary"]
    salary, per_day, deduction, payable = (column(summary, h) for h in ("Monthly salary", "Per-day amount", "Deduction", "Payable salary"))
    days_in_month, to_deduct = column(summary, "Days in month"), column(summary, "Days to deduct")
    for row in range(2, 6):
        assert summary[f"{salary}{row}"].value is None
        assert summary[f"{salary}{row}"].fill.fgColor.rgb == "FFFFF2CC"
        assert summary[f"{per_day}{row}"].value == f'=IF({salary}{row}="","",{salary}{row}/{days_in_month}{row})'
        assert summary[f"{deduction}{row}"].value == f'=IF({salary}{row}="","",ROUND({to_deduct}{row}*{per_day}{row},2))'
        assert summary[f"{payable}{row}"].value == f'=IF({salary}{row}="","",{salary}{row}-{deduction}{row})'
    assert salary < per_day < deduction < payable


def test_the_formulas_work_out_a_payable_salary():
    """Evaluate the three formulas the way Excel would, for a salary of 30000 over 30 days with 3.19 days to deduct."""
    salary, days, deduct = 30000, 30, 3.19
    per_day = salary / days
    deduction = round(deduct * per_day, 2)
    assert (per_day, deduction, salary - deduction) == (1000.0, 3190.0, 26810.0)


def test_workbook_asks_excel_to_calculate_and_a_plain_text_stays_text(world):
    from zipfile import ZipFile
    payload = export.xlsx_bytes(build(world))
    with ZipFile(BytesIO(payload)) as archive:
        assert 'fullCalcOnLoad="1"' in archive.read("xl/workbook.xml").decode()
    from app.services import lead_xlsx
    assert lead_xlsx.cell_xml("A1", "=1+1") != lead_xlsx.cell_xml("A1", lead_xlsx.Formula("1+1"))
    assert "<f>" not in lead_xlsx.cell_xml("A1", "=1+1") and "<f>1+1</f>" in lead_xlsx.cell_xml("A1", lead_xlsx.Formula("1+1"))


def test_footnote_states_the_pay_rule(world):
    summary = workbook(world)["Summary"]
    text_ = "\n".join(str(row[0].value) for row in summary.iter_rows(min_row=7) if row[0].value)
    assert "Days to deduct = absent days + unpaid leave days + short time in working days" in text_
    assert "Payable days = days in the month - days to deduct" in text_
    assert "480 minutes" in text_ and "Per-day amount = salary / days in the month" in text_
    assert "figures are provisional" not in text_      # November is finished


def test_detail_sheet_lists_the_days_and_the_work(world):
    sheet = workbook(world)["Gayathri"]
    rows = [[cell.value for cell in row] for row in sheet.iter_rows()]
    assert rows[0][0] == "Gayathri - November 2026"
    header = next(index for index, row in enumerate(rows) if row[0] == "Date")
    assert rows[header][:8] == ["Date", "Day", "Status", "In", "Out", "Late (minutes)", "Hours worked", "Custom report"]
    by_day = {row[0].date() if isinstance(row[0], datetime) else row[0]: row for row in rows[header + 1:header + 30]}
    assert by_day[date(2026, 11, 3)][7] == "2 entries" and by_day[date(2026, 11, 4)][7] == "1 entry" and by_day[date(2026, 11, 5)][7] == "Not done"
    assert by_day[date(2026, 11, 6)][7] is None and by_day[date(2026, 11, 8)][7] == "1 entry"     # absent: nothing asked; Sunday's entry still shown
    assert "Custom report: done on 3 days, missed 19, 3 entries completed, 2 pending." in rows[1][0]
    assert "A1:H1" in sheet.merged_cells and "A2:H2" in sheet.merged_cells
    fifth = by_day[date(2026, 11, 5)]
    assert fifth[3] == "11:30" and fifth[4] == "19:00" and fifth[5] == 90 and fifth[2] == "Late"
    assert by_day[date(2026, 11, 6)][2] == "Absent" and by_day[date(2026, 11, 12)][2] == "Missed check-out" and by_day[date(2026, 11, 9)][2] == "Paid leave"
    work_header = next(index for index, row in enumerate(rows) if row[0] == "When")
    work = rows[work_header + 1:]
    assert len(work) == 7 and {row[1] for row in work} == {"Stage completed", "Candidate added"}
    assert any(row[4] == "Passed" or "Prescreening: Passed" in str(row[4]) for row in work)


def test_a_detail_sheet_for_nobody_says_so(world):
    sheet = workbook(world)["Sangeetha"]
    texts = [str(row[0].value) for row in sheet.iter_rows() if row[0].value]
    assert "No attendance record for this month." in texts and "No completed work recorded for this month." in texts


# ------------------------------------------------------------------ the routes

@pytest.fixture
def client(world, clock):
    from app.api.routers.monthly_statement import router
    from app.api.routers import reports
    app = FastAPI()
    app.include_router(router)
    app.include_router(reports.router)          # in main.py's order: the generic /{report}/export comes after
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
def test_only_admin_and_md_may_read_the_statement(client, who, status):
    client.role[0] = who
    assert client.get("/api/reports/monthly-statement?year=2026&month=11").status_code == status
    assert client.get("/api/reports/monthly-statement/export?year=2026&month=11").status_code == status


def test_the_screen_answer_carries_no_detail_rows_and_is_not_cached(client):
    response = client.get("/api/reports/monthly-statement?year=2026&month=11")
    assert response.status_code == 200 and response.headers["cache-control"] == "private, no-store"
    body = response.json()
    assert body["label"] == "November 2026" and len(body["people"]) == 4 and len(body["definitions"]) >= 8
    assert all("days" not in person and "items" not in person for person in body["people"])
    assert body["people"][0]["pay"]["daysToDeduct"] == 3.19


def test_export_route_returns_the_workbook_and_is_not_taken_by_the_generic_report_route(client):
    response = client.get("/api/reports/monthly-statement/export?year=2026&month=11")
    assert response.status_code == 200 and response.headers["content-type"].startswith(XLSX)
    assert response.headers["content-disposition"] == 'attachment; filename="monthly-statement-2026-11.xlsx"'
    assert load_workbook(BytesIO(response.content)).sheetnames[0] == "Summary"


@pytest.mark.parametrize("query", ["year=2026&month=13", "year=1999&month=1", "year=2026", "month=11"])
def test_a_bad_month_is_refused(client, query):
    assert client.get(f"/api/reports/monthly-statement?{query}").status_code == 422


def test_selected_period_spans_months_in_report_and_export(client):
    path = "/api/reports/monthly-statement"
    query = "?year=2026&month=11&from_date=2026-11-30&to_date=2026-12-01"
    response = client.get(path + query)
    assert response.status_code == 200
    result = response.json()
    assert (result["from"], result["to"], result["calendarDays"]) == ("2026-11-30", "2026-12-01", 2)
    assert all(row["pay"]["calendarDays"] == 2 for row in result["people"])
    exported = client.get(path + "/export" + query)
    assert exported.status_code == 200
    assert "2026-11-30-to-2026-12-01" in exported.headers["content-disposition"]
    book = load_workbook(BytesIO(exported.content))
    header, asha, *_ = book["Summary"].values
    cells = dict(zip(header, asha))
    assert cells["Employee"] == "Gayathri" and cells["Days in period"] == 2
    assert cells["Salary for period"] is None
    work = people(result)["asha"]["work"]
    assert cells["Candidates added"] == work["candidatesAdded"] == 2
    assert cells["To-dos total"] == work["todosDue"] == 3
    assert client.get(path + query.replace("2026-11-30", "2026-12-02")).status_code == 422


def test_attendance_only_statement_and_workbook_keep_pay_without_work_metrics(client):
    base = "/api/reports/monthly-statement"
    params = {"year": 2026, "month": 11, "attendance_only": True}
    response = client.get(base, params=params)
    assert response.status_code == 200
    assert all("work" not in person for person in response.json()["people"])
    assert response.json()["people"][0]["pay"]["daysToDeduct"] == 3.19

    exported = client.get(base + "/export", params=params)
    assert exported.status_code == 200
    book = load_workbook(BytesIO(exported.content))
    summary = book["Summary"]
    headers = [cell.value for cell in summary[1]]
    assert "Payable salary" in headers and "Stages completed" not in headers
    assert summary[column(summary, "Payable salary") + "2"].data_type == "f"
    assert "When" not in {row[0].value for row in book["Gayathri"].iter_rows()}
