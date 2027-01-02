"""Reports > Monthly statement > Staff report: per employee, for a From..To period, how many candidates they took through each stage, from
Prescreening up to Travelled, and for how many clients; each number opens its candidates and the whole report downloads as Excel.

The figures are the Task report's (services/daily_work_report): a stage record completed in the period, never reopened, credited to whoever
completed it (else its owner), never "Unfit: reapplying". At the stages the Task report counts, its own outcomes count (STAGE_RULES:
prescreened = every prescreening, forwarded = Forwarded, interview scheduled = Scheduled, interview result = Selected / Rejected, offer
letter received = Agreed / Declined, visa received = Arrived, travelled = Booked, each also "Completed manually" where the Task report
takes it); at the other stages (advance, passport, medical, PCC, Google review, visa stamping) a completion counts unless it ended the
placement (STOPPED_OUTCOMES). Clients: the distinct clients of the candidates counted for the person.

The people are the statement's (monthly_statement.roster: the Admin and the recruiters, in the attendance roster order); a recruiter sees
only themself. `rows` are the candidates behind every number, one per stage record, so a cell's candidates are exactly its figure.
"""
from __future__ import annotations

from collections import defaultdict
from datetime import date, datetime, timezone
from zoneinfo import ZoneInfo

from sqlalchemy import func, select

from app.db import models as m
from app.domain.stages import STAGES
from app.services import attendance_hr as hr
from app.services import daily_work_report as dwr
from app.services import monthly_statement as ms

# The columns, Prescreening to Travelled, with the words the owner reads (the Task report's for the stages it names).
STAGE_LABELS = {1: "Prescreened", 2: "Forwarded", 3: "Interview scheduled", 4: "Interview result", 5: "Offer letter received", 6: "Advance",
                7: "Passport", 8: "Medical", 9: "PCC", 10: "Visa received", 11: "Google review", 12: "Visa stamping", 13: "Travelled"}
RULES = {number: outcomes for number, outcomes in dwr.STAGE_RULES.values()}
MAX_ROWS = 20_000


def stages() -> list[dict]:
    return [{"no": stage.no, "label": STAGE_LABELS.get(stage.no, stage.title)} for stage in STAGES]


def counted(stage: int, outcome: str | None) -> bool:
    """Whether a completed stage record counts at its stage (the Task report's outcomes, else: it did not end the placement)."""
    if stage in RULES:
        outcomes = RULES[stage]
        return outcomes is None or outcome in outcomes
    return outcome not in dwr.STOPPED_OUTCOMES.get(stage, set())


def _read(db, p, ids):
    AS, A, C, O = m.ApplicationStage, m.Application, m.Candidate, m.Order
    who = func.coalesce(AS.completed_by, AS.owner_id)
    return db.execute(
        select(AS.id, who, AS.completed_at, AS.stage, AS.outcome, C.id, C.name, C.passport_no, m.Company.id, m.Company.name,
               func.coalesce(m.Designation.title, C.job_title))
        .join(A, A.id == AS.application_id).join(C, C.id == A.candidate_id).join(O, O.id == A.order_id)
        .join(m.Company, m.Company.id == O.company_id).outerjoin(m.Designation, m.Designation.id == O.designation_id)
        .where(AS.completed_at >= p.start, AS.completed_at < p.end, dwr._clean(AS), who.in_(ids), AS.outcome != "Unfit: reapplying")
        .order_by(AS.completed_at, AS.id).limit(MAX_ROWS)).all()


def build(db, actor, first: date, last: date, *, keep=None, now: datetime | None = None) -> dict:
    """The report of `first`..`last` (agency days); `keep(person)` narrows the roster (a recruiter: themself; an employee picked)."""
    first, last, _ = ms.resolve_period(first.year, first.month, first, last)      # the statement's period rules (order, at most a year)
    now = (now or ms.utcnow()).astimezone(timezone.utc)
    zone = hr.policy().timezone_name
    zone_info = ZoneInfo(zone)
    today = now.astimezone(zone_info).date()
    people = ms.roster(db, actor, first.year, first.month, first, last, True, now)
    if keep is not None:
        people = [person for person in people if keep(person)]
    names = {person["userId"]: person["name"] for person in people}
    p = ms._period(first, last, zone)
    records = _read(db, p, list(names)) if names else []
    counts: dict[str, dict[int, int]] = defaultdict(lambda: defaultdict(int))
    clients: dict[str, set[str]] = defaultdict(set)
    rows = []
    for record_id, uid, at, stage, outcome, candidate_id, name, passport, client_id, client, job in records:
        if not counted(int(stage), outcome):
            continue
        counts[uid][int(stage)] += 1
        clients[uid].add(client_id)
        local = at.astimezone(zone_info)
        rows.append({"id": f"stage:{record_id}", "userId": uid, "employee": names[uid], "date": local.date().isoformat(), "at": local.isoformat(),
                     "stage": int(stage), "stageLabel": STAGE_LABELS.get(int(stage), f"Stage {stage}"), "outcome": outcome or "Completed",
                     "candidateId": candidate_id, "candidate": " ".join((name or "").split()), "passport": (passport or "").strip().upper(),
                     "clientId": client_id, "client": client or "", "jobTitle": " ".join((job or "").split())})
    out = [{"userId": person["userId"], "name": person["name"], "role": ms.ROLE_WORDS[str(person["role"])], "clients": len(clients[person["userId"]]),
            "counts": {str(stage["no"]): counts[person["userId"]].get(stage["no"], 0) for stage in stages()},
            "total": sum(counts[person["userId"]].values())} for person in people]
    return {"from": first.isoformat(), "to": last.isoformat(), "timezone": zone, "asOf": today.isoformat(), "monthComplete": last < today,
            "stages": stages(), "people": out, "rows": rows}


# ------------------------------------------------------------------ the Excel file

def sheets(report: dict, rows: list[dict] | None = None) -> list[dict]:
    """"Staff report" (the screen's table: S.No, Employee, Clients, a column per stage, Total, with a Total row) and "Candidates" (the
    candidates behind the numbers: `rows`, default all, oldest first)."""
    from app.services.daily_work_month import _text
    headers = ["S.No", "Employee", "Clients", *(stage["label"] for stage in report["stages"]), "Total"]
    table: list[list] = [headers]
    grand = [0] * (len(report["stages"]) + 1)
    for person in report["people"]:
        figures = [person["counts"][str(stage["no"])] for stage in report["stages"]] + [person["total"]]
        grand = [a + b for a, b in zip(grand, figures)]
        table.append([len(table), _text(person["name"]), person["clients"], *figures])
    clients_total = len({row["clientId"] for row in report["rows"]})
    if len(table) > 1:
        table.append(["", "Total", clients_total, *grand])
    from app.services import lead_xlsx
    bold = {(len(table) - 1, column): lead_xlsx.BOLD for column in range(len(headers))} if len(table) > 2 else {}
    listed: list[list] = [["S.No", "Date", "Employee", "Stage", "Outcome", "Candidate", "Passport", "Client", "Job title"]]
    for row in report["rows"] if rows is None else rows:
        listed.append([len(listed), date.fromisoformat(row["date"]), _text(row["employee"]), row["stageLabel"], _text(row["outcome"]),
                       _text(row["candidate"]), _text(row["passport"]), _text(row["client"]), _text(row["jobTitle"])])
    if len(listed) == 1:
        listed.append(["", "No candidates in this period."])
    return [{"name": "Staff report", "rows": table, "widths": [6, 22, 8, *([11] * len(report["stages"])), 8], "cell_styles": bold, "filter": False},
            {"name": "Candidates", "rows": listed, "widths": [6, 12, 20, 20, 20, 26, 13, 26, 22]}]


def export_name(first: date, last: date) -> str:
    return f"staff-report-{first}-to-{last}.xlsx"
