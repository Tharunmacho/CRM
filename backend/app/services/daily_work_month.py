"""Reports > Monthly statement > Daily work: what each person worked on, DAY BY DAY, over a month (or a chosen period).

The MD pays by looking at each day: a day on Tasks (stages, remarks, candidates entered), a day on the Custom report (no task that
day, so the person wrote their own entries), both, or nothing. This is kept apart from the attendance and pay table on purpose; attendance
is only read to know which days were a weekly off, a holiday or leave (those are never "no work").

The people and the period are the Monthly statement's own (`monthly_statement.resolve_period` / `roster`: the attendance report roster, in
its order). Days are agency days (00:00 to 00:00 in the agency zone).

Tasks work of a person on a day, oldest first, with the Tasks screen's definitions (its recruiter cards: stage moved, remarks):
* "Stage completed": a stage the person completed (credited like the Daily report and the statement: completed by, else owner; never a reopened
  one, never "Unfit: reapplying"). A prescreening "yes" is this stage completion (initial calls are not listed: the MD asked for them out).
* "Remark": a remark or note the person wrote on a candidate (deleted ones never count).
* "Candidate added": a candidate the person entered.
Custom report entries: every entry in the person's Custom Reports pages (the current sheet and earlier pages) by its "Date & time" (else when it
was made), the filled cells shown as "Column: value" in the page's column order.

Each day also carries `counts` (stages, remarks, added, custom, customCompleted, customPending), counted over EVERY item of the day before
the lists are capped at CAP, and each person carries the same `counts` summed over the period: the screen's and the Excel file's figures.

`build(..., detail=True)` adds `rows`: every item of the period, uncapped, one row each (Tasks and Custom report merged), read with the very
same statements as the figures (`_read_*`; `detail` only adds columns), so its rows of a person, day and kind are exactly that day's figure.
The Work report is made from them: `current_rows` (the candidates worked on that are in the Task report's Current process, one row per
employee and candidate, the Task report's columns) and `custom_entries` (the Custom report entries, with their own columns).
"""
from __future__ import annotations

from collections import defaultdict
from datetime import date, datetime, timedelta, timezone
from zoneinfo import ZoneInfo

from sqlalchemy import func, or_, select

from app.db import models as m
from app.services import attendance_hr as hr
from app.services.agency_display import agency_display_expression
from app.services import attendance_month_export as attendance_export
from app.services import daily_work_report as dwr
from app.services import lead_xlsx
from app.services import monthly_statement as ms
from app.services.order_label import order_label_sql
from app.services.parallel_reads import parallel_reads

COUNT_KEYS = ("stages", "remarks", "added", "custom", "customCompleted", "customPending")
KIND_KEYS = {"Stage completed": "stages", "Remark": "remarks", "Candidate added": "added"}
CAP = 50                 # items listed per list and day (the rest are counted in tasksMore / customMore)
REMARK_CHARS = 160
CUSTOM_CHARS = 200
OFF_MARKS = ("WO", "H", "L")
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

def _job(C):
    """The job title the Task report shows: the order's designation, else the candidate's own job title."""
    return func.coalesce(m.Designation.title, C.job_title)


def _read_stages(session, p: dwr.Period, ids, detail: bool = False):
    AS, A, C, O = m.ApplicationStage, m.Application, m.Candidate, m.Order
    who = func.coalesce(AS.completed_by, AS.owner_id)
    columns = [who, AS.completed_at, AS.stage, AS.outcome, C.name, order_label_sql(m.Designation.title, m.Company.name)]
    if detail:
        # The Task report's Remarks: the placement's latest remark that is not deleted or cleared.
        latest = (select(m.Remark.body).join(m.Task, m.Task.id == m.Remark.task_id)
                  .where(m.Task.application_id == A.id, m.Remark.deleted_at.is_(None), m.Remark.cleared_at.is_(None), m.Remark.kind == "remark")
                  .order_by(m.Remark.created_at.desc(), m.Remark.id.desc()).limit(1).correlate(A).scalar_subquery())
        columns += [AS.id, C.id, C.passport_no, _job(C), m.Company.name, latest]
    return session.execute(
        select(*columns)
        .join(A, A.id == AS.application_id).join(C, C.id == A.candidate_id).join(O, O.id == A.order_id)
        .join(m.Designation, m.Designation.id == O.designation_id).join(m.Company, m.Company.id == O.company_id)
        .where(AS.completed_at >= p.start, AS.completed_at < p.end, dwr._clean(AS), who.in_(ids), AS.outcome != "Unfit: reapplying")
        .order_by(AS.completed_at, AS.id)).all()


def _read_remarks(session, p: dwr.Period, ids, detail: bool = False):
    R, T, C = m.Remark, m.Task, m.Candidate
    columns = [R.author_id, R.created_at, R.body, C.name]
    query = select().select_from(R).join(T, T.id == R.task_id).outerjoin(C, C.id == T.candidate_id)
    if detail:
        A, O = m.Application, m.Order
        columns += [R.id, C.id, C.passport_no, _job(C), m.Company.name, T.stage, T.title, R.kind]
        query = (query.outerjoin(A, A.id == T.application_id).outerjoin(O, O.id == A.order_id)
                 .outerjoin(m.Designation, m.Designation.id == O.designation_id).outerjoin(m.Company, m.Company.id == O.company_id))
    return session.execute(
        query.add_columns(*columns)
        .where(R.deleted_at.is_(None), R.author_id.in_(ids), R.created_at >= p.start, R.created_at < p.end)
        .order_by(R.created_at, R.id)).all()


def _read_added(session, p: dwr.Period, ids, detail: bool = False):
    C = m.Candidate
    columns = [C.created_by, C.created_at, C.name]
    if detail:
        columns += [C.id, C.passport_no, C.job_title, C.phone, C.source, agency_display_expression(require_assignment=True)]
    return session.execute(select(*columns).where(
        C.created_by.in_(ids), C.created_at >= p.start, C.created_at < p.end).order_by(C.created_at, C.id)).all()


def _read_custom(session, p: dwr.Period, ids, detail: bool = False):
    R, Row = m.CustomReport, m.CustomReportRow
    at = func.coalesce(Row.entry_at, Row.created_at)
    columns = [R.owner_id, Row.report_id, at, Row.cells, Row.status] + ([Row.id] if detail else [])
    return session.execute(select(*columns).join(R, R.id == Row.report_id)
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


# ------------------------------------------------------------------ the Work report's rows (Tasks and Custom report merged)

WORK_KINDS = ("Stage completed", "Remark", "Candidate added", "Custom report")
SOURCE_LABELS = {"email": "Email", "whatsapp": "WhatsApp", "walk_in": "Walk-in", "referral": "Referral", "other": "Other"}
STATUS_WORDS = {"pending": "Pending", "completed": "Completed"}
# A Custom report column whose name says what it holds fills that column of the Work report (first match wins); the other filled cells
# go to Remarks as "Column: value".
CUSTOM_FIELDS = (("candidate", ("candidate", "name")), ("passport", ("passport",)), ("jobTitle", ("job", "position", "designation", "trade")),
                 ("client", ("client", "company", "employer")), ("stage", ("stage",)))


def _plain(value) -> str:
    return " ".join(str(value or "").split())


def _row(row_id, at, kind, *, candidate_id=None, candidate="", passport="", job="", client="", stage="", status="", remarks="") -> dict:
    return {"id": row_id, "at": at, "work": kind, "group": "custom" if kind == "Custom report" else "tasks", "candidateId": candidate_id,
            "candidate": _plain(candidate), "passport": _plain(passport).upper(), "jobTitle": _plain(job), "client": _plain(client),
            "stage": _plain(stage), "status": _plain(status), "remarks": " ".join(str(remarks or "").split()), "fields": {}}


def _custom_field(name: str) -> str | None:
    words = name.lower()
    for field, hints in CUSTOM_FIELDS:
        if any(hint in words for hint in hints):
            return field
    return None


def custom_record(row_id, at, cells: dict | None, columns: list[dict] | None, status: str) -> dict:
    """A Custom report entry as a Work report row: its Client / Candidate / Passport / Job title / Stage cells where the page has such a
    column, every other filled cell under Remarks ("Column: value · ..."), the entry's status."""
    found: dict[str, str] = {}
    rest = []
    for column in columns or []:
        if column.get("deleted"):
            continue
        value = _plain((cells or {}).get(column.get("id"), ""))
        if not value:
            continue
        name = _plain(column.get("name")) or "Column"
        field = _custom_field(name)
        if field and field not in found:
            found[field] = value
        else:
            rest.append(f"{name}: {value}")
    record = _row(f"custom:{row_id}", at, "Custom report", candidate=found.get("candidate", ""), passport=found.get("passport", ""),
                  job=found.get("jobTitle", ""), client=found.get("client", ""), stage=found.get("stage", ""),
                  status=STATUS_WORDS.get(status, status), remarks=" · ".join(rest))
    # The entry's own columns, in the page's order, so a Custom report list can show them as columns.
    record["fields"] = {(_plain(column.get("name")) or "Column"): _plain((cells or {}).get(column.get("id"), ""))
                        for column in columns or [] if not column.get("deleted")}
    return record


# ------------------------------------------------------------------ the report

def build(db, actor, year: int, month: int, *, now: datetime | None = None, from_date: date | None = None, to_date: date | None = None,
          keep=None, detail: bool = False) -> dict:
    """The report; `keep(person)` (a roster entry: userId, name, role...) narrows the people before anything is read (the Task report).
    With `detail` the answer also holds `rows`: the Work report, every item of the period (uncapped), one row each, oldest first, read by
    the same statements and kept by the same day as the figures (so each person's rows of a day and kind are that day's figure)."""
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
        stages, remarks, added, rows, pages = parallel_reads(
            db, lambda s: _read_stages(s, p, ids, detail), lambda s: _read_remarks(s, p, ids, detail),
            lambda s: _read_added(s, p, ids, detail), lambda s: _read_custom(s, p, ids, detail), lambda s: _read_pages(s, ids))
        for uid, at, stage, outcome, name, order, *more in stages:
            record = None
            if detail:
                stage_id, candidate_id, passport, job, client, latest = more
                record = _row(f"stage:{stage_id}", at, "Stage completed", candidate_id=candidate_id, candidate=name, passport=passport, job=job,
                              client=client, stage=ms.STAGE_TITLES.get(int(stage), f"Stage {stage}"), status=outcome or "Completed", remarks=latest)
            tasks[uid][day_of(at)].append((at, "Stage completed", _stage_text(stage, outcome, name, order), record))
        for uid, at, body, name, *more in remarks:
            record = None
            if detail:
                remark_id, candidate_id, passport, job, client, task_stage, task_title, kind = more
                stage_name = ms.STAGE_TITLES.get(int(task_stage), "") if task_stage is not None else ""
                record = _row(f"remark:{remark_id}", at, "Remark", candidate_id=candidate_id, candidate=name, passport=passport, job=job,
                              client=client, stage=stage_name or task_title, status="Note" if kind == "note" else "", remarks=body)
            tasks[uid][day_of(at)].append((at, "Remark", f"{name or 'Candidate'}{DASH}{_short(body, REMARK_CHARS)}", record))
        for uid, at, name, *more in added:
            record = None
            if detail:
                candidate_id, passport, job, phone, source, agency = more
                source = SOURCE_LABELS.get(getattr(source, "value", source), _plain(getattr(source, "value", source)))
                notes = " · ".join(part for part in (f"Phone: {_plain(phone)}" if _plain(phone) else "", f"Source: {source}" if source else "",
                                                     f"Agency: {_plain(agency)}" if _plain(agency) else "") if part)
                record = _row(f"added:{candidate_id}", at, "Candidate added", candidate_id=candidate_id, candidate=name, passport=passport, job=job,
                              remarks=notes)
            tasks[uid][day_of(at)].append((at, "Candidate added", name or "Candidate", record))
        columns = dict(pages)
        for uid, report_id, at, cells, status, *more in rows:
            record = custom_record(more[0], at, cells, columns.get(report_id), status) if detail else None
            entries[uid][day_of(at)].append((at, custom_text(cells, columns.get(report_id)), status, record))

    out = []
    work: list[dict] = []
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
            if detail:
                for item in (*done, *wrote):
                    record = item[-1]
                    work.append({**record, "at": iso(record["at"]), "date": when, "time": record["at"].astimezone(zone_info).strftime("%H:%M"),
                                 "userId": uid, "employee": person["name"], "_order": (record["at"], len(work))})
            days.append({
                "date": when, "off": off, "noWork": no_work, "counts": counts,
                "tasks": [{"at": iso(at), "kind": kind, "text": text} for at, kind, text, _ in done[:CAP]], "tasksMore": max(0, len(done) - CAP),
                "custom": [{"at": iso(at), "text": text, "status": status} for at, text, status, _ in wrote[:CAP]], "customMore": max(0, len(wrote) - CAP),
            })
        out.append({"userId": uid, "name": person["name"], "role": ms.ROLE_WORDS[str(person["role"])], "totals": totals, "counts": summed, "days": days})
    report = {"label": f"{first} to {last}" if custom else ms.month_label(year, month), "from": first.isoformat(), "to": last.isoformat(),
              "timezone": zone, "asOf": today_text, "monthComplete": last < today, "days": all_days, "people": out}
    if detail:
        work.sort(key=lambda row: row.pop("_order"))
        report["rows"] = work
    return report


# ------------------------------------------------------------------ the Excel file

WORKED_HEADERS = ("S.No", "Employee", "Date", "Day", "Worked on", "Stages completed", "Remarks", "Candidates added", "Task total",
                  "Custom entries", "Completed", "Pending", "Details")
TOTAL_HEADERS = ("S.No", "Employee", "Role", "Days on Tasks", "Days on Custom report", "Both", "No work days", "Stages completed",
                 "Remarks", "Candidates added", "Custom entries", "Completed", "Pending")
FIGURE_KEYS = ("stages", "remarks", "added")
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
    """One line per item, "10:05 Remark: Ravi Kumar – Spoke to him" or "10:05 Custom report: Column: value (pending)"."""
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
        {"name": name, "rows": rows, "widths": [6, 22, 12, 6, 22, 10, 9, 11, 8, 9, 11, 9, 90], "cell_styles": styles},
        {"name": "Totals", "rows": totals, "widths": [6, 24, 11, 9, 12, 7, 9, 10, 9, 11, 9, 11, 9], "cell_styles": total_styles, "filter": False},
    ]


# ------------------------------------------------------------------ the Work report: Current process candidates and Custom report entries

# The Task report's Current process columns (client_status.COLUMNS), after S.No the employee and the day of their last work on the candidate.
CURRENT_HEADERS = ("S.No", "Employee", "Last work", "DOC", "Client", "Candidate", "Passport", "Job title", "Agency", "Status", "Remarks")
CURRENT_FIELDS = ("doc", "client", "name", "passportNo", "position", "ref", "status", "remarks")
CURRENT_KEEP = ("candidateId", "applicationId", "clientId", "client", "name", "position", "passportNo", "contact", "ref", "doc", "status",
                "remarks", "stageNo", "travelled")
CURRENT_WIDTHS = [6, 20, 12, 12, 24, 24, 13, 22, 20, 26, 50]
CURRENT_SEARCH = ("employee", "name", "position", "passportNo", "contact", "ref", "client", "status", "remarks")
CUSTOM_STATUSES = ("completed", "pending")
VIEWS = ("", "current", "custom", "days")


def current_rows(work: list[dict], placed: list[dict]) -> list[dict]:
    """The Work report's candidates: one row per employee and candidate the employee worked on in the period (a stage completed, a remark,
    the candidate added: the Tasks rows of `work`) that is in the Task report's Current process now (`placed`: client_status.read_rows
    with current=True, so a declined, rejected, not interested or stopped candidate is never listed), with that sheet's cells as they are
    today and `lastWork`, the day of the employee's latest work on the candidate in the period. Sorted by employee, then the sheet's order."""
    by_candidate = {row["candidateId"]: row for row in placed}
    latest: dict[tuple[str, str], dict] = {}
    for row in work:
        if row["group"] != "tasks" or not row.get("candidateId") or row["candidateId"] not in by_candidate:
            continue
        key = (row["userId"], row["candidateId"])
        if key not in latest or row["at"] > latest[key]["at"]:
            latest[key] = row
    out = []
    for (uid, cid), item in latest.items():
        found = by_candidate[cid]
        out.append({**{key: found.get(key) for key in CURRENT_KEEP}, "id": f"{uid}:{cid}", "userId": uid, "employee": item["employee"],
                    "lastWork": item["date"], "lastAt": item["at"]})
    # Each employee's candidates in the order of the days they were worked on (oldest first), as the owner reads them.
    out.sort(key=lambda r: (r["employee"].lower(), r["userId"], r["lastAt"], r["client"].lower(), r["position"].lower(), r["name"].lower(),
                            r["candidateId"]))
    return out


DAY_HEADERS = ("S.No", "Date", "Day", "Employee", "Worked on", "Current process", "Custom report")
NO_WORK = "No work"
BOTH_DAY = "Current process and Custom report"
# The Day by day words of a day (`worked_on`'s Tasks is the Current process work the owner reads on this page).
DAY_WORDS = {"Tasks": "Current process", "Tasks and Custom report": BOTH_DAY}
# The Status filter's Day by day choices and the days each keeps.
DAY_STATUSES = {"current process days": ("Current process", BOTH_DAY), "custom report days": ("Custom report", BOTH_DAY), "both": (BOTH_DAY,),
                "no work": (NO_WORK,), "off": ("Off",)}


def day_rows(people: list[dict], as_of: str) -> list[dict]:
    """The Work report's Day by day: one row per employee and day of the period up to `as_of` (today), in date order and then the roster
    order, with what the day was ("Tasks", "Custom report", "Tasks and Custom report", "Off" or "No work": `worked_on`, the No work total's
    own days) and its Tasks items and Custom report entries. A day the No work total does not judge (today with nothing yet, a day before
    attendance was recorded) is left out, so the owner can answer "which dates did he not work" from the "No work" rows alone."""
    order = {person["userId"]: index for index, person in enumerate(people)}
    out = []
    for person in people:
        for day in person.get("days") or ():
            label = worked_on(day)
            if day["date"] > as_of or label == "—":
                continue
            counts = _counts(day)
            out.append({"id": f"{person['userId']}:{day['date']}", "userId": person["userId"], "employee": person["name"], "date": day["date"],
                        "workedOn": DAY_WORDS.get(label, label), "tasks": sum(counts[key] for key in FIGURE_KEYS), "custom": counts["custom"]})
    out.sort(key=lambda row: (row["date"], order[row["userId"]]))
    return out


def filter_days(rows: list[dict], status: str = "", q: str = "") -> list[dict]:
    """Status (a Day by day choice: Current process days, Custom report days, Both, No work, Off) and Search (the employee and what the day
    was; spacing and case ignored) over the Day by day rows."""
    keep, words = DAY_STATUSES.get(_words(status)), _words(q)
    return [row for row in rows if (not keep or row["workedOn"] in keep)
            and (not words or words in _words(f"{row['employee']} {row['workedOn']}"))]


def day_sheet(rows: list[dict], name: str = "Day by day") -> dict:
    """Day by day as the screen lists it: S.No, Date (a real date), Day, Employee, Worked on, Tasks, Custom report."""
    out: list[list] = [list(DAY_HEADERS)]
    for row in rows:
        when = date.fromisoformat(row["date"])
        out.append([len(out), when, when.strftime("%a"), _text(row["employee"]), row["workedOn"], row["tasks"], row["custom"]])
    if len(out) == 1:
        out.append(["", "No days in this period."])
    return {"name": name, "rows": out, "widths": [6, 12, 6, 22, 24, 8, 14]}


def custom_entries(work: list[dict]) -> list[dict]:
    """The Work report's Custom report entries of the period, oldest first: the day, the employee, the status and the entry's own columns."""
    return [{key: row[key] for key in ("id", "at", "date", "userId", "employee", "status", "fields")} for row in work if row["group"] == "custom"]


def shows(view: str, status: str, group: str) -> bool:
    """Whether a table is listed: the view allows it, and a chosen status is one of its statuses (Completed / Pending: the Custom report;
    any other: a Current process status; Current process days, Custom report days, Both, No work, Off: Day by day)."""
    status = _words(status)
    if view and view != group:
        return False
    if group == "days":
        return not status or status in DAY_STATUSES
    if status in DAY_STATUSES:
        return False
    return not status or (status in CUSTOM_STATUSES) == (group == "custom")


def _words(text) -> str:
    return " ".join(str(text or "").lower().split())


def filter_current(rows: list[dict], status: str = "", q: str = "") -> list[dict]:
    """The screen's Status (the candidate's status, case ignored) and Search (employee, name, job, passport, phone, agency, client, status,
    remarks; spacing and case ignored) over the Current process rows."""
    status, words = _words(status), _words(q)
    return [row for row in rows if (not status or _words(row["status"]) == status)
            and (not words or words in _words(" ".join(str(row.get(field) or "") for field in CURRENT_SEARCH)))]


def filter_custom(rows: list[dict], status: str = "", q: str = "") -> list[dict]:
    """Status (Completed / Pending) and Search (the employee, the status and every cell) over the Custom report entries."""
    status, words = _words(status), _words(q)
    return [row for row in rows if (not status or _words(row["status"]) == status)
            and (not words or words in _words(" ".join([row["employee"], row["status"], *(row.get("fields") or {}).values()])))]


def custom_columns(rows: list[dict]) -> list[str]:
    """The Custom report columns of these entries, in the order they first appear (each person names their own columns)."""
    names: dict[str, None] = {}
    for row in rows:
        for column in (row.get("fields") or {}):
            names.setdefault(column, None)
    return list(names)


def current_sheet(rows: list[dict], name: str = "Current process") -> dict:
    """The Current process candidates as the screen lists them: S.No, Employee, Last work (a real date), then the Task report's columns."""
    out: list[list] = [list(CURRENT_HEADERS)]
    styles: dict[tuple[int, int], int] = {}
    remarks = len(CURRENT_HEADERS) - 1
    for row in rows:
        out.append([len(out), _text(row["employee"]), date.fromisoformat(row["lastWork"]), *(_text(str(row.get(field) or "")) for field in CURRENT_FIELDS)])
        styles[(len(out) - 1, remarks)] = lead_xlsx.WRAP
    if len(out) == 1:
        out.append(["", "No candidates in Current process worked on in this period."])
    return {"name": name, "rows": out, "widths": CURRENT_WIDTHS, "cell_styles": styles}


def custom_sheet(rows: list[dict], name: str = "Custom report") -> dict:
    """Custom report entries: S.No, Date, Employee, Status, then the entries' own columns."""
    columns = custom_columns(rows)
    out: list[list] = [["S.No", "Date", "Employee", "Status", *columns]]
    styles: dict[tuple[int, int], int] = {}
    for row in rows:
        out.append([len(out), date.fromisoformat(row["date"]), _text(row["employee"]), row["status"],
                    *(_text((row.get("fields") or {}).get(column, "")) for column in columns)])
        for index in range(4, 4 + len(columns)):
            styles[(len(out) - 1, index)] = lead_xlsx.WRAP
    if len(out) == 1:
        out.append(["", "No Custom report entries in this period."])
    return {"name": name, "rows": out, "widths": [6, 12, 20, 12, *([28] * len(columns))], "cell_styles": styles}


def work_export_name(first: date, last: date) -> str:
    return f"work-report-{first}-to-{last}.xlsx"
