"""Reports > Monthly statement: one line per employee for a calendar month, the sheet the MD bases each person's salary on.

Nothing is typed in and nothing is stored: every figure is read from rows the CRM already holds, with the definitions the other reports use.

ATTENDANCE comes straight from the attendance policy's month report (`attendance_hr.month_report`, the record Reports > Attendance reads), so
"absent", "late", "unpaid minutes" and the overtime offset mean exactly what they mean there. Late days and missed check-outs are read with
`attendance_month_export.summarize`, the same reading of a day as the Attendance Excel. Administrators are never listed (the month report
lists the configured attendance report roster); an inactive employee is listed up to their deactivation day.

WORK DONE is counted over the agency-time month (00:00 on the 1st to 00:00 on the 1st of the next month, in the agency zone):
* Stage figures and "stages completed by stage" reuse `daily_work_report` (`read_stages`, `read_stage_flow`, `read_leads`): the same rows
  (completed, never reopened, credited to whoever completed the stage) and the same outcomes (forwarded = "Forwarded", interview = result
  recorded, offer = Agreed or Declined, visa = Arrived, travelled = Booked ...).
* Candidates added: candidates the person entered (`created_by`) in the month. Candidates assigned: candidates created in the month whose
  recruiter at intake (`intake_owner_id`) is the person.
* To-dos belong to the month of the original worksheet date or the legacy personal due date. Counts use current status.
* Custom report: the entries a person wrote in their Custom Reports pages (all of them, the current sheet and earlier pages), by the entry's
  "Date & time" (its owner's time, else when it was made) in the agency zone. Read in every statement, attendance-only included, because
  the MD pays for that work too: the days present with at least one entry, the present days before today with none ("days missed"),
  and the entries completed and still pending (current status).
* Daily report: days with a day-close submission (the "Daily report submitted" audit entry, one per person and day) against the days expected,
  which is the days the person was present. The MD does not close a day, so nothing is expected of the MD.

PAY BASIS (no salary exists in the CRM; this only counts days):
    days to deduct = absent days + unpaid leave days + short time in working days
    payable days   = days in the month - days to deduct          (never below 0)
Short time is the part-day unpaid minutes (late arrival, early exit, a permission beyond the monthly allowance), after the approved overtime
offset, divided by the policy's working minutes per day. A whole absent or unpaid-leave day is counted ONCE, as a day: the policy's own
`unpaidMinutes` already carries 480 minutes for each of them, so it is not added again. Weekly offs, holidays and paid leave are paid.
Days still inside the fix-up window of a missed punch are not charged yet; days after today and days before the person's attendance was
first recorded are not deducted, which is why a month in progress shows provisional payable days.
"""
from __future__ import annotations

from fastapi import HTTPException

import calendar
from collections import defaultdict
from datetime import date, datetime, timedelta, timezone
from zoneinfo import ZoneInfo

from sqlalchemy import func, select

from app.db import models as m
from app.domain.stages import STAGES
from app.services import attendance_hr as hr
from app.services.staff_activity import ATTENDANCE_REPORT_RECRUITERS
from app.services import attendance_month_export as attendance_export
from app.services import daily_work_report as dwr
from app.services.daily_work import day_bounds
from app.services.order_label import order_label_sql
from app.services.parallel_reads import parallel_reads

ROLE_WORDS = {"manager": "MD", "staff": "Recruiter"}
MAX_ITEMS = 6000          # work items listed on the detail sheets (the counts are always exact)
STAGE_TITLES = {stage.no: stage.title for stage in STAGES}

DEFINITIONS = (
    "Present and absent days use the attendance policy. A missed check-out can also count as an absence after the correction window closes.",
    "Working days: days in the {period} that are not a weekly off or holiday, from the first day attendance was recorded up to today.",
    "Days to deduct = absent days + unpaid leave days + short time in working days. Payable days = days in the {period} - days to deduct.",
    "Short time: unpaid part-day minutes (late arrival, early exit, permission beyond the monthly allowance) after approved overtime is set against "
    "them, divided by the working minutes of a day ({work} minutes). A whole absent or unpaid-leave day counts once, as one day, never again as minutes.",
    "Custom report: entries written in the person's Custom Reports pages, by each entry's date and time. Days done: days present with at least one "
    "entry. Days missed: days present before today with none. Completed and pending reflect each entry's current status.",
    "Weekly offs, holidays and paid leave are paid. A missed check-out is a day worked until its fix-up window closes; after that the policy charges it as absent.",
    "A day still waiting for a missed punch to be fixed is not charged yet. Days after today are not counted, so a month in progress is provisional.",
)
WORK_DEFINITIONS = (
    "Work done is counted in the agency time zone for the {period}, from the Daily CRM Work Report's own definitions: forwarded to client, "
    "interviews conducted (result recorded), offers received (agreed or declined), visas received, workers travelled, leads contacted.",
    "Candidates added: entered by the person. Assigned: created in the {period} with the person as the intake recruiter. Stages completed: every stage "
    "the person completed (never reopened), by stage, including prescreening calls that ended in a no.",
    "Each organizer line counts once in its original work month, even if carried over. Legacy personal to-dos count by due date. "
    "Completed and pending reflect current status. Only counts are shown. Day reports: day closes "
    "submitted against the days present (the MD does not close a day).",
)


def utcnow() -> datetime:
    return datetime.now(timezone.utc)


def month_label(year: int, month: int) -> str:
    return f"{calendar.month_name[month]} {year}"


def definitions(work_minutes: int, *, custom: bool = False, include_work: bool = True) -> list[str]:
    period = "selected period" if custom else "month"
    lines = DEFINITIONS + WORK_DEFINITIONS if include_work else DEFINITIONS
    return [line.format(work=work_minutes, period=period) for line in lines]


def _period(first: date, last: date, zone: str) -> dwr.Period:
    """The month as the Daily work report's Period, with nothing before it to compare with (one read per family, no previous month)."""
    start, end = day_bounds(first, zone)[0], day_bounds(last, zone)[1]
    return dwr.Period(first, last, first - timedelta(days=1), first - timedelta(days=1), start, end, start, prev_until=start)


# ------------------------------------------------------------------ pay basis

def pay_basis(summary: dict, days: list[dict], calendar_days: int, work_minutes: int) -> dict:
    """Days to deduct and payable days from the policy's month summary (see the module docstring for the rule)."""
    part_day = max(0, sum(max(0, int(day.get("lateUnpaidMinutes") or 0)) for day in days) - int(summary.get("otOffsetMinutes") or 0))
    short_days = part_day / work_minutes if work_minutes else 0.0
    absent = int(summary.get("absentDays") or 0)
    unpaid_leave = int(summary.get("unpaidLeaveDays") or 0)
    deduct = round(absent + unpaid_leave + short_days, 2)
    return {"absentDays": absent, "unpaidLeaveDays": unpaid_leave, "shortMinutes": part_day, "shortDays": round(short_days, 2),
            "daysToDeduct": deduct, "payableDays": round(max(0.0, calendar_days - deduct), 2), "calendarDays": calendar_days}


# ------------------------------------------------------------------ reads (each one statement, run side by side)

def _read_added(session, p: dwr.Period):
    C = m.Candidate
    return session.execute(select(C.created_by, func.count()).where(C.created_by.is_not(None), C.created_at >= p.start, C.created_at < p.end)
                           .group_by(C.created_by)).all()


def _read_assigned(session, p: dwr.Period):
    C = m.Candidate
    return session.execute(select(C.intake_owner_id, func.count()).where(C.intake_owner_id.is_not(None), C.created_at >= p.start, C.created_at < p.end)
                           .group_by(C.intake_owner_id)).all()


def _read_todos(session, p: dwr.Period):
    sheet, legacy = m.TodoSheetRow, m.TodoItem
    items = (
        select(sheet.owner_id, (sheet.status == "completed").label("done"))
        .where(sheet.work_date.between(p.first, p.last))
        .union_all(select(legacy.owner_id, legacy.done).where(legacy.due_at >= p.start, legacy.due_at < p.end))
        .subquery()
    )
    return session.execute(select(items.c.owner_id, func.count(), func.count().filter(items.c.done))
                           .group_by(items.c.owner_id)).all()


def _read_submissions(session, p: dwr.Period):
    """(person, days closed): distinct agency days of the month with a day-close entry (written that day or the next, so the window is wider)."""
    AE = m.AuditEntry
    day = AE.meta["date"].as_string()
    return session.execute(select(AE.entity_id, func.count(func.distinct(day))).where(
        AE.action == dwr.SUBMIT_ACTION, AE.entity_type == "user", AE.at >= p.start, AE.at < p.end + timedelta(days=3),
        day.between(p.first.isoformat(), p.last.isoformat())).group_by(AE.entity_id)).all()


def _read_stage_items(session, p: dwr.Period):
    """The stage completions behind the counts (same rows as `read_stage_flow`), oldest first, with the candidate and order."""
    AS, A, C, O = m.ApplicationStage, m.Application, m.Candidate, m.Order
    who = func.coalesce(AS.completed_by, AS.owner_id)
    return session.execute(
        select(who, AS.completed_at, AS.stage, AS.outcome, C.name, order_label_sql(m.Designation.title, m.Company.name))
        .join(A, A.id == AS.application_id).join(C, C.id == A.candidate_id).join(O, O.id == A.order_id)
        .join(m.Designation, m.Designation.id == O.designation_id).join(m.Company, m.Company.id == O.company_id)
        .where(AS.completed_at >= p.start, AS.completed_at < p.end, dwr._clean(AS), who.is_not(None), AS.outcome != "Unfit: reapplying")
        .order_by(AS.completed_at, AS.id).limit(MAX_ITEMS)).all()


def _read_call_items(session, p: dwr.Period):
    """The initial calls that ended in a no (counted as Prescreening completed and stopped), once per candidate and answer."""
    AE, C = m.AuditEntry, m.Candidate
    label = dwr._call_stop_label()
    return session.execute(
        select(AE.actor_id, func.min(AE.at), label, C.name).select_from(AE).outerjoin(C, C.id == AE.entity_id)
        .where(*dwr._call_stop_conditions(p, p.start, None)).group_by(AE.actor_id, AE.entity_id, label, C.name)
        .order_by(func.min(AE.at)).limit(MAX_ITEMS)).all()


def _read_added_items(session, p: dwr.Period):
    C = m.Candidate
    return session.execute(select(C.created_by, C.created_at, C.name).where(
        C.created_by.is_not(None), C.created_at >= p.start, C.created_at < p.end).order_by(C.created_at, C.id).limit(MAX_ITEMS)).all()


def _read_custom_entries(session, p: dwr.Period, zone: str):
    """(person, agency day, entries, completed): Custom report entries per owner and day of their "Date & time"."""
    R, Row = m.CustomReport, m.CustomReportRow
    at = func.coalesce(Row.entry_at, Row.created_at)
    day = func.date(func.timezone(zone, at))
    return session.execute(select(R.owner_id, day, func.count(), func.count().filter(Row.status == "completed"))
                           .join(R, R.id == Row.report_id).where(at >= p.start, at < p.end).group_by(R.owner_id, day)).all()


def custom_report_work(days: list[dict], entries: dict[str, tuple[int, int]], today: str, zone: ZoneInfo) -> dict:
    """A person's Custom report figures for the statement. `entries` maps an agency day ("2026-12-03") to (entries, completed)."""
    present = {str(day["date"])[:10] for day in days if attendance_export.day_mark(day, today, zone) in ("P", "LT", "M")}
    written = {when for when, (count, _done) in entries.items() if count}
    total = sum(count for count, _done in entries.values())
    done = sum(done for _count, done in entries.values())
    return {"daysWithEntries": len(present & written), "daysMissed": len({when for when in present - written if when < today}),
            "entries": total, "completed": done, "pending": total - done}


# ------------------------------------------------------------------ the statement

def _notes(person: dict, tracked_from: str | None, first: date, complete: bool, open_days: int) -> list[str]:
    notes = []
    if not tracked_from:
        notes.append("No attendance record: nothing is deducted.")
    elif tracked_from > first.isoformat():
        notes.append(f"Attendance recorded from {date.fromisoformat(tracked_from):%d %b}: earlier days are not deducted.")
    if open_days:
        notes.append(f"{open_days} {'day is' if open_days == 1 else 'days are'} waiting for a missed punch to be fixed: not charged yet.")
    if not person["active"]:
        notes.append("Inactive account.")
    if not complete:
        notes.append("Month not finished: provisional.")
    return notes


def resolve_period(year: int, month: int, from_date: date | None, to_date: date | None) -> tuple[date, date, bool]:
    """(first day, last day, custom?) of the period: the calendar month, or a chosen from/to range (validated)."""
    first, last = hr.period(year, month)
    custom = from_date is not None or to_date is not None
    if custom:
        if not from_date or not to_date or from_date > to_date or from_date.year < 2000 or to_date.year > 2100:
            raise HTTPException(422, "Choose a valid start and end date")
        first, last = from_date, to_date
    return first, last, custom


def roster(db, actor, year: int, month: int, first: date, last: date, custom: bool, now: datetime) -> list[dict]:
    """The people the statement lists, with the policy's day records and summary, in the attendance report roster order."""
    if custom:
        people_by_id = {}
        cursor = first.replace(day=1)
        while cursor <= last:
            month_end = hr.period(cursor.year, cursor.month)[1]
            report = hr.month_report(db, actor, cursor.year, cursor.month, at=now, from_date=first, to_date=min(last, month_end), report_roster=True)
            for person in report["staff"]:
                if str(person["role"]) not in ROLE_WORDS:
                    continue
                merged = people_by_id.setdefault(person["userId"], {**person, "days": [], "summary": defaultdict(int)})
                merged["days"].extend(person["days"])
                for key in ("scheduledDays", "presentDays", "absentDays", "paidLeaveDays", "unpaidLeaveDays", "weeklyOffDays", "holidayDays", "workedMinutes", "unpaidMinutes", "otOffsetMinutes"):
                    merged["summary"][key] += person["summary"].get(key, 0)
            cursor = month_end + timedelta(days=1)
        people = list(people_by_id.values())
    else:
        report = hr.month_report(db, actor, year, month, at=now, report_roster=True)
        people = [row for row in report["staff"] if str(row.get("role")) in ROLE_WORDS]
    roster_order = {name: index for index, name in enumerate(ATTENDANCE_REPORT_RECRUITERS)}
    return sorted(people, key=lambda row: (roster_order[str(row["name"]).strip().lower()], row["userId"]))


def build(db, actor, year: int, month: int, *, now: datetime | None = None, from_date: date | None = None, to_date: date | None = None, include_work: bool = True) -> dict:
    """The whole statement for one month. `actor` must be an Admin or MD (the route checks); `now` is for tests."""
    first, last, custom = resolve_period(year, month, from_date, to_date)
    now = (now or utcnow()).astimezone(timezone.utc)
    policy = hr.policy()
    zone = policy.timezone_name
    today = now.astimezone(ZoneInfo(zone)).date()
    work_minutes = int(hr.policy_json()["workMinutes"])
    calendar_days = (last - first).days + 1
    complete = last < today
    p = _period(first, last, zone)
    people = roster(db, actor, year, month, first, last, custom, now)

    work_reads = parallel_reads(
        db, lambda s: _read_added(s, p), lambda s: _read_assigned(s, p), lambda s: _read_todos(s, p), lambda s: _read_submissions(s, p),
        lambda s: dwr.read_stages(s, p, zone, None, None), lambda s: dwr.read_stage_flow(s, p, None, None),
        lambda s: dwr.read_leads(s, p, zone, None, now), lambda s: _read_stage_items(s, p), lambda s: _read_call_items(s, p),
        lambda s: _read_added_items(s, p)) if include_work else [()] * 10
    added, assigned, todos, submitted, stages, flow, leads, stage_items, call_items, added_items = work_reads
    custom_entries: dict[str, dict[str, tuple[int, int]]] = defaultdict(dict)
    for uid, when, count, done in _read_custom_entries(db, p, zone):
        custom_entries[uid][str(when)[:10]] = (int(count), int(done))

    added, assigned = dict(added), dict(assigned)
    todo = {uid: (due, done) for uid, due, done in todos}
    closed = dict(submitted)
    metrics: dict[str, dict[str, int]] = defaultdict(lambda: defaultdict(int))
    for kind, uid, metric, in_period, _bucket, _company, _name, n, _online in stages:
        if kind == "main" and in_period:
            metrics[uid][metric] += n
    by_stage: dict[str, dict[int, int]] = defaultdict(lambda: defaultdict(int))
    for stage, uid, _stopped, in_period, n in flow:
        if in_period:
            by_stage[uid][int(stage)] += n
    contacted: dict[str, int] = defaultdict(int)
    for part, uid, _day, _key, flag, n in leads:
        if part == "total" and flag:
            contacted[uid] += n

    zone_info = ZoneInfo(zone)
    items: dict[str, list[dict]] = defaultdict(list)
    for uid, at, stage, outcome, name, order in stage_items:
        items[uid].append({"at": at, "kind": "Stage completed", "item": name,
                           "detail": f"{STAGE_TITLES.get(int(stage), f'Stage {stage}')}: {outcome or 'Completed'}", "order": order})
    for uid, at, label, name in call_items:
        items[uid].append({"at": at, "kind": "Stage completed", "item": name or "", "detail": f"Prescreening: {label}", "order": ""})
    for uid, at, name in added_items:
        items[uid].append({"at": at, "kind": "Candidate added", "item": name, "detail": "", "order": ""})

    rows = []
    today_text = today.isoformat()
    for person in people:
        uid = person["userId"]
        days = sorted(person["days"], key=lambda day: str(day["date"]))
        summary = person["summary"]
        facts = attendance_export.summarize(days, today_text, zone_info)
        pay = pay_basis(summary, days, calendar_days, work_minutes)
        open_days = sum(1 for day in days if day.get("provisional") and day.get("status") == "MP")
        staff = str(person["role"]) == "staff"
        mine = metrics.get(uid, {})
        stage_counts = {no: by_stage.get(uid, {}).get(no, 0) for no in sorted(STAGE_TITLES)}
        tracked = person.get("trackingStart")
        tracked_text = tracked.isoformat() if hasattr(tracked, "isoformat") else (str(tracked)[:10] if tracked else None)
        due, done = todo.get(uid, (0, 0))
        rows.append({
            "userId": uid, "name": person["name"], "role": ROLE_WORDS[str(person["role"])], "active": bool(person["active"]),
            "trackedFrom": tracked_text,
            "attendance": {
                "workingDays": int(summary.get("scheduledDays") or 0), "presentDays": int(summary.get("presentDays") or 0), "lateDays": facts["late"],
                "absentDays": pay["absentDays"], "paidLeaveDays": int(summary.get("paidLeaveDays") or 0), "unpaidLeaveDays": pay["unpaidLeaveDays"],
                "offDays": int(summary.get("weeklyOffDays") or 0) + int(summary.get("holidayDays") or 0), "missedCheckOuts": facts["missed"],
                "workedMinutes": int(summary.get("workedMinutes") or 0), "unpaidMinutes": int(summary.get("unpaidMinutes") or 0), "openDays": open_days,
            },
            "pay": {key: pay[key] for key in ("calendarDays", "shortMinutes", "shortDays", "daysToDeduct", "payableDays")},
            "customReport": custom_report_work(days, custom_entries.get(uid, {}), today_text, zone_info),
            **({"work": {
                "candidatesAdded": int(added.get(uid, 0)), "candidatesAssigned": int(assigned.get(uid, 0)), "leadsContacted": int(contacted.get(uid, 0)),
                "prescreened": int(mine.get("prescreened", 0)), "forwarded": int(mine.get("forwarded", 0)), "shortlisted": int(mine.get("shortlisted", 0)),
                "interviews": int(mine.get("interviews", 0)), "offers": int(mine.get("offers", 0)), "visas": int(mine.get("visas", 0)),
                "travelled": int(mine.get("travelled", 0)), "stagesCompleted": sum(stage_counts.values()), "stages": stage_counts,
                "todosDue": int(due), "todosDone": int(done), "todosPending": int(due) - int(done),
                "dayReportsSubmitted": int(closed.get(uid, 0)), "dayReportsExpected": int(summary.get("presentDays") or 0) if staff else None,
            }} if include_work else {}),
            "notes": _notes(person, tracked_text, first, complete, open_days),
            # Detail sheet inputs: the day-by-day record and the work items (never part of the on-screen table).
            "days": [{"date": str(day["date"])[:10], "status": attendance_export.status_word(attendance_export.day_mark(day, today_text, zone_info), day),
                      "mark": attendance_export.day_mark(day, today_text, zone_info), "checkIn": attendance_export._clock(day.get("checkIn"), zone_info),
                      "checkOut": attendance_export._clock(day.get("checkOut"), zone_info), "lateMinutes": attendance_export.late_minutes(day, zone_info),
                      "workedMinutes": int(day.get("workedMinutes") or 0),
                      "customEntries": custom_entries.get(uid, {}).get(str(day["date"])[:10], (0, 0))[0]} for day in days],
            **({"items": sorted(items.get(uid, []), key=lambda item: item["at"])} if include_work else {}),
        })
    return {"year": year, "month": month, "customPeriod": custom, "label": f"{first} to {last}" if custom else month_label(year, month), "timezone": zone, "from": first.isoformat(), "to": last.isoformat(),
            "calendarDays": calendar_days, "workMinutesPerDay": work_minutes, "monthComplete": complete, "asOf": today_text,
            "generatedAt": now.isoformat(), "people": rows, "definitions": definitions(work_minutes, custom=custom, include_work=include_work),
            "attendanceOnly": not include_work,
            "stages": [{"no": no, "title": title} for no, title in sorted(STAGE_TITLES.items())]}


def screen_view(statement: dict) -> dict:
    """The statement without the detail sheet inputs (day-by-day rows and work items): what the screen needs."""
    return {**{key: value for key, value in statement.items() if key != "people"},
            "people": [{key: value for key, value in person.items() if key not in ("days", "items")} for person in statement["people"]]}
