"""Daily CRM Work Report endpoints (the figures and their definitions live in app/services/daily_work_report.py).

CONTRACT (camelCase JSON). Dates are agency-time days `YYYY-MM-DD` (setting AGENCY_TIMEZONE, Asia/Kolkata). Include this router
BEFORE the generic reports router: `/api/reports/{report}/export` would otherwise read "daily-work" as a report name.

PERIOD "TOTAL": every endpoint below except /mine and /submit also takes `period=all` (from/to ignored): all time, from the earliest
record to today, no 366-day cap, no previous period (metric.previous / changePct / leadSheet.previous / period.previousFrom / previousTo /
previousUntil are null, period.partial false, period.allTime true), series by week (span up to ~2 years) or by month (point "bucket":
"month"), compliance null.

(1) GET /api/reports/daily-work?from=&to=&staff=<userId|all>&client=<companyId|all>
    defaults from = to = today; more than 366 days -> 422; from after to -> 422. Admin/MD: everyone, `staff` narrows.
    A recruiter (role staff): scope "self", staff = [themselves], compliance null; naming someone else -> 403.
    {"period": {"from","to","days","previousFrom","previousTo","bucket": "day"|"week"},
     "generatedAt": ISO, "scope": "team"|"self",
     "metrics": [{"key": "leadsContacted"|"prescreened"|"forwarded"|"shortlisted"|"interviews"|"offers"|"visas"|"travelled",
                  "label", "definition", "value": int, "previous": int, "changePct": number|null,
                  "series": [{"date": "YYYY-MM-DD", "value": int}]}],   # one point per day, zeros included; more than 92 days:
                                   # one point per week (date = Monday) and every point also carries "bucket": "week"
     "extra": {"interviewsOnline": int, "leadsAssigned": int, "leadsContactedPct": number|null},
     "leadFeedback": {"contacted": int, "byOutcome": [{"key","label","count"}], "resumesReceived": int, "interested": int,
                      "callbacksDue": int},
     "funnel": [{"key","label","value"}],   # prescreened, forwarded, shortlisted, interviews, offers, visas, travelled
     "staff": [{"id","name","role","initials","metrics": {<8 keys>: int}, "total": int, "interviewsOnline": int,
                "leadFeedback": {"contacted","interested","notInterested","noAnswer","wrongNumber","callback","other"},
                "submitted": bool|null, "submittedAt": ISO|null, "note": str|null, "idle": bool}],   # total desc, then name
     "compliance": {"expected": int, "submitted": int, "missing": [{"id","name"}]} | null,   # one-day range, supervisors only
     "clients": [{"id","name"}]}   # employer companies with activity in the range, for the client filter

    ADDITIONS (management table): period.partial (the range includes the running moment; `previous` then covers only the same elapsed
    time of the previous period, up to period.previousUntil ISO), staff[].leads {assigned, contacted, interested, notInterested,
    noAnswer, wrongNumber, callback, notContacted}, staff[].tasks {done, pending, overdue} (not in /mine),
    "leadSheet": {totalLeads, assigned, unassigned, contacted, notContacted, byStatus: [{key,label,count}]},
    "tasks": {total, done, pending, overdue}, "stages": {totals: [{no 0..12, key, label, count}], perStaff: [{id, counts: {"0".."12"}, total}]}.

    PERIOD-AWARE LEADS (additive; the all-time numbers stay): staff[].leads gains assignedInPeriod (leads handed to the recruiter in the
    period: COALESCE(assigned_at, created_at) in the range, agency time), notContactedInPeriod (of those, no call/status by the
    recruiter since the assignment) and backlog (owned, status new, never called); leadSheet gains newInPeriod (uploaded in the period),
    assignedInPeriod, notContactedInPeriod, backlog and previous {assignedInPeriod, contacted, newInPeriod} (same elapsed-time rule as
    the figures). Drill-down metrics leadsAssignedInPeriod, leadsNewInPeriod, leadsNotContactedInPeriod, leadsBacklog.
    MORE ADDITIONS: "byClient": [{id, name, metrics: {the 7 stage figures}, interviewsOnline, total}] sorted by total desc, at most 50
    rows then {id: "other", name: "Other clients"}; staff[].submittedFigures {forwarded, prescreened, shortlisted, interviews,
    interviewsOnline, offers, visas, travelled, leadsContacted} | null and staff[].changedSinceSubmit: bool (one-day range: what the
    person submitted, and whether the live numbers differ now; ranges: null / false).

    GET /api/reports/daily-work/history?from=&to=&staff=&page=0&page_size=25 (default: the last 30 days) ->
    {"total","page","pageSize","rows": [{"date","staffId","staffName","submittedAt","note","figures": {the 9 keys above}}]},
    newest first, one row per (person, date) with the latest snapshot; a recruiter reads only their own.

(2) GET /api/reports/daily-work/drilldown?metric=<key>&from=&to=&staff=&client=&page=0&page_size=25   (page_size 1-100)
    metric also accepts leadsAssigned, tasksDone, tasksPending, tasksOverdue and stage:<0-12> (candidates now at that stage), and done:<1-13|all> / lost:<1-13|all>
    (the stage records COMPLETED in the period, or the ones that ended the placement: historical activity by recorder, newest first,
    as many rows as the number clicked. A candidate who said no or was REJECTED at the initial call ends their prescreening without a stage record, so
    that call (its audit entry, at the call's own time, credited to whoever recorded it, once per candidate and answer) is counted as Prescreening
    completed and stopped, in the cards, the matrix, the exit reasons and these lists; report.taskInsight.workDone = {perStaff: [{id, completed, stopped, total, lost}], totals: {...}} has those numbers).
    {"metric","label","total","page","pageSize","rows": [{"at": ISO, "staffName", "kind": "candidate"|"lead", "candidateId"|null,
      "leadId"|null, "name", "client"|null, "job"|null, "detail"}]}   newest first.
    Task candidate lists (taskDone, taskLost, taskStageStatus, taskGroup, assignedNow, stage, stuck and pending) also include
    "passportNo" (nullable) and the candidate's referring agency as "ref" from the candidate row, within the same drill scope.

    done:<stage> includes outcomes {recorded outcome: count} across the whole selection, including stops and manual completions.
    done:<stage>:<outcome> selects the rows with that outcome. Both return the same full breakdown on every page.
    cohort:<1-12> follows exactly the records in done:<stage> to the next stage at the cutoff. Staff and client select the source
    records. A later completion by a different recruiter stays with its placement. The response includes outcomes {label: count}
    for the entire cohort. cohort:<stage>:<label> pages through just that outcome and retains the full breakdown.

    group:<stage> uses the same source records as done:<stage>. Stages 1-12 follow the placement to the next stage
    through the report cutoff. Stage 13 groups its own terminal result. outcomes always contains Completed, Pending,
    Declined, Rejected and Other, including zeros. The unfiltered total is All. Append :<group> to filter rows and total;
    every page retains the full breakdown. Each row includes group and its recorded detail. Completed includes manual
    advancement; Pending requires evidence that the next stage was open. Other includes unknown history and unmapped stops.

    stageStatus:<1-13>[:Completed|Pending|Declined|Rejected|Other] applies to the clicked stage. Pending includes open placements at cutoff and outstanding
    recorded replies even after advancement. An open attempt appears once under its cutoff owner. Advanced replies
    use the credited recruiter. Later same-stage resolution removes the earlier pending reply. Other done records
    retain their period, recruiter and recorded outcome. Each page returns all five counts including zeros, the
    selected total, and standard CSV drill rows with group and detail.

    Task report taskInsight.taskWorkDone and taskDone:<stage|all> / taskLost:<stage|all> use the candidate's current Tasks All
    recruiter and displayed placement. Each stage counts the latest valid completion by period end if in period.
    A dated off-order initial-call decline or rejection on the current Tasks All list counts once at prescreening
    and has no next placement stage. An unstarted candidate has no completion. A client filter excludes off-order
    calls and limits Waiting now, longest waits, stage and stuck drills to the displayed placement for that company.
    taskDone:<stage>:<outcome> filters its recorded result. taskStageStatus:<stage> and taskGroup:<stage> take
    an optional Completed/Pending/Declined/Rejected/Other suffix. An open retry takes precedence over older results
    for the same candidate in the clicked-stage status breakdown. Group
    follows only the source cell's placements to the next stage, or the same stage for stage 13. Historical
    stageFlow and unprefixed drill metrics continue to use historical activity attribution.

    taskInsight.assignedNow = {perStaff: [{id, total}], total}. metric=assignedNow lists the same distinct candidates as
    Tasks All, including follow-up and closed outcomes, by current candidate owner. The client filter uses the company
    on the displayed placement. Report dates do not limit this live count. The row timestamp is candidate creation time.

    taskInsight.pendingAtEnd = {perStaff: [{id, counts, total}], totals: {counts, total}, notes: [string]}.
    Numbered stages use string keys. metric=pending:<stage|all> lists the placements behind those counts at the
    end of the agency day (through now for an unfinished day). /export/task accepts the same client and staff filters.

(3) POST /api/reports/daily-work/submit {"date": "YYYY-MM-DD" (today or yesterday), "note": str|null (<= 500)}
    -> {"date","submittedAt": ISO,"figures": {<8 keys>: int, "interviewsOnline": int},"note"}; only for oneself; idempotent per
    (person, date): a repeat updates the note and the figures and keeps the first submittedAt. The record is an AuditEntry
    "Daily report submitted" (entity_type "user", entity_id = the person).
    GET /api/reports/daily-work/mine?date=YYYY-MM-DD (default today) -> {"date", ...the caller's staff row of the report...}

(5) GET /api/reports/daily-work/export/task and /export/lead ?from=&to=&staff= (or period=all) -> the Excel file of that tab as shown: Task report
    (matrix, stage by stage, where candidates are lost, longest waiting, summary) or Lead sheet report (matrix, aging leads, summary).

MANAGEMENT READING (additive keys of (1), team view): "taskInsight" {stuckDays, waiting {total, stuck, byStage [{no,label,count,stuck,avgDays}], busiest},
    stuckPerStaff {id: n}, longest [{candidateId,name,staffId,staffName,stage,stageLabel,since,days}] (10), completed / stopped {value, previous},
    exitReasons [{label,count,previous}], exitOther} and "leadInsight" {staleDays, stale {total, unassigned, perStaff}, aging [{leadId,name,staffId,staffName,
    since,days}] (10), previous {interested, notInterested}}. Administrator-owned figures are left out. Drill-down metrics: stuck, stuck:<1-13>,
    leadsStale, leadsFollowUp.

(4) GET /api/reports/daily-work/export?from=&to=&staff=&client= -> daily-work-report_<from>_<to>.xlsx with the sheets
    Summary, By staff, By day, Lead feedback. Same scoping as (1).
"""
from datetime import date, datetime, timezone
from typing import Literal

from fastapi import APIRouter, Depends, Query, Response
from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy.orm import Session

from app.core.config import get_settings
from app.core.deps import current_user
from app.db.models import User
from app.db.session import get_db
from app.services import daily_work_report as report_service

router = APIRouter(prefix="/api/reports/daily-work", tags=["daily-work-report"])


class SubmitIn(BaseModel):
    model_config = ConfigDict(extra="forbid")
    date: date
    note: str | None = Field(default=None, max_length=report_service.NOTE_MAX)


def _now() -> datetime:
    return datetime.now(timezone.utc)


@router.get("")
def daily_work_report(from_: date | None = Query(default=None, alias="from"), to: date | None = None, staff: str | None = None,
                      client: str | None = None, period: Literal["all"] | None = None, user: User = Depends(current_user), db: Session = Depends(get_db)):
    return report_service.build_report(db, user, from_, to, staff, client, get_settings().agency_timezone, _now(),
                                      all_time=period == "all")


@router.get("/drilldown")
def daily_work_drilldown(metric: str, from_: date | None = Query(default=None, alias="from"), to: date | None = None,
                         staff: str | None = None, client: str | None = None, page: int = Query(default=0, ge=0, le=100000),
                         page_size: int = Query(default=25, ge=1, le=100), period: Literal["all"] | None = None, user: User = Depends(current_user),
                         db: Session = Depends(get_db)):
    return report_service.drilldown(db, user, metric, from_, to, staff, client, page, page_size, get_settings().agency_timezone, _now(),
                                   all_time=period == "all")


@router.get("/history")
def daily_work_history(from_: date | None = Query(default=None, alias="from"), to: date | None = None, staff: str | None = None,
                       page: int = Query(default=0, ge=0, le=100000), page_size: int = Query(default=25, ge=1, le=100),
                       period: Literal["all"] | None = None, user: User = Depends(current_user), db: Session = Depends(get_db)):
    return report_service.history(db, user, from_, to, staff, page, page_size, get_settings().agency_timezone, _now(),
                                  all_time=period == "all")


@router.get("/mine")
def daily_work_mine(date_: date | None = Query(default=None, alias="date"), user: User = Depends(current_user),
                    db: Session = Depends(get_db)):
    zone, now = get_settings().agency_timezone, _now()
    return report_service.my_day(db, user, date_ or report_service.agency_today(now, zone), zone, now)


@router.get("/export")
def daily_work_export(from_: date | None = Query(default=None, alias="from"), to: date | None = None, staff: str | None = None,
                      client: str | None = None, period: Literal["all"] | None = None, user: User = Depends(current_user),
                      db: Session = Depends(get_db)):
    zone, now = get_settings().agency_timezone, _now()
    all_time = period == "all"
    data = report_service.build_report(db, user, from_, to, staff, client, zone, now, all_time=all_time)
    period = data["period"]
    closes = report_service.history(db, user, date.fromisoformat(period["from"]), date.fromisoformat(period["to"]), staff, 0,
                                    report_service.HISTORY_EXPORT_MAX, zone, now, all_time=all_time)["rows"]   # the day closes of the same range
    return Response(report_service.export_workbook(data, closes),
                    media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
                    headers={"Content-Disposition": f'attachment; filename="daily-work-report_{period["from"]}_{period["to"]}.xlsx"',
                             "Cache-Control": "private, no-store"})


@router.get("/export/{view}")
def daily_work_export_view(view: Literal["task", "lead"], from_: date | None = Query(default=None, alias="from"), to: date | None = None,
                           staff: str | None = None, client: str | None = None, period: Literal["all"] | None = None, user: User = Depends(current_user),
                           db: Session = Depends(get_db)):
    """The Excel file of one tab as the screen shows it (Task report or Lead sheet report): the same period and recruiter filter."""
    zone, now = get_settings().agency_timezone, _now()
    data = report_service.build_report(db, user, from_, to, staff, client, zone, now, all_time=period == "all")
    whole = staff in (None, "", "all") and data["scope"] == "team"
    body = report_service.task_report_workbook(data) if view == "task" else report_service.lead_report_workbook(data, whole)
    shown = data["period"]
    name = {"task": "task-report", "lead": "lead-sheet-report"}[view]
    return Response(body, media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
                    headers={"Content-Disposition": f'attachment; filename="{name}_{shown["from"]}_{shown["to"]}.xlsx"', "Cache-Control": "private, no-store"})


@router.post("/submit")
def daily_work_submit(body: SubmitIn, user: User = Depends(current_user), db: Session = Depends(get_db)):
    return report_service.submit_day(db, user, body.date, body.note, get_settings().agency_timezone, _now())
