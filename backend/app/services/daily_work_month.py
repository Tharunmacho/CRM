"""Reports > Monthly statement > Daily work: what each person worked on, DAY BY DAY, over a month (or a chosen period).

The MD pays by looking at each day: a day on Tasks (calls, stages, remarks, candidates entered), a day on the Custom report (no task that
day, so the person wrote their own entries), both, or nothing. This is kept apart from the attendance and pay table on purpose; attendance
is only read to know which days were a weekly off, a holiday or leave (those are never "no work").

The people and the period are the Monthly statement's own (`monthly_statement.resolve_period` / `roster`: the attendance report roster, in
its order). Days are agency days (00:00 to 00:00 in the agency zone).

Tasks work of a person on a day, oldest first, with the Tasks screen's definitions (its recruiter cards: called, stage moved, remarks):
* "Call": an initial call recorded by the person that reached the candidate with an answer (interested, not interested, rejected), once per
  candidate, answer and day. A "yes" written by finishing prescreening is not repeated: that is the stage completion.
* "Stage completed": a stage the person completed (credited like the Daily report and the statement: completed by, else owner; never a reopened
  one, never "Unfit: reapplying").
* "Remark": a remark or note the person wrote on a candidate (deleted ones never count).
* "Candidate added": a candidate the person entered.
Custom report entries: every entry in the person's Custom Reports pages (the current sheet and earlier pages) by its "Date & time" (else when it
was made), the filled cells shown as "Column: value" in the page's column order.

Each day also carries `counts` (calls, stages, remarks, added, custom, customCompleted, customPending), counted over EVERY item of the day before
the lists are capped at CAP, and each person carries the same `counts` summed over the period: the screen's and the Excel file's figures.
"""
from __future__ import annotations

from collections import defaultdict
from datetime import date, datetime, timedelta, timezone
from zoneinfo import ZoneInfo

from sqlalchemy import func, or_, select

from app.db import models as m
from app.services import attendance_hr as hr
from app.services import attendance_month_export as attendance_export
from app.services import daily_work_report as dwr
from app.services import lead_xlsx
from app.services import monthly_statement as ms
from app.services.order_label import order_label_sql
from app.services.parallel_reads import parallel_reads

COUNT_KEYS = ("calls", "stages", "remarks", "added", "custom", "customCompleted", "customPending")
KIND_KEYS = {"Call": "calls", "Stage completed": "stages", "Remark": "remarks", "Candidate added": "added"}
CAP = 50                 # items listed per list and day (the rest are counted in tasksMore / customMore)
REMARK_CHARS = 160
CUSTOM_CHARS = 200
OFF_MARKS = ("WO", "H", "L")
CALL_ACTIONS = ("Recorded initial call", "Recorded initial call after matching")
CALL_ANSWERS = {"yes": "Interested", "no": "Not interested", "rejected": "Rejected"}
DASH = " – "


def day_counts(done: list, wrote: list) -> dict:
    """The figures of one day from ALL its items (before the cap): tasks by kind, Custom report entries in all and by status."""
    counts = dict.fromkeys(COUNT_KEYS, 0)
    for item in done:
        counts[KIND_KEYS[item[1]]] += 1
    counts["custom"] = len(wrote)
    counts["customCompleted"] = sum(1 for item in wrote if item[2] == "completed")
    counts["customPending"] = counts["custom"] - counts["customCompleted"]
    return counts


def _short(text: str | None, limit: int) -> str:
    text = " ".join(str(text or "").split())
    return text if len(text) <= limit else text[:limit - 1].rstrip() + "…"


# ------------------------------------------------------------------ reads (one statement each, run side by side)

def _read_calls(session, p: dwr.Period, ids):
    AE, C = m.AuditEntry, m.Candidate
    answer = AE.meta["interested"].as_string()
    return session.execute(
        select(AE.actor_id, AE.at, AE.entity_id, answer, func.coalesce(C.name, AE.target)).select_from(AE).outerjoin(C, C.id == AE.entity_id)
        .where(AE.action.in_(CALL_ACTIONS), AE.entity_type == "candidate", AE.actor_id.in_(ids), AE.at >= p.start, AE.at < p.end,
               AE.meta["called"].as_string() == "true", answer.in_(sorted(CALL_ANSWERS)),
               or_(AE.meta["source"].as_string().is_(None), AE.meta["source"].as_string() != "prescreening"))
        .order_by(AE.at, AE.id)).all()


def _read_stages(session, p: dwr.Period, ids):
    AS, A, C, O = m.ApplicationStage, m.Application, m.Candidate, m.Order
    who = func.coalesce(AS.completed_by, AS.owner_id)
    return session.execute(
        select(who, AS.completed_at, AS.stage, AS.outcome, C.name, order_label_sql(m.Designation.title, m.Company.name))
        .join(A, A.id == AS.application_id).join(C, C.id == A.candidate_id).join(O, O.id == A.order_id)
        .join(m.Designation, m.Designation.id == O.designation_id).join(m.Company, m.Company.id == O.company_id)
        .where(AS.completed_at >= p.start, AS.completed_at < p.end, dwr._clean(AS), who.in_(ids), AS.outcome != "Unfit: reapplying")
        .order_by(AS.completed_at, AS.id)).all()


def _read_remarks(session, p: dwr.Period, ids):
    R, T, C = m.Remark, m.Task, m.Candidate
    return session.execute(
        select(R.author_id, R.created_at, R.body, C.name).join(T, T.id == R.task_id).outerjoin(C, C.id == T.candidate_id)
        .where(R.deleted_at.is_(None), R.author_id.in_(ids), R.created_at >= p.start, R.created_at < p.end)
        .order_by(R.created_at, R.id)).all()


def _read_added(session, p: dwr.Period, ids):
    C = m.Candidate
    return session.execute(select(C.created_by, C.created_at, C.name).where(
        C.created_by.in_(ids), C.created_at >= p.start, C.created_at < p.end).order_by(C.created_at, C.id)).all()


def _read_custom(session, p: dwr.Period, ids):
    R, Row = m.CustomReport, m.CustomReportRow
    at = func.coalesce(Row.entry_at, Row.created_at)
    return session.execute(select(R.owner_id, Row.report_id, at, Row.cells, Row.status).join(R, R.id == Row.report_id)
                           .where(R.owner_id.in_(ids), at >= p.start, at < p.end).order_by(at, Row.position, Row.id)).all()


def _read_pages(session, ids):
    R = m.CustomReport
    return session.execute(select(R.id, R.columns).where(R.owner_id.in_(ids))).all()


# ------------------------------------------------------------------ texts

def _stage_text(stage, outcome, name, order) -> str:
    title = ms.STAGE_TITLES.get(int(stage), f"Stage {stage}")
    return f"{name or 'Candidate'}{DASH}{title}: {outcome or 'Completed'}" + (f" ({order})" if order else "")


def custom_text(cells: dict | None, columns: list[dict] | None) -> str:
    """The filled cells of an entry as "Column: value · Column: value", in the page's column order (deleted columns left out)."""
    parts = []
    for column in columns or []:
        if column.get("deleted"):
            continue
        value = " ".join(str((cells or {}).get(column.get("id"), "") or "").split())
        if value:
            parts.append(f"{column.get('name') or 'Column'}: {value}")
    return _short(" · ".join(parts), CUSTOM_CHARS)


# ------------------------------------------------------------------ the report

def build(db, actor, year: int, month: int, *, now: datetime | None = None, from_date: date | None = None, to_date: date | None = None,
          keep=None) -> dict:
    """The report; `keep(person)` (a roster entry: userId, name, role...) narrows the people before anything is read (the Task report)."""
    first, last, custom = ms.resolve_period(year, month, from_date, to_date)
    now = (now or ms.utcnow()).astimezone(timezone.utc)
    zone = hr.policy().timezone_name
    zone_info = ZoneInfo(zone)
    today = now.astimezone(zone_info).date()
    today_text = today.isoformat()
    p = ms._period(first, last, zone)
    people = ms.roster(db, actor, year, month, first, last, custom, now)
    if keep is not None:
        people = [person for person in people if keep(person)]
    ids = [person["userId"] for person in people]
    all_days = [(first + timedelta(days=n)).isoformat() for n in range((last - first).days + 1)]

    def day_of(at: datetime) -> str:
        return at.astimezone(zone_info).date().isoformat()

    def iso(at: datetime) -> str:
        return at.astimezone(zone_info).isoformat()

    tasks: dict[str, dict[str, list]] = defaultdict(lambda: defaultdict(list))
    entries: dict[str, dict[str, list]] = defaultdict(lambda: defaultdict(list))
    if ids:
        calls, stages, remarks, added, rows, pages = parallel_reads(
            db, lambda s: _read_calls(s, p, ids), lambda s: _read_stages(s, p, ids), lambda s: _read_remarks(s, p, ids),
            lambda s: _read_added(s, p, ids), lambda s: _read_custom(s, p, ids), lambda s: _read_pages(s, ids))
        seen = set()
        for uid, at, candidate_id, answer, name in calls:
            key = (uid, candidate_id, answer, day_of(at))
            if key in seen:
                continue
            seen.add(key)
            tasks[uid][key[3]].append((at, "Call", f"{name or 'Candidate'}{DASH}Initial call: {CALL_ANSWERS.get(answer, answer)}"))
        for uid, at, stage, outcome, name, order in stages:
            tasks[uid][day_of(at)].append((at, "Stage completed", _stage_text(stage, outcome, name, order)))
        for uid, at, body, name in remarks:
            tasks[uid][day_of(at)].append((at, "Remark", f"{name or 'Candidate'}{DASH}{_short(body, REMARK_CHARS)}"))
        for uid, at, name in added:
            tasks[uid][day_of(at)].append((at, "Candidate added", name or "Candidate"))
        columns = dict(pages)
        for uid, report_id, at, cells, status in rows:
            entries[uid][day_of(at)].append((at, custom_text(cells, columns.get(report_id)), status))

    out = []
    for person in people:
        uid = person["userId"]
        marks = {str(day["date"])[:10]: attendance_export.day_mark(day, today_text, zone_info) for day in person["days"]}
        totals = {"taskDays": 0, "customDays": 0, "bothDays": 0, "noWorkDays": 0}
        summed = dict.fromkeys(COUNT_KEYS, 0)
        days = []
        for when in all_days:
            done = sorted(tasks[uid].get(when, ()), key=lambda item: item[0])
            wrote = entries[uid].get(when, [])
            off = marks.get(when) in OFF_MARKS
            totals["taskDays"] += bool(done)
            totals["customDays"] += bool(wrote)
            totals["bothDays"] += bool(done and wrote)
            # A day before today, recorded by attendance (the person's tracked, active span), not an off day, with nothing done.
            no_work = not done and not wrote and not off and when < today_text and marks.get(when, "N") != "N"
            totals["noWorkDays"] += no_work
            counts = day_counts(done, wrote)
            for key in COUNT_KEYS:
                summed[key] += counts[key]
            days.append({
                "date": when, "off": off, "noWork": no_work, "counts": counts,
                "tasks": [{"at": iso(at), "kind": kind, "text": text} for at, kind, text in done[:CAP]], "tasksMore": max(0, len(done) - CAP),
                "custom": [{"at": iso(at), "text": text, "status": status} for at, text, status in wrote[:CAP]], "customMore": max(0, len(wrote) - CAP),
            })
        out.append({"userId": uid, "name": person["name"], "role": ms.ROLE_WORDS[str(person["role"])], "totals": totals, "counts": summed, "days": days})
    return {"label": f"{first} to {last}" if custom else ms.month_label(year, month), "from": first.isoformat(), "to": last.isoformat(),
            "timezone": zone, "asOf": today_text, "monthComplete": last < today, "days": all_days, "people": out}


# ------------------------------------------------------------------ the Excel file

WORKED_HEADERS = ("S.No", "Employee", "Date", "Day", "Worked on", "Calls", "Stages completed", "Remarks", "Candidates added", "Task total",
                  "Custom entries", "Completed", "Pending", "Details")
TOTAL_HEADERS = ("S.No", "Employee", "Role", "Days on Tasks", "Days on Custom report", "Both", "No work days", "Calls", "Stages completed",
                 "Remarks", "Candidates added", "Custom entries", "Completed", "Pending")
FIGURE_KEYS = ("calls", "stages", "remarks", "added")
CUSTOM_KEYS = ("custom", "customCompleted", "customPending")


def export_name(year: int, month: int, from_date: date | None = None, to_date: date | None = None) -> str:
    return f"daily-work-{from_date}-to-{to_date}.xlsx" if from_date and to_date else f"daily-work-{year}-{month:02d}.xlsx"


def worked_on(day: dict) -> str:
    if day["tasks"] and day["custom"]:
        return "Tasks and Custom report"
    if day["tasks"]:
        return "Tasks"
    if day["custom"]:
        return "Custom report"
    if day["off"]:
        return "Off"
    # Only the days the No work total counts: never a day after today, today itself, or a day before attendance was recorded.
    return "No work" if day.get("noWork", True) else "—"


def _text(value: str) -> str:
    """Multi-line text for a cell: control characters other than line breaks dropped, and never read as a formula."""
    value = "".join(ch for ch in value if ch == "\n" or ord(ch) >= 32)
    return "'" + value if value[:1] in ("=", "+", "-", "@") else value


def _lines(items: list[dict], more: int, *, custom: bool = False) -> list[str]:
    """One line per item, "10:05 Call: Ravi Kumar – Initial call: Interested" or "10:05 Custom report: Column: value (pending)"."""
    lines = [f"{item['at'][11:16]} Custom report: {item['text']} ({item['status']})" if custom else f"{item['at'][11:16]} {item['kind']}: {item['text']}"
             for item in items]
    if more:
        lines.append(f"... and {more} more")
    return lines


def _counts(day: dict) -> dict:
    """A day's figures; an answer without `counts` (built elsewhere) is counted from its lists."""
    if "counts" in day:
        return day["counts"]
    counts = dict.fromkeys(COUNT_KEYS, 0)
    for item in day["tasks"]:
        key = KIND_KEYS.get(item.get("kind"))
        if key:
            counts[key] += 1
    counts["custom"] = len(day["custom"])
    counts["customCompleted"] = sum(1 for item in day["custom"] if item.get("status") == "completed")
    counts["customPending"] = counts["custom"] - counts["customCompleted"]
    return counts


def xlsx_bytes(report: dict) -> bytes:
    return lead_xlsx.build_workbook(work_sheets(report))


def work_sheets(report: dict, name: str = "Daily work") -> list[dict]:
    """The two sheets of the file, with the screen's columns: a row per person and day (`name`: one figure per column, the items themselves
    under Details), and each person's period totals ("Totals", with a Total row)."""
    details = len(WORKED_HEADERS) - 1
    rows: list[list] = [list(WORKED_HEADERS)]
    styles: dict[tuple[int, int], int] = {}
    for person in report["people"]:
        for day in person["days"]:
            when = date.fromisoformat(day["date"])
            counts = _counts(day)
            figures = [counts[key] for key in FIGURE_KEYS]
            lines = _lines(day["tasks"], day["tasksMore"]) + _lines(day["custom"], day["customMore"], custom=True)
            rows.append([len(rows), _text(person["name"]), when, when.strftime("%a"), worked_on(day), *figures, sum(figures),
                         *(counts[key] for key in CUSTOM_KEYS), _text("\n".join(lines))])
            styles[(len(rows) - 1, details)] = lead_xlsx.WRAP
    totals = [list(TOTAL_HEADERS)]
    grand = [0] * (len(TOTAL_HEADERS) - 3)
    for person in report["people"]:
        t = person["totals"]
        counts = person.get("counts") or {key: sum(_counts(day)[key] for day in person["days"]) for key in COUNT_KEYS}
        figures = [t["taskDays"], t["customDays"], t["bothDays"], t["noWorkDays"], *(counts[key] for key in FIGURE_KEYS + CUSTOM_KEYS)]
        grand = [a + b for a, b in zip(grand, figures)]
        totals.append([len(totals), _text(person["name"]), person["role"], *figures])
    if len(totals) > 1:
        totals.append(["", "Total", "", *grand])
    total_styles = {(len(totals) - 1, column): lead_xlsx.BOLD for column in range(len(TOTAL_HEADERS))} if len(totals) > 1 else {}
    return [
        {"name": name, "rows": rows, "widths": [6, 22, 12, 6, 22, 7, 10, 9, 11, 8, 9, 11, 9, 90], "cell_styles": styles},
        {"name": "Totals", "rows": totals, "widths": [6, 24, 11, 9, 12, 7, 9, 7, 10, 9, 11, 9, 11, 9], "cell_styles": total_styles, "filter": False},
    ]
