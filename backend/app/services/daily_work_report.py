"""Daily CRM Work Report: what each recruiter did in a day / week / month / custom range, computed from the CRM itself.

Nothing is typed in. Every figure is a count of rows the staff already wrote while working (stage completions on candidates,
calls and status changes on leads); the only stored thing is the day-close submission, an AuditEntry (no new table).

Metric definitions (the `definition` text is shown to users; keep the table and `METRICS` in step)
----------------------------------------------------------------------------------------------------
Stage figures read `crm_application_stages` (one row per completed stage attempt). A row counts on the agency-time day it was
COMPLETED (`completed_at`), for the person who completed it (`completed_by`, else the recorded owner). A row that was reopened
(`reopened_reason` set) is not counted; completing the stage again makes a new row, so it counts once, on the latest completion.
The stage's `outcome` text (written by app.domain.stages) says what happened; only the outcomes below count.

  key             stage and outcome counted                               evidence in app/domain/stages.py
  --------------  ------------------------------------------------------  --------------------------------------------------
  leadsContacted  distinct leads with >= 1 logged call or status change   lead_sheet.log_call writes kind 'call' (meta.outcome),
                  by the person in the range (kind 'call' or 'status')    patch_lead writes kind 'status' (meta.to)
  prescreened     stage 1 completed: 'Passed', 'Failed' (or any stop)     _stage1: a failed prescreening is still a resume that
                                                                          was prescreened; every completion is screening work
  forwarded       stage 2 'Forwarded' or 'Completed manually'             _stage2: 'Not forwarded' closes the placement and is
                                                                          not counted
  shortlisted     stage 3 'Scheduled' or 'Completed manually'             The CRM has no "client response" field. The client
                                                                          shortlists a worker by scheduling an interview for
                                                                          them (_stage3, InterviewSchedule), so a completed
                                                                          interview-scheduling stage is the shortlisting.
                                                                          'Interview not possible' is not counted.
  interviews      stage 4 'Selected' or 'Rejected' (result recorded)      _stage4 / DECISION_STAGES: an interview result can
                                                                          only be recorded after the interview took place.
                                                                          A candidate who 'Declined' before it is not counted.
  interviewsOnline  subset of interviews whose stage 3 mode is 'online'   InterviewSchedule.mode in ('in_person', 'online')
  offers          stage 5 'Agreed' or 'Declined'                          _stage5: both mean an offer letter was received;
                                                                          'Not received' and a client 'Rejected' are not counted
  visas           stage 10 'Arrived' or 'Completed manually'              _stage10 / VisaArrival.arrived; 'Visa rejected' is not
                                                                          counted
  travelled       stage 13 'Booked' (the placement becomes Deployed)      complete_stage deploys the placement and gives the
                                                                          Traveller ID only for a real stage 13 completion;
                                                                          'Not travelling' is a closure, not counted

Travelled counts the day stage 13 was completed in the CRM, not the ticket's `travelDate`: `travelDate` is entered when the
ticket is booked (it can lie in the future), the Travelled screen already treats completion as "deployed", and a folder import
stamps `completed_at` with the stage's own date (bulk_candidate_import.stage_dates), so history stays on its real day.

Lead feedback: for every lead a person contacted in the range, the outcome of their LAST call or status change in the range
(meta.outcome of a call: answered / interested / not_interested / no_answer / wrong_number; meta.to of a status change), grouped:
  interested      interested, resume_requested, resume_received, converted
  notInterested   not_interested
  wrongNumber     wrong_number
  notReachable    invalid (shown as "Not reachable" on the Lead sheet)
  callback        any other outcome while the lead still has a follow-up date set and is open ("call back")
  noAnswer        no_answer without a follow-up date; also a status template with the contact-attempt tone (Ringing, No incoming calls:
                  the status activity carries meta.attempt = true), which counts as contacted but is not reached and not interested
  answered        answered / contacted without a decision and without a follow-up date (a neutral status template counts here)
  notContacted    leads the person holds (assigned and still open, or contacted in the range) that they did NOT contact in the range
Per staff, `other` = answered + notReachable, so interested + notInterested + noAnswer + wrongNumber + callback + other =
contacted. The team's leadsContacted is the sum of each person's distinct leads (a lead two people called counts for both).
The client filter cannot apply to leads (a lead has no client), so lead figures ignore it.

Management table additions
  leads (per staff)  assigned = leads currently owned by the person; contacted / interested / ... as in the feedback groups;
                     notContacted = their owned leads with no call or status change by them in the period.
  leadSheet          every lead on the sheet by its CURRENT status (the real enum, the Lead sheet's labels); assigned = owned,
                     unassigned = nobody's (team view only); contacted = the team's contacted; notContacted = sum of the persons'.
  tasks              workflow_tasks (initial calls, stage tasks, re-medicals): done = completed in the period, credited to the
                     task's owner (the table has no completer column); pending = open now; overdue = open and past due_at.
                     Personal to-dos (lead follow-up reminders) are private and carry no completion time, so they are left out.
  stages             candidates CURRENTLY at each stage: the current stage of every ACTIVE application, grouped by the candidate's
                     recruiter (Daily work's owner, Candidate.owner_id, else the application's recorded recruiter); stage 0 = workable
                     candidates (Daily work's WORKABLE statuses) with no active application and not parked after their own decline.
  partial periods    a range that is still running compares with the SAME elapsed time of the previous period (prev_until).

Round trips matter (a hosted database costs ~300 ms per statement): one grouped statement per family (stage figures, lead figures,
users, clients with activity, the day's submissions), run side by side, never one per person or per day.
"""
from __future__ import annotations

import re
from collections import defaultdict
from dataclasses import dataclass
from datetime import date, datetime, timedelta, timezone

from fastapi import HTTPException
from zoneinfo import ZoneInfo

from sqlalchemy import Date, DateTime, Integer, String, and_, case, cast, exists, extract, false, func, literal, or_, select, text, union_all, update
from sqlalchemy.orm import aliased

from app.core.roles import ADMIN_LEVEL_VALUES, ROLE_LABELS
from app.db import models as m
from app.db.models import LEAD_STATUSES
from app.domain.stages import MEDICAL_STAGE, STAGES, STOP_EXITS, STOP_OUTCOMES, TICKET_STAGE, TOTAL_STAGES, VISA_STAGE
from app.services import change_feed, daily_work, report_pending, report_stage_pending
from app.services.agency_display import agency_display_expression
from app.services.daily_work import DECLINE_CLOSURES, WORKABLE, _parked, agency_today, day_bounds
from app.services.parallel_reads import parallel_reads

MAX_DAYS = 366
WEEKLY_AFTER_DAYS = 92          # a longer range is drawn one point per week
ALL_TIME_FLOOR = date(2000, 1, 1)
ALL_TIME_MONTHLY_AFTER_DAYS = 730   # "Total" spanning more than about two years is drawn one point per month
SUBMIT_ACTION = "Daily report submitted"
NOTE_MAX = 500
ROLE_NAMES = ROLE_LABELS   # what the export shows in its Role column: Admin, MD, Recruiter
BY_CLIENT_MAX = 50              # clients listed in `byClient`; the rest are rolled up as "Other clients"
HISTORY_EXPORT_MAX = 5000
STUCK_DAYS = 7                  # a candidate whose current stage has waited longer than this is "stuck" (Task report)
STALE_LEAD_DAYS = 3             # a lead nobody has contacted for longer than this is "aging" (Lead sheet report)
INSIGHT_LIST = 10               # rows of the "Longest waiting" and "Aging" lists
REASONS_MAX = 8                 # exit reasons listed, the rest are rolled up
# The figures a day-close snapshot holds (and the history shows).
SNAPSHOT_KEYS = ("forwarded", "prescreened", "shortlisted", "interviews", "interviewsOnline", "offers", "visas", "travelled",
                 "leadsContacted")
CLOSED = "('converted','not_interested','invalid','wrong_number')"   # same set as lead_metrics.CLOSED

# Stage figures: key -> (stage number, outcomes that count; None = every completion).
STAGE_RULES: dict[str, tuple[int, tuple[str, ...] | None]] = {
    "prescreened": (1, None),
    "forwarded": (2, ("Forwarded", "Completed manually")),
    "shortlisted": (3, ("Scheduled", "Completed manually")),
    "interviews": (4, ("Selected", "Rejected")),
    "offers": (5, ("Agreed", "Declined")),
    "visas": (VISA_STAGE, ("Arrived", "Completed manually")),
    "travelled": (TICKET_STAGE, ("Booked",)),
}

# The outcomes that end a placement at each stage: the stopping exits plus the older negative answers (as application_form.FAILED_OUTCOMES).
STOPPED_OUTCOMES: dict[int, set[str]] = {
    no: set(outcomes) | {1: {"Failed"}, 2: {"Not forwarded"}, 4: {"Rejected"}, 5: {"Declined", "Not received"}, MEDICAL_STAGE: {"Unfit"}}.get(no, set())
    for no, outcomes in STOP_OUTCOMES.items()
}

COHORT_GROUPS = ("Completed", "Pending", "Declined", "Rejected", "Other")
# Only known advancing results count as completed. Advance/PCC pending are recorded
# completions that move the workflow on, unlike a placement still awaiting the stage.
ADVANCING_RESULTS = {
    1: ("Passed", "Completed manually"), 2: ("Forwarded", "Completed manually"),
    3: ("Scheduled", "Completed manually"), 4: ("Selected",), 5: ("Agreed", "Obtained"),
    6: ("Collected", "Advance pending", "Completed manually"), 7: ("Collected", "Completed manually"),
    8: ("Fit",), 9: ("Received", "PCC pending", "Completed manually"), 10: ("Arrived", "Completed manually"),
    11: ("Obtained", "Completed manually"), 12: ("Stamped", "Completed manually"), 13: ("Booked",),
}
DECLINED_REASONS = {reason.value for reason in DECLINE_CLOSURES}
REJECTED_REASONS = ({reason for exits in STOP_EXITS.values() for reason, _, _ in exits.values()}
                    | {"resume_not_received", "offer_not_received", "medical_unfit"}) - DECLINED_REASONS


def _record_group(number, outcome, reason):
    exits = {label: closure for closure, _, label in STOP_EXITS[number].values()}
    declined = {"Declined"} | {label for label, closure in exits.items() if closure in DECLINED_REASONS}
    rejected = {"Rejected"} | (STOPPED_OUTCOMES[number] - declined - {"Not forwarded"})
    return case(
        (outcome.in_(sorted(declined)), "Declined"), (outcome.in_(sorted(rejected)), "Rejected"),
        (and_(outcome == "Not forwarded", reason == "not_interested"), "Declined"),
        (and_(outcome == "Not forwarded", reason == "resume_not_received"), "Rejected"),
        (outcome.in_(ADVANCING_RESULTS[number]), "Completed"), else_="Other")


# Business order of the screen (leads first, as the client asked); the funnel runs in STAGE order instead.
METRICS: tuple[tuple[str, str, str], ...] = (
    ("leadsContacted", "Leads contacted",
     "Distinct leads from the lead sheet that the person called or whose status they changed in the period. "
     "A lead two people worked counts once for each."),
    ("prescreened", "Resumes prescreened",
     "Candidates whose Prescreening stage was completed in the period, passed or failed, counted on the day it was "
     "completed and for the person who completed it."),
    ("forwarded", "Resumes forwarded to clients",
     "Candidates whose Forwarded to client stage was completed as forwarded in the period. 'Not forwarded' is not counted."),
    ("shortlisted", "Workers shortlisted by clients",
     "Candidates for whom an interview was scheduled by the client in the period (Interview scheduling stage completed). "
     "'Interview not possible' is not counted."),
    ("interviews", "Interviews conducted",
     "Interviews conducted: Interview result recorded as Selected or Rejected in the period. How many of them were held "
     "online (the mode chosen when the interview was scheduled) is shown beside it."),
    ("offers", "Offer letters received",
     "Offer letter stage recorded as Agreed or Declined in the period (a letter was received). 'Not received' is not counted."),
    ("visas", "Visas received",
     "Visa stage completed as arrived in the period. 'Visa rejected' is not counted."),
    ("travelled", "Workers travelled",
     "Air ticket stage completed in the period, which marks the candidate as travelled and gives the Traveller ID. "
     "'Not travelling' is not counted."),
)
METRIC_KEYS = tuple(key for key, _label, _definition in METRICS)
LABELS = {key: label for key, label, _definition in METRICS}
# The seven columns of the By client table, in the screen's order (frontend DAILY_ORDER). `interviewsOnline` is the online share of
# the interviews, counted beside the metrics (it is not a METRICS key). A client's Total is the sum of exactly these columns.
CLIENT_COLUMNS = ("forwarded", "prescreened", "shortlisted", "interviewsOnline", "offers", "visas", "travelled")
CLIENT_COLUMN_LABELS = {"interviewsOnline": "Online interviews"}


def client_total(metrics: dict, interviews_online: int) -> int:
    """The Total of a By client row: the sum of the figures the table shows (not every metric: interviews conducted is not a column)."""
    return sum(int(interviews_online if key == "interviewsOnline" else metrics.get(key, 0)) for key in CLIENT_COLUMNS)


FUNNEL_ORDER = ("prescreened", "forwarded", "shortlisted", "interviews", "offers", "visas", "travelled")

OUTCOME_LABELS = {
    "interested": "Interested", "callback": "Call back", "answered": "Spoke, no decision yet", "noAnswer": "No answer",
    "notInterested": "Not interested", "wrongNumber": "Wrong number", "notReachable": "Not reachable",
}
NOT_CONTACTED = "Not contacted in this period"
# The real lead status enum (models.LEAD_STATUSES) with the Lead sheet's own labels (lead_sheet.STATUS_LABELS).
LEAD_STATUS_ORDER = LEAD_STATUSES
LEAD_STATUS_LABELS = {
    "new": "Not contacted", "contacted": "Contacted", "interested": "Interested", "resume_requested": "Resume requested",
    "resume_received": "Resume received", "converted": "Converted", "not_interested": "Not interested",
    "invalid": "Not reachable", "wrong_number": "Wrong number",
}
# Pipeline right now: stage 0 is a candidate who is workable but not on an order yet; 1..13 are the stage definitions.
STAGE_NOW_KEYS = {0: ("unmapped", "Not on an order yet"), **{s.no: (s.key, s.title) for s in STAGES}}
_INTERESTED = {"interested", "resume_requested", "resume_received", "converted"}


# ------------------------------------------------------------------ the period

@dataclass(frozen=True)
class Period:
    first: date
    last: date
    prev_first: date
    prev_last: date
    start: datetime       # UTC instant the first day starts (agency time)
    end: datetime         # UTC instant the day after the last day starts
    prev_start: datetime
    # The previous period counts only up to here. A period that is still running ("today so far") is compared with the SAME
    # elapsed time of the previous one (today 00:00-now against yesterday 00:00-the same clock time); a finished period with
    # the whole previous one, so prev_until == start then.
    prev_until: datetime = None
    partial: bool = False
    all_time: bool = False   # "Total": from the earliest record to today, no previous period to compare with

    @property
    def days(self) -> int:
        return (self.last - self.first).days + 1

    @property
    def unit(self) -> str:
        if self.all_time:   # a long history is drawn by month, a short one by week
            return "month" if self.days > ALL_TIME_MONTHLY_AFTER_DAYS else "week"
        return "week" if self.days > WEEKLY_AFTER_DAYS else "day"

    def buckets(self) -> list[date]:
        if self.unit == "day":
            return [self.first + timedelta(days=i) for i in range(self.days)]
        if self.unit == "month":
            out, day = [], self.first.replace(day=1)
            while day <= self.last:
                out.append(day)
                day = (day.replace(day=28) + timedelta(days=4)).replace(day=1)
            return out
        out, day = [], self.first - timedelta(days=self.first.weekday())
        while day <= self.last:
            out.append(day)
            day += timedelta(days=7)
        return out


def resolve_period(from_date: date | None, to_date: date | None, now: datetime, zone: str, *, all_time: bool = False,
                   since: date | None = None) -> Period:
    """The chosen range; with `all_time` from/to are ignored: `since` (the earliest record, else the 2000 floor) to today, no
    366-day cap, and no previous period (its window is empty), so the queries simply have no useful lower bound."""
    today = agency_today(now, zone)
    if all_time:
        first = min(max(since or ALL_TIME_FLOOR, ALL_TIME_FLOOR), today)
        start, end = day_bounds(first, zone)[0], day_bounds(today, zone)[1]
        return Period(first, today, None, None, start, end, start, prev_until=start, partial=False, all_time=True)
    first, last = from_date or today, to_date or today
    if first > last:
        raise HTTPException(422, "The start date must be on or before the end date.")
    if first.year < 2000:
        raise HTTPException(422, "Choose a start date from the year 2000 onwards.")
    days = (last - first).days + 1
    if days > MAX_DAYS:
        raise HTTPException(422, f"Choose a period of at most {MAX_DAYS} days.")
    prev_last, prev_first = first - timedelta(days=1), first - timedelta(days=days)
    start, end, prev_start = day_bounds(first, zone)[0], day_bounds(last, zone)[1], day_bounds(prev_first, zone)[0]
    now = now.astimezone(timezone.utc)
    partial = start <= now < end
    return Period(first, last, prev_first, prev_last, start, end, prev_start,
                  prev_until=min(start, prev_start + (now - start)) if partial else start, partial=partial)


def _percent_change(value: int, previous: int):
    return round((value - previous) / previous * 100, 1) if previous else None


# ------------------------------------------------------------------ reads (each one statement)

def _clean(stage):
    return or_(stage.reopened_reason.is_(None), stage.reopened_reason == "")


def _rule(stage, key):
    number, outcomes = STAGE_RULES[key]
    cond = stage.stage == number
    return and_(cond, stage.outcome.in_(outcomes)) if outcomes else cond


def _metric_case(stage):
    return case(*[(_rule(stage, key), key) for key in STAGE_RULES])


def _interview_mode(stage):
    """How the interview was held: the mode recorded on the same placement's (latest, never reopened) scheduling stage."""
    s3 = aliased(m.ApplicationStage)
    return (select(s3.data["mode"].as_string()).where(s3.application_id == stage.application_id, s3.stage == 3, _clean(s3))
            .order_by(s3.attempt.desc()).limit(1).correlate(stage).scalar_subquery())


def _stage_filters(stage, p: Period, start, staff_id, client_id, only: str | None = None):
    """The rows that count (for one metric when `only` is given): completed in [start, end), never reopened, with a person to credit."""
    who = func.coalesce(stage.completed_by, stage.owner_id)
    conditions = [stage.completed_at >= start, stage.completed_at < p.end, _clean(stage), who.is_not(None),
                  stage.stage.in_([number for number, _ in STAGE_RULES.values()]),
                  _rule(stage, only) if only else _metric_case(stage).is_not(None)]
    if start < p.start and p.prev_until < p.start:   # a running period: the previous one only up to the same elapsed time
        conditions.append(or_(stage.completed_at < p.prev_until, stage.completed_at >= p.start))
    if staff_id:
        conditions.append(who == staff_id)
    if client_id:
        conditions.append(stage.application_id.in_(
            select(m.Application.id).join(m.Order, m.Order.id == m.Application.order_id).where(m.Order.company_id == client_id)))
    return who, conditions


def read_stages(session, p: Period, zone: str, staff_id: str | None, client_id: str | None) -> list:
    """(person, metric, in the period?, bucket day or None, count, online interviews) over the period and the one before it."""
    AS = m.ApplicationStage
    who, conditions = _stage_filters(AS, p, p.prev_start, staff_id, client_id)
    in_cur = AS.completed_at >= p.start
    online = case((AS.stage == 4, func.coalesce(_interview_mode(AS) == "online", False)), else_=False)
    bucket = case((in_cur, cast(func.date_trunc(p.unit, func.timezone(zone, AS.completed_at)), Date)))
    A, O = m.Application, m.Order
    inner = (select(who.label("uid"), _metric_case(AS).label("metric"), in_cur.label("cur"), bucket.label("bucket"),
                    online.label("online"), O.company_id.label("company"))
             .select_from(AS).join(A, A.id == AS.application_id).join(O, O.id == A.order_id).where(*conditions).cte("s"))
    # One statement, two groupings of the same rows: per person / metric / day, and per client / metric (the period only).
    per_person = (select(literal("main").label("kind"), inner.c.uid, inner.c.metric, inner.c.cur, inner.c.bucket,
                         cast(None, String).label("company"), cast(None, String).label("cname"),
                         func.count().label("n"), func.count().filter(inner.c.online).label("n_online"))
                  .group_by(inner.c.uid, inner.c.metric, inner.c.cur, inner.c.bucket))
    per_client = (select(literal("client"), cast(None, String), inner.c.metric, literal(True), cast(None, Date), inner.c.company,
                         m.Company.name, func.count(), func.count().filter(inner.c.online))
                  .select_from(inner).join(m.Company, m.Company.id == inner.c.company).where(inner.c.cur.is_(True))
                  .group_by(inner.c.company, m.Company.name, inner.c.metric))
    return session.execute(union_all(per_person, per_client)).all()


# A candidate who says no at the initial call (declined) or is rejected there ends their prescreening without any stage record (they may not even be on
# a job yet), so the audit entry of that call is the event the reports count: what was done, by whom, when. Counted as the Prescreening stage completed and
# stopped, for the person who recorded the call, once per candidate and answer in the period.
CALL_STOP_ACTION = "Recorded initial call"
CALL_STOP_LABELS = {"no": "Not interested at the initial call", "rejected": "Rejected at the initial call"}


def _call_stop_conditions(p: Period, start, staff_id: str | None) -> list:
    AE = m.AuditEntry
    conditions = [AE.action == CALL_STOP_ACTION, AE.entity_type == "candidate", AE.entity_id.is_not(None), AE.actor_id.is_not(None),
                  AE.meta["called"].as_string() == "true", AE.meta["on_order"].as_string() == "false",
                  AE.meta["interested"].as_string().in_(sorted(CALL_STOP_LABELS)), AE.at >= start, AE.at < p.end]
    if start < p.start and p.prev_until < p.start:   # a running period: the previous one only up to the same elapsed time
        conditions.append(or_(AE.at < p.prev_until, AE.at >= p.start))
    if staff_id:
        conditions.append(AE.actor_id == staff_id)
    return conditions


def _call_stop_label():
    return case((m.AuditEntry.meta["interested"].as_string() == "rejected", literal(CALL_STOP_LABELS["rejected"])), else_=literal(CALL_STOP_LABELS["no"]))


def read_stage_flow(session, p: Period, staff_id: str | None, client_id: str | None) -> list:
    """(stage, credited person, stop outcome or None, in the period?, records) per stage, person and kind: the stage records completed in the period
    and in the previous one (never reopened, with a person to credit, filtered like the figures), the stopping ones carrying their outcome (the stage's own
    stopping outcomes, which end the placement). One statement: the progress of the Daily report (how many were prescreened, forwarded ... up to the air
    ticket), the exits and why, and the same for the previous period (a running period is compared up to the same elapsed time)."""
    AS = m.ApplicationStage
    who = func.coalesce(AS.completed_by, AS.owner_id)
    conditions = [AS.completed_at >= p.prev_start, AS.completed_at < p.end, _clean(AS), who.is_not(None), AS.outcome != "Unfit: reapplying"]
    if p.prev_until < p.start:   # a running period: the previous one only up to the same elapsed time
        conditions.append(or_(AS.completed_at < p.prev_until, AS.completed_at >= p.start))
    if staff_id:
        conditions.append(who == staff_id)
    if client_id:
        conditions.append(AS.application_id.in_(
            select(m.Application.id).join(m.Order, m.Order.id == m.Application.order_id).where(m.Order.company_id == client_id)))
    stopped = case(*[(and_(AS.stage == no, AS.outcome.in_(sorted(outcomes))), AS.outcome) for no, outcomes in STOPPED_OUTCOMES.items() if outcomes])
    cur = AS.completed_at >= p.start
    stage_part = select(AS.stage, who, stopped, cur, func.count()).where(*conditions).group_by(AS.stage, who, stopped, cur)
    if client_id:   # a call has no client: a client filter leaves the call stops out
        return session.execute(stage_part).all()
    AE = m.AuditEntry
    call_label = _call_stop_label()
    call_cur = AE.at >= p.start
    call_part = (select(literal(1), AE.actor_id, call_label, call_cur, func.count(func.distinct(AE.entity_id)))
                 .where(*_call_stop_conditions(p, p.prev_start, staff_id)).group_by(AE.actor_id, call_label, call_cur))
    return session.execute(union_all(stage_part, call_part)).all()


_ACTIVITY = f"""
  SELECT a.id, a.user_id AS uid, a.lead_id, a.created_at, a.kind, a.meta
  FROM crm_lead_activities a
  WHERE a.kind IN ('call', 'status') AND a.user_id IS NOT NULL
    AND a.created_at >= :prev_start AND a.created_at < :end
    AND (a.created_at < :prev_until OR a.created_at >= :cur_start)
    AND (CAST(:staff AS varchar) IS NULL OR a.user_id = CAST(:staff AS varchar))"""

# When a lead was handed to its recruiter: `assigned_at` is written by every assignment (a manual one, the spread, an import with an
# owner) and cleared when a lead is taken back; an owned lead without it falls back to the day it was stored. Only the LATEST
# assignment is kept (a reassignment overwrites it), so a lead counts for the period of its current owner's assignment.
AT = "COALESCE(l.assigned_at, l.created_at)"

# The recruiter matrix omits Admin and MD. NULL owners still belong to its aging list.
_HIDDEN_LEAD_ROLES = ", ".join(f"'{role}'" for role in sorted(ADMIN_LEVEL_VALUES))
_VISIBLE_AGING_OWNER = f"NOT EXISTS (SELECT 1 FROM auth_users u WHERE u.id = l.owner_id AND u.role IN ({_HIDDEN_LEAD_ROLES}))"

_LEADS_SQL = text(f"""
WITH act AS ({_ACTIVITY})
SELECT 'series' AS part, uid, CAST(date_trunc(CAST(:unit AS text), timezone(CAST(:tz AS text), created_at)) AS date) AS day,
       CAST(NULL AS text) AS key, CAST(NULL AS boolean) AS flag, count(DISTINCT lead_id) AS n
  FROM act WHERE created_at >= :cur_start GROUP BY 2, 3
UNION ALL
SELECT 'total', uid, CAST(NULL AS date), CAST(NULL AS text), created_at >= :cur_start, count(DISTINCT lead_id)
  FROM act GROUP BY 2, 5
UNION ALL
SELECT 'final', f.uid, CAST(NULL AS date), f.raw, f.follow, count(*) FROM (
  SELECT DISTINCT ON (a.uid, a.lead_id) a.uid,
         CASE WHEN a.kind = 'call' THEN a.meta ->> 'outcome' WHEN a.meta ->> 'attempt' = 'true' THEN 'no_answer' ELSE a.meta ->> 'to' END AS raw,
         (l.next_follow_up_at IS NOT NULL AND l.status NOT IN {CLOSED}) AS follow
    FROM act a JOIN crm_leads l ON l.id = a.lead_id
   WHERE a.created_at >= :cur_start
   ORDER BY a.uid, a.lead_id, a.created_at DESC, a.id DESC) f
  GROUP BY 2, 4, 5
UNION ALL
SELECT 'pool', l.owner_id, CAST(NULL AS date), CAST(NULL AS text),
       NOT EXISTS (SELECT 1 FROM act x WHERE x.lead_id = l.id AND x.uid = l.owner_id AND x.created_at >= :cur_start), count(*)
  FROM crm_leads l
 WHERE l.owner_id IS NOT NULL AND (CAST(:staff AS varchar) IS NULL OR l.owner_id = CAST(:staff AS varchar))
   AND (l.assigned_at IS NULL OR l.assigned_at < :end)
   AND (l.status NOT IN {CLOSED}
        OR EXISTS (SELECT 1 FROM act x WHERE x.lead_id = l.id AND x.uid = l.owner_id AND x.created_at >= :cur_start))
 GROUP BY 2, 5
UNION ALL
SELECT 'callbacks', l.owner_id, CAST(NULL AS date), CAST(NULL AS text), CAST(NULL AS boolean), count(*)
  FROM crm_leads l
 WHERE l.owner_id IS NOT NULL AND (CAST(:staff AS varchar) IS NULL OR l.owner_id = CAST(:staff AS varchar))
   AND l.next_follow_up_at <= :now AND l.status NOT IN {CLOSED}
 GROUP BY 2
UNION ALL
SELECT 'resumes', a.user_id, CAST(NULL AS date), CAST(NULL AS text), CAST(NULL AS boolean), count(DISTINCT a.lead_id)
  FROM crm_lead_activities a
 WHERE a.kind = 'resume' AND a.user_id IS NOT NULL AND a.created_at >= :cur_start AND a.created_at < :end
   AND (CAST(:staff AS varchar) IS NULL OR a.user_id = CAST(:staff AS varchar))
 GROUP BY 2
UNION ALL
SELECT 'status', CAST(NULL AS varchar), CAST(NULL AS date), l.status, CAST(NULL AS boolean), count(*)
  FROM crm_leads l
 WHERE CAST(:staff AS varchar) IS NULL OR l.owner_id = CAST(:staff AS varchar)
 GROUP BY 4
UNION ALL
SELECT 'owned', l.owner_id, CAST(NULL AS date), CAST(NULL AS text),
       NOT EXISTS (SELECT 1 FROM act x WHERE x.lead_id = l.id AND x.uid = l.owner_id AND x.created_at >= :cur_start), count(*)
  FROM crm_leads l
 WHERE l.owner_id IS NOT NULL AND (CAST(:staff AS varchar) IS NULL OR l.owner_id = CAST(:staff AS varchar))
 GROUP BY 2, 5
UNION ALL
SELECT 'assigned_p', l.owner_id, CAST(NULL AS date), CAST(NULL AS text), {AT} >= :cur_start, count(*)
  FROM crm_leads l
 WHERE l.owner_id IS NOT NULL AND (CAST(:staff AS varchar) IS NULL OR l.owner_id = CAST(:staff AS varchar))
   AND (({AT} >= :cur_start AND {AT} < :end) OR ({AT} >= :prev_start AND {AT} < :prev_until))
 GROUP BY 2, 5
UNION ALL
SELECT 'notcontacted_p', l.owner_id, CAST(NULL AS date), CAST(NULL AS text), CAST(NULL AS boolean), count(*)
  FROM crm_leads l
 WHERE l.owner_id IS NOT NULL AND (CAST(:staff AS varchar) IS NULL OR l.owner_id = CAST(:staff AS varchar))
   AND {AT} >= :cur_start AND {AT} < :end
   AND NOT EXISTS (SELECT 1 FROM crm_lead_activities x WHERE x.lead_id = l.id AND x.user_id = l.owner_id
                      AND x.kind IN ('call', 'status') AND x.created_at >= {AT})
 GROUP BY 2
UNION ALL
SELECT 'backlog', l.owner_id, CAST(NULL AS date), CAST(NULL AS text), CAST(NULL AS boolean), count(*)
  FROM crm_leads l
 WHERE l.owner_id IS NOT NULL AND (CAST(:staff AS varchar) IS NULL OR l.owner_id = CAST(:staff AS varchar))
   AND l.status = 'new' AND l.call_count = 0
 GROUP BY 2
UNION ALL
SELECT 'unowned', CAST(NULL AS varchar), CAST(NULL AS date), 'total', CAST(NULL AS boolean), count(*)
  FROM crm_leads l WHERE l.owner_id IS NULL AND CAST(:staff AS varchar) IS NULL
UNION ALL
SELECT 'unowned', CAST(NULL AS varchar), CAST(NULL AS date), 'never', CAST(NULL AS boolean), count(*)
  FROM crm_leads l WHERE l.owner_id IS NULL AND l.status = 'new' AND l.call_count = 0 AND CAST(:staff AS varchar) IS NULL
UNION ALL
SELECT 'unowned', CAST(NULL AS varchar), CAST(NULL AS date), 'new', CAST(NULL AS boolean), count(*)
  FROM crm_leads l WHERE l.owner_id IS NULL AND l.created_at >= :cur_start AND l.created_at < :end AND CAST(:staff AS varchar) IS NULL
UNION ALL
SELECT 'status_by', l.owner_id, CAST(NULL AS date), l.status || '|' || COALESCE(l.status_label, ''), CAST(NULL AS boolean), count(*)
  FROM crm_leads l
 WHERE CAST(:staff AS varchar) IS NULL OR l.owner_id = CAST(:staff AS varchar)
 GROUP BY l.owner_id, l.status, l.status_label
UNION ALL
SELECT 'new_p', CAST(NULL AS varchar), CAST(NULL AS date), CAST(NULL AS text), l.created_at >= :cur_start, count(*)
  FROM crm_leads l
 WHERE (CAST(:staff AS varchar) IS NULL OR l.owner_id = CAST(:staff AS varchar))
   AND ((l.created_at >= :cur_start AND l.created_at < :end) OR (l.created_at >= :prev_start AND l.created_at < :prev_until))
 GROUP BY 5
UNION ALL
SELECT 'final_prev', f.uid, CAST(NULL AS date), f.raw, CAST(NULL AS boolean), count(*) FROM (
  SELECT DISTINCT ON (a.uid, a.lead_id) a.uid,
         CASE WHEN a.kind = 'call' THEN a.meta ->> 'outcome' WHEN a.meta ->> 'attempt' = 'true' THEN 'no_answer' ELSE a.meta ->> 'to' END AS raw
    FROM act a
   WHERE a.created_at < :cur_start
   ORDER BY a.uid, a.lead_id, a.created_at DESC, a.id DESC) f
  GROUP BY 2, 4
UNION ALL
SELECT 'stale', l.owner_id, CAST(NULL AS date), CAST(NULL AS text), CAST(NULL AS boolean), count(*)
  FROM crm_leads l
 WHERE l.status = 'new' AND l.call_count = 0 AND {AT} < :stale_before
   AND (CAST(:staff AS varchar) IS NULL OR l.owner_id = CAST(:staff AS varchar))
 GROUP BY 2
UNION ALL
(SELECT 'aging', l.owner_id, CAST(timezone(CAST(:tz AS text), {AT}) AS date), l.id || chr(31) || COALESCE(l.name, ''), CAST(NULL AS boolean),
        CAST(floor(extract(epoch FROM (CAST(:now AS timestamptz) - {AT})) / 86400) AS bigint)
   FROM crm_leads l
  WHERE l.status = 'new' AND l.call_count = 0 AND {AT} < :stale_before
    AND (CAST(:staff AS varchar) IS NULL OR l.owner_id = CAST(:staff AS varchar))
    AND {_VISIBLE_AGING_OWNER}
  ORDER BY {AT} ASC, l.id
  LIMIT {INSIGHT_LIST})
""")


def read_leads(session, p: Period, zone: str, staff_id: str | None, now: datetime) -> list:
    return session.execute(_LEADS_SQL, {"staff": staff_id, "unit": p.unit, "tz": zone, "prev_start": p.prev_start, "cur_start": p.start,
                                        "prev_until": p.prev_until, "end": p.end, "now": now,
                                        "stale_before": now - timedelta(days=STALE_LEAD_DAYS)}).all()


_TEMPLATE_FIRST = ("ringing", "no incoming calls", "not eligible")   # the built-in status templates, in the Lead sheet's order


def _count_status_by(status_by, status_names, uid, packed: str, n) -> None:
    """One grouped row of the status-per-owner part: `<built-in code>|<template name or empty>` -> the column key. A lead that holds a status
    template shows (and counts) under the template's name, like the Lead sheet's own Status cell; the others under their built-in code."""
    code, _, label = packed.partition("|")
    if label:
        key = "t:" + label.casefold()
        status_names.setdefault(key, label)
    else:
        key = code
    status_by[uid][key] += int(n)


def lead_status_matrix(status_by, status_names, listed_ids, include_unassigned: bool) -> dict:
    """`statusColumns` (the Lead sheet's nine statuses in its order, then the status templates that hold leads: Ringing, No incoming calls,
    Not eligible first) and `byStatusPerStaff` (every listed person's leads by that column, plus the row 'unassigned' for leads nobody owns).
    Every lead is in exactly one column, so a row adds up to the person's `leads.assigned` and the rows to leadSheet.totalLeads."""
    templates = sorted({key for rows in status_by.values() for key in rows if key.startswith("t:")},
                       key=lambda key: (_TEMPLATE_FIRST.index(key[2:]) if key[2:] in _TEMPLATE_FIRST else len(_TEMPLATE_FIRST), key))
    columns = [{"key": key, "label": LEAD_STATUS_LABELS[key], "template": False} for key in LEAD_STATUS_ORDER]
    columns += [{"key": key, "label": status_names[key], "template": True} for key in templates]
    per_staff = [{"id": uid, "counts": {c["key"]: int(status_by.get(uid, {}).get(c["key"], 0)) for c in columns}} for uid in listed_ids]
    if include_unassigned:
        per_staff.append({"id": "unassigned", "counts": {c["key"]: int(status_by.get(None, {}).get(c["key"], 0)) for c in columns}})
    return {"statusColumns": columns, "byStatusPerStaff": per_staff}


def read_tasks(session, p: Period, staff_id: str | None, now: datetime) -> list:
    """(owner, done in the period, open now, open and past due) from workflow_tasks: initial calls, stage tasks and re-medicals.
    Done is credited to the task's owner (a task has no separate completer column); personal to-dos have no completion time."""
    T = m.Task
    is_open = and_(T.completed_at.is_(None), T.cancelled_at.is_(None))
    query = (select(T.owner_id, func.count().filter(and_(T.completed_at >= p.start, T.completed_at < p.end)),
                    func.count().filter(is_open), func.count().filter(and_(is_open, T.due_at < now)))
             .where(or_(and_(T.completed_at >= p.start, T.completed_at < p.end), is_open)).group_by(T.owner_id))
    if staff_id:
        query = query.where(T.owner_id == staff_id)
    return session.execute(query).all()


def _entered_stage():
    """When the placement reached the stage it is at: its latest completed (never reopened) stage record, else the day it was mapped."""
    AS = aliased(m.ApplicationStage)
    last = select(func.max(AS.completed_at)).where(AS.application_id == m.Application.id, _clean(AS)).correlate(m.Application).scalar_subquery()
    return func.coalesce(last, m.Application.created_at)


def stage_now_union(staff_id: str | None, now: datetime, task_apps=None):
    """Rows for every candidate CURRENTLY at a stage, as one UNION query, in ONE shape (kind, owner, stage, n, stuck, days, candidate, name, since):
    'agg' = (owner, stage) groups with the candidates there, those waiting longer than STUCK_DAYS and the days they have waited together; 'top' = the
    INSIGHT_LIST candidates who have waited longest (Administrator-owned ones left out). Stage 1-13: the current stage of each ACTIVE application.
    Stage 0 ('Not on an order yet'): workable candidates (new / in process / needs review, the Daily work list's WORKABLE) with no active application that
    are not parked after their own decline (daily_work._parked): no waiting time is kept for them. The owner is the candidate's recruiter (Daily work's
    definition: Candidate.owner_id), else the application's own recorded recruiter."""
    A, C = m.Application, m.Candidate
    owner = func.coalesce(C.owner_id, A.owner_id)
    since = _entered_stage()
    days = extract("epoch", literal(now, DateTime(timezone=True)) - since) / 86400.0
    none_text = lambda name: cast(None, String).label(name)   # noqa: E731
    placed = (select(literal("agg").label("kind"), owner.label("owner"), A.current_stage.label("stage"), func.count().label("n"),
                     func.count().filter(days > STUCK_DAYS).label("stuck"), func.coalesce(func.sum(days), 0.0).label("days"),
                     none_text("cid"), none_text("cname"), cast(None, DateTime(timezone=True)).label("since"))
              .select_from(A).join(C, C.id == A.candidate_id).where(A.status == m.ApplicationStatus.active).group_by(owner, A.current_stage))
    unmapped = (select(literal("agg"), C.owner_id, literal(0), func.count(), literal(0), literal(0.0), none_text("cid"), none_text("cname"),
                       cast(None, DateTime(timezone=True)))
                .where(C.owner_id.is_not(None), C.status.in_(WORKABLE),
                       ~exists().where(A.candidate_id == C.id, A.status == m.ApplicationStatus.active).correlate(C), ~_parked())
                .group_by(C.owner_id))
    if staff_id:
        placed, unmapped = placed.where(owner == staff_id), unmapped.where(C.owner_id == staff_id)
    admins = select(m.User.id).where(m.User.role == m.Role.admin)
    longest = (select(literal("top").label("kind"), owner.label("owner"), A.current_stage.label("stage"), literal(1).label("n"), literal(0).label("stuck"),
                      days.label("days"), C.id.label("cid"), C.name.label("cname"), since.label("since"))
               .select_from(A).join(C, C.id == A.candidate_id).where(A.status == m.ApplicationStatus.active, or_(owner.is_(None), owner.not_in(admins))))
    if staff_id:
        longest = longest.where(owner == staff_id)
    if task_apps is not None:
        placed = placed.where(A.id.in_(task_apps))
        longest = longest.where(A.id.in_(task_apps))
        unmapped = unmapped.where(false())
    longest = longest.order_by(since.asc(), A.id).limit(INSIGHT_LIST).subquery("top")
    return union_all(placed, unmapped, select(*longest.c))


def _task_call_stops(tasks, cutoff):
    """A dated initial-call decision for a currently off-order outcome, once per candidate."""
    t, c, a, h = tasks.c, m.Candidate, m.Application, m.AuditEntry
    off_order = and_(t.app.is_(None), t.status.in_(("Declined", "Rejected")))
    audited = (select(t.cid, h.at.label("at"), h.meta["interested"].astext.label("answer"),
                      h.meta["on_order"].astext.label("on_order"), literal(1).label("priority"), h.id.label("rid"))
               .select_from(tasks).join(h, h.entity_id == t.cid)
               .where(off_order, h.entity_type == "candidate", h.action == CALL_STOP_ACTION, h.at < cutoff,
                      h.meta["called"].astext == "true"))
    # Older candidates may have a timestamped call on the candidate only. Require
    # evidence that the call was off-order and never use the last profile edit as the call date.
    placed = select(a.id).where(a.candidate_id == c.id, a.created_at <= c.call_recorded_at,
                                or_(a.closed_at > c.call_recorded_at,
                                    and_(a.closed_at.is_(None), or_(a.status == m.ApplicationStatus.active,
                                                                    a.updated_at > c.call_recorded_at)))).correlate(c).exists()
    saved = (select(t.cid, c.call_recorded_at, c.call_interested, case((placed, "true"), else_="false"), literal(0), c.id)
             .select_from(tasks).join(c, c.id == t.cid)
             .where(off_order, c.call_called.is_(True), c.call_recorded_at < cutoff))
    events = union_all(audited, saved).subquery()
    e = events.c
    decision = select(events).distinct(e.cid).order_by(e.cid, e.at.desc(), e.priority.desc(), e.rid.desc()).subquery()
    last = decision.c
    return (select(t.cid, t.owner, t.app, t.order_id, literal(1), literal("call:") + last.rid, last.at,
                   case((last.answer == "no", CALL_STOP_LABELS["no"]), else_=CALL_STOP_LABELS["rejected"]), cast(None, String))
            .select_from(tasks).join(decision, last.cid == t.cid)
            .where(last.answer.in_(tuple(CALL_STOP_LABELS)), last.on_order == "false"))


def _task_attempts(tasks, cutoff):
    """Latest valid attempt on the displayed placement, chosen before filtering by report start."""
    t, stage = tasks.c, m.ApplicationStage
    latest = (select(t.cid, t.owner, t.app, t.order_id, stage.stage, stage.id.label("rid"),
                   stage.completed_at.label("at"), stage.outcome, stage.data["reason"].astext.label("reason"))
            .select_from(tasks).join(stage, stage.application_id == t.app)
            .where(stage.completed_at < cutoff, report_stage_pending.valid_at(stage, cutoff))
            .distinct(t.cid, stage.stage)
            .order_by(t.cid, stage.stage, stage.attempt.desc(), stage.completed_at.desc(), stage.id.desc()).cte("task_latest"))
    previous = latest.alias("previous_stage")
    stopped_before = select(previous.c.rid).where(previous.c.app == latest.c.app, previous.c.stage < latest.c.stage,
                                                   _task_stopped(previous.c)).correlate(latest).exists()
    return union_all(select(latest).where(~stopped_before), _task_call_stops(tasks, cutoff)).cte("task_attempts")


def _task_stopped(rows):
    return or_(rows.app.is_(None), *(and_(rows.stage == no, rows.outcome.in_(sorted(values)))
                 for no, values in STOPPED_OUTCOMES.items() if values))


def _task_done(attempts, start):
    r = attempts.c
    return select(attempts).where(r.at >= start, r.outcome != "Unfit: reapplying")


def read_stage_now(session, staff_id, now, p, client, zone):
    end = p.end
    pending = report_pending.placements(min(now + timedelta(microseconds=1), end), staff_id, client, STOPPED_OUTCOMES).c
    grouped = select(literal("pending"), pending.owner, pending.stage, func.count(), literal(0), literal(0.0),
                     cast(None, String), cast(None, String), cast(None, DateTime(timezone=True))).group_by(pending.owner, pending.stage)
    owners = daily_work.recruiter_ids(staff_id, include_admin=True).cte("task_owners")
    assigned = select(daily_work.all_task_candidates(select(owners.c.id), now, zone, client)).cte("task_members")
    live = stage_now_union(staff_id, now, select(assigned.c.app) if client else None)
    counts = (select(literal("assigned"), owners.c.id, literal(0), func.count(assigned.c.cid), literal(0), literal(0.0),
                     cast(None, String), cast(None, String), cast(None, DateTime(timezone=True)))
              .select_from(owners).outerjoin(assigned, assigned.c.owner == owners.c.id).group_by(owners.c.id))
    cutoff = min(now + timedelta(microseconds=1), end)
    attempts = _task_attempts(assigned, cutoff)
    done = _task_done(attempts, _task_start(p)).subquery().c
    work = select(literal("work"), done.owner, done.stage, func.count(), func.count().filter(_task_stopped(done)),
                  literal(0.0), cast(None, String), cast(None, String), cast(None, DateTime(timezone=True))).group_by(done.owner, done.stage)
    status = _task_stage_cohort(assigned, attempts, _task_start(p), cutoff).c
    stage_status = (select(literal("status:") + status.status, status.owner, status.stage, func.count(), literal(0),
                           literal(0.0), cast(None, String), cast(None, String), cast(None, DateTime(timezone=True)))
                    .group_by(status.owner, status.stage, status.status))
    return session.execute(union_all(select(*live.subquery().c), grouped, counts, work, stage_status)).all()


def read_users(session) -> list:
    return session.execute(select(m.User.id, m.User.name, m.User.role, m.User.active)
                           .order_by(func.lower(m.User.name), m.User.id)).all()


def read_clients(session, p: Period, staff_id: str | None) -> list:
    """Clients (employer companies) with any counted stage activity in the period: the choices of the client filter."""
    AS = m.ApplicationStage
    _who, conditions = _stage_filters(AS, p, p.start, staff_id, None)
    return session.execute(
        select(m.Company.id, m.Company.name).select_from(AS).join(m.Application, m.Application.id == AS.application_id)
        .join(m.Order, m.Order.id == m.Application.order_id).join(m.Company, m.Company.id == m.Order.company_id)
        .where(*conditions).group_by(m.Company.id, m.Company.name).order_by(func.lower(m.Company.name), m.Company.id)).all()


def read_submissions(session, day: date, zone: str, staff_id: str | None) -> list:
    """The day-close entries for one agency day. They are written that day or the next, so the time window keeps the scan small."""
    AE = m.AuditEntry
    start, end = day_bounds(day, zone)[0], day_bounds(day + timedelta(days=1), zone)[1]
    query = select(AE.id, AE.entity_id, AE.at, AE.meta).where(
        AE.action == SUBMIT_ACTION, AE.entity_type == "user", AE.at >= start, AE.at < end, AE.meta["date"].as_string() == day.isoformat())
    if staff_id:
        query = query.where(AE.entity_id == staff_id)
    return session.execute(query.order_by(AE.at, AE.id)).all()


# ------------------------------------------------------------------ the report

def classify(raw: str | None, follow_up: bool) -> str:
    """Which feedback group a lead's last call outcome / new status belongs to (see the module docstring)."""
    if raw in _INTERESTED:
        return "interested"
    if raw == "not_interested":
        return "notInterested"
    if raw == "wrong_number":
        return "wrongNumber"
    if raw == "invalid":
        return "notReachable"
    if follow_up:
        return "callback"
    return "noAnswer" if raw == "no_answer" else "answered"


# The stage's own stopping exits give the reason its words ("Rejected at interview", "Offer declined"); the older negative answers have these.
LEGACY_EXIT_LABELS = {"Not forwarded": "Not forwarded to the client", "Not received": "Offer letter not received", "Unfit": "Medically unfit"}
HIDDEN_ROLES = ADMIN_LEVEL_VALUES  # Admin and MD are owners in recruiter reports.


def exit_label(no: int, outcome: str) -> str:
    """Why a placement ended, for the 'Where candidates are lost' list: the stopping exit's label at that stage, else the outcome in words."""
    for _reason, label, written in STOP_EXITS.get(no, {}).values():
        if written == outcome:
            return label
    return LEGACY_EXIT_LABELS.get(outcome, outcome)


def _initials(name: str) -> str:
    return "".join(word[0] for word in (name or "").split()[:2]).upper() or "?"


def _is_staff(user) -> bool:
    return getattr(user.role, "value", user.role) == m.Role.staff.value


def build_report(db, viewer, from_date: date | None, to_date: date | None, staff: str | None, client: str | None, zone: str,
                 now: datetime, *, force_self: bool = False, all_time: bool = False) -> dict:
    """The whole answer of GET /api/reports/daily-work. A recruiter (or `force_self`) gets only their own numbers.
    `all_time` is the "Total" view: from the earliest record to today, nothing to compare with."""
    return _build(db, viewer, from_date, to_date, staff, client, zone, now, force_self, all_time)[0]


_EARLIEST_SQL = text("""
SELECT least(
  (SELECT min(s.completed_at) FROM crm_application_stages s
    WHERE CAST(:staff AS varchar) IS NULL OR coalesce(s.completed_by, s.owner_id) = CAST(:staff AS varchar)),
  (SELECT min(a.created_at) FROM crm_lead_activities a WHERE a.kind IN ('call', 'status')
    AND (CAST(:staff AS varchar) IS NULL OR a.user_id = CAST(:staff AS varchar))),
  (SELECT min(l.created_at) FROM crm_leads l WHERE CAST(:staff AS varchar) IS NULL OR l.owner_id = CAST(:staff AS varchar)))
""")


def _build(db, viewer, from_date, to_date, staff, client, zone, now, force_self, all_time=False):
    """(the report, the day's submission rows). The rows carry the entry ids the submit endpoint needs to update one."""
    now = now.astimezone(timezone.utc)
    staff = None if staff in (None, "", "all") else staff
    client = None if client in (None, "", "all") else client
    self_only = force_self or _is_staff(viewer)
    if self_only and staff not in (None, viewer.id):
        raise HTTPException(403, "You can only see your own report.")
    staff_id = viewer.id if self_only else staff
    if all_time:   # one small statement first: where the history starts (it decides the series' buckets), then the usual round
        earliest = db.execute(_EARLIEST_SQL, {"staff": staff_id}).scalar()
        p = resolve_period(None, None, now, zone, all_time=True,
                           since=earliest.astimezone(ZoneInfo(zone)).date() if earliest else None)
    else:
        p = resolve_period(from_date, to_date, now, zone)
    single = p.days == 1 and not all_time

    reads = {"stages": lambda s: read_stages(s, p, zone, staff_id, client), "leads": lambda s: read_leads(s, p, zone, staff_id, now)}
    if not self_only:
        reads["users"] = read_users
    if not force_self:
        if client:
            reads["clients"] = lambda s: read_clients(s, p, staff_id)
        reads["tasks"] = lambda s: read_tasks(s, p, staff_id, now)
        reads["stage_now"] = lambda s: read_stage_now(s, staff_id, now, p, client, zone)
    if not force_self:   # the day-close submit path asks for the person's own figures only: no stage-by-stage read for it
        reads["stage_flow"] = lambda s: read_stage_flow(s, p, staff_id, client)
    if single:
        reads["submissions"] = lambda s: read_submissions(s, p.first, zone, staff_id)
    raw = dict(zip(reads, parallel_reads(db, *reads.values())))

    # ---- stage figures: person -> metric -> count, the previous period and the series
    cur: dict[str, dict[str, int]] = defaultdict(lambda: defaultdict(int))
    online: dict[str, int] = defaultdict(int)
    previous: dict[str, int] = defaultdict(int)
    series: dict[str, dict[date, int]] = {key: defaultdict(int) for key in METRIC_KEYS}
    by_company: dict[str, dict] = {}
    for kind, uid, metric, in_period, bucket, company, cname, n, n_online in raw["stages"]:
        if kind == "client":
            entry = by_company.setdefault(company, {"name": cname, "metrics": defaultdict(int), "online": 0})
            entry["metrics"][metric] += n
            entry["online"] += n_online
            continue
        if in_period:
            cur[uid][metric] += n
            online[uid] += n_online
            series[metric][bucket] += n
        else:
            previous[metric] += n

    # ---- lead figures
    feedback: dict[str, dict[str, int]] = defaultdict(lambda: defaultdict(int))
    pool, untouched, callbacks, resumes = defaultdict(int), defaultdict(int), defaultdict(int), defaultdict(int)
    owned, owned_untouched, by_status = defaultdict(int), defaultdict(int), defaultdict(int)
    assigned_in, notc_in, backlog = defaultdict(int), defaultdict(int), defaultdict(int)
    prev_assigned = prev_new = new_in = 0
    unowned: dict[str, int] = {"total": 0, "never": 0, "new": 0}
    status_by: dict[str | None, dict[str, int]] = defaultdict(lambda: defaultdict(int))
    status_names: dict[str, str] = {}
    prev_feedback: dict[str | None, dict[str, int]] = defaultdict(lambda: defaultdict(int))
    stale_by: dict[str | None, int] = defaultdict(int)
    aging: list[tuple] = []
    for part, uid, day, key, flag, n in raw["leads"]:
        if part == "series":
            series["leadsContacted"][day] += n
        elif part == "total":
            if flag:
                cur[uid]["leadsContacted"] += n
            else:
                previous["leadsContacted"] += n
        elif part == "final":
            feedback[uid][classify(key, bool(flag))] += n
        elif part == "pool":
            pool[uid] += n
            untouched[uid] += n if flag else 0
        elif part == "callbacks":
            callbacks[uid] += n
        elif part == "resumes":
            resumes[uid] += n
        elif part == "owned":
            owned[uid] += n
            owned_untouched[uid] += n if flag else 0
        elif part == "status":
            by_status[key] += n
        elif part == "status_by":
            _count_status_by(status_by, status_names, uid, key, n)
        elif part == "assigned_p":
            if flag:
                assigned_in[uid] += n
            else:
                prev_assigned += n
        elif part == "notcontacted_p":
            notc_in[uid] += n
        elif part == "backlog":
            backlog[uid] += n
        elif part == "unowned":
            unowned[key] = int(n)
        elif part == "new_p":
            if flag:
                new_in += n
            else:
                prev_new += n
        elif part == "final_prev":
            prev_feedback[uid][classify(key, False)] += int(n)
        elif part == "stale":
            stale_by[uid] += int(n)
        elif part == "aging":
            aging.append((uid, day, key, int(n)))

    # ---- tasks and the pipeline right now
    task_rows = {uid: (int(done), int(pending), int(overdue)) for uid, done, pending, overdue in raw.get("tasks", [])}
    stage_counts: dict[str, dict[int, int]] = defaultdict(lambda: defaultdict(int))
    waiting_rows: dict[tuple, tuple[int, int, float]] = {}
    task_work = {}
    task_status = defaultdict(lambda: defaultdict(int))
    assigned_now = {}
    pending_groups = []
    longest_rows: list[tuple] = []
    for kind, uid, stage_no, n, stuck, days, cid, cname, since in raw.get("stage_now", []):
        if kind == "assigned":
            assigned_now[uid] = int(n)
        elif kind == "work":
            person = task_work.setdefault(uid, {"completed": {}, "stopped": {}})
            person["completed"][str(stage_no)] = int(n)
            person["stopped"][str(stage_no)] = int(stuck)
        elif kind.startswith("status:"):
            task_status[int(stage_no)][kind.split(":", 1)[1]] += int(n)
        elif kind == "pending":
            pending_groups.append((uid, int(stage_no), int(n)))
        elif kind == "top":
            longest_rows.append((uid, int(stage_no), cid, cname, since, float(days or 0)))
        elif uid is not None:
            stage_counts[uid][int(stage_no)] += int(n)
            waiting_rows[(uid, int(stage_no))] = (int(n), int(stuck), float(days or 0))

    # ---- who is listed
    if self_only:
        people = [(viewer.id, viewer.name, getattr(viewer.role, "value", viewer.role), True)]
    else:
        users = {u.id: u for u in raw["users"]}
        if staff and staff not in users:
            raise HTTPException(404, "Recruiter not found.")
        people = []
        # Anybody who did something, or still holds leads, open tasks or candidates, is listed (so the totals add up).
        holders = set(cur) | set(feedback) | set(owned) | {u for u, (done, pending, _o) in task_rows.items() if done or pending} | set(stage_counts)
        holders.update(uid for uid, n in assigned_now.items() if n)
        holders.update(uid for uid, _, _ in pending_groups)
        holders.update(who for _, who, _, in_period, _ in raw.get("stage_flow", []) if in_period and who)
        for u in raw["users"]:
            busy = u.id in holders
            if staff and u.id != staff:
                continue
            if staff or busy or (u.active and u.role == m.Role.staff):
                people.append((u.id, u.name, u.role.value, u.active))
        known = {pid for pid, *_ in people}
        for uid in holders:   # a figure always belongs to somebody listed, so the rows add up to the team
            if uid not in known:
                people.append((uid, "Unknown user", "staff", False))

    submissions: dict[str, tuple] = {}
    for _id, entity, at, meta in raw.get("submissions", []):
        submissions.setdefault(entity, (at, (meta or {}).get("note"), (meta or {}).get("figures")))

    rows = []
    for uid, name, role, active in people:
        figures = {key: int(cur.get(uid, {}).get(key, 0)) for key in METRIC_KEYS}
        mine = feedback.get(uid, {})
        contacted = figures["leadsContacted"]
        row = {
            "id": uid, "name": name, "role": role, "initials": _initials(name), "metrics": figures, "total": sum(figures.values()),
            "interviewsOnline": int(online.get(uid, 0)),
            "leadFeedback": {
                "contacted": contacted, "interested": mine.get("interested", 0), "notInterested": mine.get("notInterested", 0),
                "noAnswer": mine.get("noAnswer", 0), "wrongNumber": mine.get("wrongNumber", 0), "callback": mine.get("callback", 0),
                "other": mine.get("answered", 0) + mine.get("notReachable", 0),
            },
            "leads": {"assigned": owned.get(uid, 0), "contacted": contacted, "interested": mine.get("interested", 0),
                      "notInterested": mine.get("notInterested", 0), "noAnswer": mine.get("noAnswer", 0),
                      "wrongNumber": mine.get("wrongNumber", 0), "callback": mine.get("callback", 0),
                      "notContacted": owned_untouched.get(uid, 0), "assignedInPeriod": assigned_in.get(uid, 0),
                      "notContactedInPeriod": notc_in.get(uid, 0), "backlog": backlog.get(uid, 0),
                      "neverContacted": backlog.get(uid, 0)},   # the same rule and number as `backlog`
            "submitted": None, "submittedAt": None, "note": None, "idle": sum(figures.values()) == 0,
            "_active": active, "_resumes": resumes.get(uid, 0), "_pool": pool.get(uid, 0), "_untouched": untouched.get(uid, 0),
            "_callbacks": callbacks.get(uid, 0),
        }
        if "tasks" in raw:
            done, pending, overdue = task_rows.get(uid, (0, 0, 0))
            row["tasks"] = {"done": done, "pending": pending, "overdue": overdue}
        if single:
            found = submissions.get(uid)
            row["submitted"] = found is not None
            row["submittedAt"] = found[0].isoformat() if found else None
            row["note"] = found[1] if found else None
            if found and isinstance(found[2], dict):
                # What the person handed in, and whether the live numbers have moved since (any figure they submitted differs now).
                live = {**figures, "interviewsOnline": row["interviewsOnline"]}
                row["submittedFigures"] = {key: int(found[2].get(key, 0)) for key in SNAPSHOT_KEYS}
                row["changedSinceSubmit"] = any(live[key] != row["submittedFigures"][key] for key in SNAPSHOT_KEYS)
        row.setdefault("submittedFigures", None)
        row.setdefault("changedSinceSubmit", False)
        rows.append(row)
    rows.sort(key=lambda r: (-r["total"], r["name"].casefold(), r["id"]))

    # ---- team figures
    totals = {key: sum(r["metrics"][key] for r in rows) for key in METRIC_KEYS}
    prev_totals = {key: int(previous.get(key, 0)) for key in METRIC_KEYS}
    buckets = p.buckets()
    metrics = []
    for key, label, definition in METRICS:
        points = [{"date": day.isoformat(), "value": int(series[key].get(day, 0)),
                   **({"bucket": p.unit} if p.unit != "day" else {})} for day in buckets]
        metrics.append({"key": key, "label": label, "definition": definition, "value": totals[key],
                        "previous": None if p.all_time else prev_totals[key],
                        "changePct": None if p.all_time else _percent_change(totals[key], prev_totals[key]), "series": points})

    by_group: dict[str, int] = defaultdict(int)
    for r in rows:
        for group, n in feedback.get(r["id"], {}).items():
            by_group[group] += n
    not_contacted = sum(r["_untouched"] for r in rows)
    assigned = sum(r["_pool"] for r in rows)
    by_outcome = [{"key": key, "label": label, "count": by_group[key]} for key, label in OUTCOME_LABELS.items() if by_group.get(key)]
    by_outcome.append({"key": "notContacted", "label": NOT_CONTACTED, "count": not_contacted})
    contacted_total = totals["leadsContacted"]

    compliance = None
    if single and not self_only:
        expected = [r for r in rows if r["role"] == m.Role.staff.value and r["_active"]]
        compliance = {"expected": len(expected), "submitted": sum(1 for r in expected if r["submitted"]),
                      "missing": [{"id": r["id"], "name": r["name"]} for r in expected if not r["submitted"]]}

    # An unfiltered stage aggregate already includes every matching company, before the display cap.
    client_rows = raw.get("clients", [])
    if not client and not force_self:
        client_rows = sorted(((cid, entry["name"]) for cid, entry in by_company.items()),
                             key=lambda row: (row[1].lower(), row[0]))
    clients = [{"id": cid, "name": name} for cid, name in client_rows]
    by_client = []
    for cid, entry in by_company.items():
        figures_ = {key: int(entry["metrics"].get(key, 0)) for key in METRIC_KEYS if key != "leadsContacted"}
        by_client.append({"id": cid, "name": entry["name"], "metrics": figures_, "interviewsOnline": int(entry["online"]),
                          "total": client_total(figures_, int(entry["online"]))})
    by_client.sort(key=lambda r: (-r["total"], r["name"].casefold(), r["id"]))
    if len(by_client) > BY_CLIENT_MAX:
        rest, by_client = by_client[BY_CLIENT_MAX:], by_client[:BY_CLIENT_MAX]
        rolled = {key: sum(r["metrics"][key] for r in rest) for key in by_client[0]["metrics"]} if by_client else \
            {key: sum(r["metrics"][key] for r in rest) for key in rest[0]["metrics"]}
        rolled_online = sum(r["interviewsOnline"] for r in rest)
        by_client.append({"id": "other", "name": "Other clients", "metrics": rolled,
                          "interviewsOnline": rolled_online, "total": client_total(rolled, rolled_online)})
    listed = {r["id"] for r in rows}
    total_status = sum(by_status.values())
    owned_total = sum(owned.get(uid, 0) for uid in listed)
    lead_sheet = {
        "totalLeads": total_status, "assigned": owned_total, "unassigned": max(0, total_status - owned_total) if not staff_id else 0,
        "contacted": contacted_total, "notContacted": sum(owned_untouched.get(uid, 0) for uid in listed),
        # Period-aware numbers (the figures above are the sheet as it stands now): what was uploaded / handed out in the period,
        # how much of it nobody has worked yet, and the whole backlog of assigned leads never contacted.
        # Reconciles with the Lead sheet screen: neverContacted is its "Not contacted" card (status new and no call, EVERY lead,
        # assigned or not = lead_sheet.summary()["uncontacted"]); the leads nobody owns are `unassignedLeads` (`unassigned` stays the
        # plain count of every unowned lead). Always:
        #   totalLeads == sum(staff[].leads.assigned) + unassignedLeads.total
        #   neverContacted == sum(staff[].leads.neverContacted) + unassignedLeads.neverContacted
        "neverContacted": sum(backlog.get(uid, 0) for uid in listed) + unowned["never"],
        "unassignedLeads": {"total": unowned["total"], "neverContacted": unowned["never"], "newInPeriod": unowned["new"]},
        "newInPeriod": new_in, "assignedInPeriod": sum(assigned_in.get(uid, 0) for uid in listed),
        "notContactedInPeriod": sum(notc_in.get(uid, 0) for uid in listed), "backlog": sum(backlog.get(uid, 0) for uid in listed),
        "previous": None if p.all_time else {"assignedInPeriod": prev_assigned, "contacted": prev_totals["leadsContacted"],
                                             "newInPeriod": prev_new},
        "byStatus": [{"key": key, "label": LEAD_STATUS_LABELS[key], "count": by_status.get(key, 0)} for key in LEAD_STATUS_ORDER],
        **lead_status_matrix(status_by, status_names, [r["id"] for r in rows], include_unassigned=not staff_id),
    }
    team_tasks = None
    if "tasks" in raw:
        done = sum(r["tasks"]["done"] for r in rows)
        pending = sum(r["tasks"]["pending"] for r in rows)
        team_tasks = {"total": done + pending, "done": done, "pending": pending, "overdue": sum(r["tasks"]["overdue"] for r in rows)}
    stages = None
    if "stage_now" in raw:
        per_staff = []
        for r in rows:
            counts = {str(no): int(stage_counts.get(r["id"], {}).get(no, 0)) for no in range(0, TOTAL_STAGES + 1)}
            per_staff.append({"id": r["id"], "counts": counts, "total": sum(counts.values())})
        stages = {"totals": [{"no": no, "key": STAGE_NOW_KEYS[no][0], "label": STAGE_NOW_KEYS[no][1],
                              "count": sum(x["counts"][str(no)] for x in per_staff)} for no in range(0, TOTAL_STAGES + 1)],
                  "perStaff": per_staff}
    flow_reasons: dict[str, tuple[list, list]] = defaultdict(lambda: ([], []))
    flow: dict[int, tuple[int, int]] = {}
    flow_staff: dict[str, dict[str, dict[str, int]]] = {}
    flow_cur, flow_prev = {"done": defaultdict(int), "ended": defaultdict(int)}, {"done": defaultdict(int), "ended": defaultdict(int)}
    for no, who, outcome, in_period, n in raw.get("stage_flow", []):
        ended = n if outcome is not None else 0
        (flow_cur if in_period else flow_prev)["done"][who] += int(n)
        (flow_cur if in_period else flow_prev)["ended"][who] += int(ended)
        if outcome is not None:
            label = exit_label(no, outcome)
            flow_reasons[label][0 if in_period else 1].append((who, int(n)))
        if not in_period:
            continue
        total_done, total_ended = flow.get(no, (0, 0))
        flow[no] = (total_done + int(n), total_ended + int(ended))
        person = flow_staff.setdefault(who, {"completed": {}, "stopped": {}})
        person["completed"][str(no)] = person["completed"].get(str(no), 0) + int(n)
        person["stopped"][str(no)] = person["stopped"].get(str(no), 0) + int(ended)
    stage_flow_staff = [{"id": uid, "completed": {str(no): person["completed"].get(str(no), 0) for no in range(1, TOTAL_STAGES + 1)},
                         "stopped": {str(no): person["stopped"].get(str(no), 0) for no in range(1, TOTAL_STAGES + 1)}}
                        for uid, person in sorted(flow_staff.items())]
    stage_flow = [{"no": definition.no, "key": definition.key, "label": definition.title,
                   "completed": flow.get(definition.no, (0, 0))[0], "stopped": flow.get(definition.no, (0, 0))[1]} for definition in STAGES]
    # ---- the management reading (additive): everything below counts the people a report lists (the Administrator account is no row)
    names = {pid: pname for pid, pname, *_ in people}
    shown = {r["id"] for r in rows if r["role"] not in HIDDEN_ROLES}
    task_insight = None
    if "stage_now" in raw:
        by_stage = []
        for no in range(1, TOTAL_STAGES + 1):
            count = stuck = 0
            days = 0.0
            for uid in shown:
                n_, s_, d_ = waiting_rows.get((uid, no), (0, 0, 0.0))
                count, stuck, days = count + n_, stuck + s_, days + d_
            by_stage.append({"no": no, "label": STAGE_NOW_KEYS[no][1], "count": count, "stuck": stuck, "avgDays": round(days / count, 1) if count else None})
        busiest = max((x for x in by_stage if x["count"]), key=lambda x: (x["count"], x["avgDays"] or 0, -x["no"]), default=None)
        reasons = []
        for label, (cur_list, prev_list) in flow_reasons.items():
            count = sum(n_ for uid, n_ in cur_list if uid in shown)
            before = sum(n_ for uid, n_ in prev_list if uid in shown)
            if count or before:
                reasons.append({"label": label, "count": count, "previous": None if p.all_time else before})
        reasons.sort(key=lambda x: (-x["count"], x["label"]))
        reasons = [x for x in reasons if x["count"]]
        completed = sum(flow_cur["done"].get(uid, 0) for uid in shown)
        stopped = sum(flow_cur["ended"].get(uid, 0) for uid in shown)
        task_insight = {
            "stuckDays": STUCK_DAYS,
            "waiting": {"total": sum(x["count"] for x in by_stage), "stuck": sum(x["stuck"] for x in by_stage), "byStage": by_stage, "busiest": busiest},
            "stuckPerStaff": {uid: sum(waiting_rows.get((uid, no), (0, 0, 0.0))[1] for no in range(1, TOTAL_STAGES + 1)) for uid in sorted(shown)},
            "longest": [{"candidateId": cid, "name": cname or "No name", "staffId": uid, "staffName": names.get(uid) or "Unassigned",
                         "stage": no, "stageLabel": STAGE_NOW_KEYS[no][1], "since": since.isoformat() if since else None, "days": int(days)}
                        for uid, no, cid, cname, since, days in longest_rows],
            "workDone": _work_done(flow_staff, shown),
            "taskStageCounts": {str(no): dict(task_status[no]) for no in range(1, TOTAL_STAGES + 1)},
            "taskWorkDone": _work_done(task_work, set(assigned_now)),
            "assignedNow": {"perStaff": [{"id": uid, "total": assigned_now[uid]} for uid in sorted(assigned_now)],
                            "total": sum(assigned_now.values())},
            "pendingAtEnd": report_pending.matrix(pending_groups, shown),
            "completed": {"value": completed, "previous": None if p.all_time else sum(flow_prev["done"].get(uid, 0) for uid in shown)},
            "stopped": {"value": stopped, "previous": None if p.all_time else sum(flow_prev["ended"].get(uid, 0) for uid in shown)},
            "exitReasons": reasons[:REASONS_MAX], "exitOther": sum(x["count"] for x in reasons[REASONS_MAX:]),
        }
    lead_insight = {
        "staleDays": STALE_LEAD_DAYS,
        "stale": {"total": sum(stale_by.get(uid, 0) for uid in shown) + (0 if staff_id else stale_by.get(None, 0)),
                  "unassigned": 0 if staff_id else stale_by.get(None, 0), "perStaff": {uid: stale_by.get(uid, 0) for uid in sorted(shown)}},
        "aging": [{"leadId": key.partition("")[0], "name": key.partition("")[2] or "No name", "staffId": uid, "staffName": names.get(uid) or "Unassigned",
                   "since": day.isoformat() if day else None, "days": days} for uid, day, key, days in aging],
        "previous": None if p.all_time else {"interested": sum(v.get("interested", 0) for v in prev_feedback.values()),
                                              "notInterested": sum(v.get("notInterested", 0) for v in prev_feedback.values())},
    }
    for r in rows:   # the working counters are not part of the answer
        for hidden in [k for k in r if k.startswith("_")]:
            del r[hidden]
    report = {
        "period": {"from": p.first.isoformat(), "to": p.last.isoformat(), "days": p.days, "previousFrom": p.prev_first.isoformat() if p.prev_first else None,
                   "previousTo": p.prev_last.isoformat() if p.prev_last else None, "bucket": p.unit, "partial": p.partial,
                   "previousUntil": None if p.all_time else p.prev_until.isoformat(), "allTime": p.all_time},
        "generatedAt": now.isoformat(), "scope": "self" if self_only else "team", "metrics": metrics,
        "extra": {"interviewsOnline": sum(r["interviewsOnline"] for r in rows), "leadsAssigned": assigned,
                  "leadsContactedPct": round(contacted_total / max(assigned, contacted_total) * 100, 1) if max(assigned, contacted_total) else None},
        "leadFeedback": {"contacted": contacted_total, "byOutcome": by_outcome, "resumesReceived": sum(resumes.get(r["id"], 0) for r in rows),
                         "interested": by_group.get("interested", 0), "callbacksDue": sum(callbacks.get(r["id"], 0) for r in rows)},
        "funnel": [{"key": key, "label": LABELS[key], "value": totals[key]} for key in FUNNEL_ORDER],
        "staff": rows, "compliance": compliance, "clients": clients, "leadSheet": lead_sheet, "byClient": by_client,
        "stageFlow": stage_flow,
        "stageFlowStaff": stage_flow_staff, "leadInsight": lead_insight,
    }
    if task_insight is not None:
        report["taskInsight"] = task_insight
    if team_tasks is not None:
        report["tasks"] = team_tasks
    if stages is not None:
        report["stages"] = stages
    return report, raw.get("submissions", [])


def _work_done(flow_staff: dict, shown: set) -> dict:
    """WHAT WAS DONE in the chosen period, recruiter by stage (the Task report's main table): the stage records each shown person completed and, of those, the ones
    that ended the placement. Built from the very rows behind the two cards, over the same people (`shown`), so the grand totals equal 'Stages completed' and
    'Stopped or lost' exactly."""
    numbers = range(1, TOTAL_STAGES + 1)
    per_staff = []
    for uid in sorted(shown):
        person = flow_staff.get(uid, {"completed": {}, "stopped": {}})
        completed = {str(no): int(person["completed"].get(str(no), 0)) for no in numbers}
        stopped = {str(no): int(person["stopped"].get(str(no), 0)) for no in numbers}
        per_staff.append({"id": uid, "completed": completed, "stopped": stopped, "total": sum(completed.values()), "lost": sum(stopped.values())})
    totals = {"completed": {str(no): sum(x["completed"][str(no)] for x in per_staff) for no in numbers},
              "stopped": {str(no): sum(x["stopped"][str(no)] for x in per_staff) for no in numbers}}
    totals["total"], totals["lost"] = sum(totals["completed"].values()), sum(totals["stopped"].values())
    return {"perStaff": per_staff, "totals": totals}


# ------------------------------------------------------------------ my day and the day-close submission

def my_day(db, viewer, day: date, zone: str, now: datetime) -> dict:
    """The caller's own figures for one agency day (the staff row of the report) and whether the day was submitted."""
    report = build_report(db, viewer, day, day, None, None, zone, now, force_self=True)
    return {"date": day.isoformat(), **report["staff"][0]}


def _clean_note(note: str | None) -> str | None:
    text_ = "".join(c for c in (note or "") if c >= " " or c in "\n\t").strip()
    return text_ or None


def submit_day(db, viewer, day: date, note: str | None, zone: str, now: datetime) -> dict:
    """Close the caller's day: one AuditEntry per (person, date). A second submit updates the note and the figures and keeps the
    first submittedAt. Only today or yesterday (agency time) can be submitted, and only for oneself."""
    now = now.astimezone(timezone.utc)
    today = agency_today(now, zone)
    if day not in (today, today - timedelta(days=1)):
        raise HTTPException(422, "You can submit the report for today or yesterday only.")
    report, entries = _build(db, viewer, day, day, None, None, zone, now, True)
    row = report["staff"][0]
    figures = {**row["metrics"], "interviewsOnline": row["interviewsOnline"]}
    note = _clean_note(note)
    existing = next((e for e in entries if e.entity_id == viewer.id), None)
    if existing is not None:
        meta = {**(existing.meta or {}), "note": note, "figures": figures, "leadFeedback": row["leadFeedback"],
                "updatedAt": now.isoformat()}
        meta.setdefault("submittedAt", existing.at.isoformat())
        db.execute(update(m.AuditEntry).where(m.AuditEntry.id == existing.id).values(meta=meta))
        submitted_at = existing.at
    else:
        meta = {"date": day.isoformat(), "submittedAt": now.isoformat(), "note": note, "figures": figures,
                "leadFeedback": row["leadFeedback"]}
        db.add(m.AuditEntry(actor_id=viewer.id, action=SUBMIT_ACTION, target=viewer.name, entity_type="user", entity_id=viewer.id,
                            meta=meta, at=now))
        submitted_at = now
    change_feed.announce_daily_report(db, viewer.id)   # the audit table announces nothing by itself; add no statement, only a topic
    db.commit()
    return {"date": day.isoformat(), "submittedAt": submitted_at.isoformat(), "figures": figures, "note": note}


# ------------------------------------------------------------------ the day closes handed in

_HISTORY_SQL = text("""
WITH latest AS (
  SELECT DISTINCT ON (a.entity_id, a.meta ->> 'date') a.entity_id, a.meta ->> 'date' AS day, a.at, a.meta
    FROM system_audit_log a
   WHERE a.action = :action AND a.entity_type = 'user' AND a.at >= :lo AND a.at < :hi
     AND a.meta ->> 'date' BETWEEN :first AND :last
     AND (CAST(:staff AS varchar) IS NULL OR a.entity_id = CAST(:staff AS varchar))
   ORDER BY a.entity_id, a.meta ->> 'date', a.at DESC, a.id DESC)
SELECT l.day, l.entity_id, u.name, l.at, l.meta, count(*) OVER () AS total
  FROM latest l LEFT JOIN auth_users u ON u.id = l.entity_id
 ORDER BY l.day DESC, l.at DESC, l.entity_id
 LIMIT :limit OFFSET :offset
""")


def history(db, viewer, from_date: date | None, to_date: date | None, staff: str | None, page: int, page_size: int, zone: str,
            now: datetime, *, all_time: bool = False) -> dict:
    """The submitted day closes of the range (default: the last 30 days), newest first, one row per (person, date) holding the latest
    snapshot. Supervisors read everybody (or `staff`), a recruiter only themselves. One statement (one more for a page past the end)."""
    now = now.astimezone(timezone.utc)
    today = agency_today(now, zone)
    last = to_date or today
    first = from_date or last - timedelta(days=29)
    p = resolve_period(None, None, now, zone, all_time=True) if all_time else resolve_period(first, last, now, zone)
    staff = None if staff in (None, "", "all") else staff
    if _is_staff(viewer):
        if staff not in (None, viewer.id):
            raise HTTPException(403, "You can only see your own report.")
        staff = viewer.id
    # a day close is written on its own day or the next one, which keeps the scan of the audit table small
    base = {"action": SUBMIT_ACTION, "lo": p.start, "hi": day_bounds(p.last + timedelta(days=1), zone)[1], "first": p.first.isoformat(),
            "last": p.last.isoformat(), "staff": staff}

    def fetch(offset, limit):
        return db.execute(_HISTORY_SQL, {**base, "offset": offset, "limit": limit}).all()

    rows = fetch(page * page_size, page_size)
    if not rows and page > 0:
        total = (fetch(0, 1) or [None])[0]
        total = int(total.total) if total else 0
    else:
        total = int(rows[0].total) if rows else 0
    out = []
    for r in rows:
        meta = r.meta or {}
        figures = meta.get("figures") or {}
        out.append({"date": r.day, "staffId": r.entity_id, "staffName": r.name or "Unknown user", "submittedAt": r.at.isoformat(),
                    "note": meta.get("note"), "figures": {key: int(figures.get(key, 0)) for key in SNAPSHOT_KEYS}})
    return {"total": total, "page": page, "pageSize": page_size, "rows": out}


# ------------------------------------------------------------------ the candidates and leads behind a number

def _stage_detail(key: str, outcome: str | None, company: str | None, mode: str | None, travel_date: str | None) -> str:
    manual = " (completed without details)" if outcome == "Completed manually" else ""
    if key == "prescreened":
        return f"Prescreening: {outcome or 'completed'}"
    if key == "forwarded":
        return f"Forwarded to {company or 'the client'}{manual}"
    if key == "shortlisted":
        return f"Shortlisted by {company or 'the client'}: interview scheduled{manual}"
    if key == "interviews":
        held = {"online": " (online)", "in_person": " (in person)"}.get(mode or "", "")
        return f"Interview result: {outcome}{held}"
    if key == "offers":
        return f"Offer letter received: {outcome}"
    if key == "visas":
        return f"Visa received{manual}"
    return "Travelled" + (f" (travel date {travel_date})" if travel_date else "")


def _stage_rows(session, key, p, staff_id, client_id, offset, limit):
    AS, A, C, O = m.ApplicationStage, m.Application, m.Candidate, m.Order
    who, conditions = _stage_filters(AS, p, p.start, staff_id, client_id, only=key)
    mode = _interview_mode(AS) if key == "interviews" else cast(None, String)
    rows = session.execute(
        select(AS.completed_at, m.User.name, C.id, C.name, m.Company.name, m.Designation.title, AS.outcome, mode,
               AS.data["travelDate"].as_string(), func.count().over())
        .select_from(AS).join(A, A.id == AS.application_id).join(C, C.id == A.candidate_id).join(O, O.id == A.order_id)
        .join(m.Company, m.Company.id == O.company_id).join(m.Designation, m.Designation.id == O.designation_id)
        .outerjoin(m.User, m.User.id == who).where(*conditions)
        .order_by(AS.completed_at.desc(), AS.id).offset(offset).limit(limit)).all()
    return [{"at": r[0].isoformat(), "staffName": r[1] or "Unknown user", "kind": "candidate", "candidateId": r[2], "leadId": None,
             "name": r[3], "client": r[4], "job": r[5], "detail": _stage_detail(key, r[6], r[4], r[7], r[8])}
            for r in rows], (int(rows[0][9]) if rows else 0)


_LEAD_ROWS_SQL = text(f"""
WITH f AS (
  SELECT DISTINCT ON (a.user_id, a.lead_id) a.user_id AS uid, a.lead_id, a.created_at AS at,
         CASE WHEN a.kind = 'call' THEN a.meta ->> 'outcome' WHEN a.meta ->> 'attempt' = 'true' THEN 'no_answer' ELSE a.meta ->> 'to' END AS raw
    FROM crm_lead_activities a
   WHERE a.kind IN ('call', 'status') AND a.user_id IS NOT NULL AND a.created_at >= :cur_start AND a.created_at < :end
     AND (CAST(:staff AS varchar) IS NULL OR a.user_id = CAST(:staff AS varchar))
   ORDER BY a.user_id, a.lead_id, a.created_at DESC, a.id DESC)
SELECT f.at, u.name AS staff_name, l.id AS lead_id, l.name, l.position_applied, f.raw,
       (l.next_follow_up_at IS NOT NULL AND l.status NOT IN {CLOSED}) AS follow, count(*) OVER () AS total
  FROM f JOIN crm_leads l ON l.id = f.lead_id LEFT JOIN auth_users u ON u.id = f.uid
 WHERE NOT :recruiters_only OR u.role NOT IN ({_HIDDEN_LEAD_ROLES})
 ORDER BY f.at DESC, l.id, f.uid
 LIMIT :limit OFFSET :offset
""")


def _lead_rows(session, p, staff_id, offset, limit, *, recruiters_only=False):
    rows = session.execute(_LEAD_ROWS_SQL, {"recruiters_only": recruiters_only, "staff": staff_id, "cur_start": p.start, "end": p.end, "offset": offset, "limit": limit}).all()
    return [{"at": r.at.isoformat(), "staffName": r.staff_name or "Unknown user", "kind": "lead", "candidateId": None, "leadId": r.lead_id,
             "name": r.name or "No name", "client": None, "job": r.position_applied,
             "detail": f"Outcome: {OUTCOME_LABELS[classify(r.raw, bool(r.follow))]}"} for r in rows], (int(rows[0].total) if rows else 0)


EXTRA_LABELS = {"recruiterLeadsContacted": "Leads contacted by recruiters", "leadsAssigned": "Leads assigned", "tasksDone": "Tasks done", "tasksPending": "Tasks pending",
                "tasksOverdue": "Tasks overdue"}


def _matrix_lead_status(metric):
    prefix, _, key = metric.partition(":")
    if prefix not in ("leadStatus", "leadStatusUnassigned"):
        return None
    if key in LEAD_STATUS_LABELS or (key.startswith("t:") and 2 < len(key) <= 122):
        return prefix == "leadStatusUnassigned", key
    return None


def metric_label(metric: str) -> str | None:
    """Label of a drill-down metric: the eight figures, the lead / task totals and `stage:<0-13>` (candidates now at that stage)."""
    scoped = re.fullmatch(r"task(Done|Lost|StageStatus|Group):(.+)", metric)
    if scoped:
        return metric_label(scoped[1][0].lower() + scoped[1][1:] + ":" + scoped[2])
    status = _matrix_lead_status(metric)
    if status:
        unassigned, key = status
        label = LEAD_STATUS_LABELS.get(key, key[2:])
        return f"Unassigned: {label}" if unassigned else label
    if metric == "assignedNow":
        return "Assigned now (Tasks All)"
    if metric in LABELS:
        return LABELS[metric]
    if metric in EXTRA_LABELS:
        return EXTRA_LABELS[metric]
    if metric in LEAD_LIST_METRICS:
        return LEAD_LIST_METRICS[metric][0]
    if re.fullmatch(r"stuck(:\d{1,2})?", metric):
        return f"Stuck: waiting more than {STUCK_DAYS} days"
    found = re.fullmatch(r"stage:(\d{1,2})", metric)
    if found and int(found.group(1)) in STAGE_NOW_KEYS:
        return STAGE_NOW_KEYS[int(found.group(1))][1]
    status = re.fullmatch(r"(group|stageStatus):([1-9]|1[0-3])(?::([A-Za-z]+))?", metric)
    if status and (status[3] is None or status[3] in COHORT_GROUPS):
        return f"Stage {status[2]} cohort by status" if status[1] == "group" else f"Stage {status[2]} status: {STAGE_NOW_KEYS[int(status[2])][1]}"
    cohort = re.fullmatch(r"cohort:([1-9]|1[0-2])(?::([^\n]{1,160}))?", metric)
    if cohort:
        return f"Outcomes after stage {cohort[1]}"
    pending = re.fullmatch(r"pending:(all|\d{1,2})", metric)
    if pending and (pending[1] == "all" or 1 <= int(pending[1]) <= TOTAL_STAGES):
        return "Pending at period end" if pending[1] == "all" else f"Pending at period end: stage {pending[1]}"
    filtered = re.fullmatch(r"done:([1-9]|1[0-3]):([^\n]{1,160})", metric)
    if filtered:
        return f"Stage {filtered[1]} completed: {filtered[2]}"
    done = re.fullmatch(r"(done|lost):(all|\d{1,2})", metric)
    if done and (done.group(2) == "all" or 1 <= int(done.group(2)) <= TOTAL_STAGES):
        what = "Stages completed" if done.group(1) == "done" else "Stopped or lost"
        return what if done.group(2) == "all" else f"{what} at stage {done.group(2)}: {STAGE_NOW_KEYS[int(done.group(2))][1]}"
    return None


LEAD_LIST_METRICS = {
    "leadMatrixAssigned": ("Leads assigned", "Status"),
    "leadsStaleUnassigned": ("Unassigned leads not contacted", "Waiting"),
    "leadsAssignedInPeriod": ("Leads assigned in the period", "Assigned"),
    "leadsNewInPeriod": ("New leads in the period", "Uploaded"),
    "leadsNotContactedInPeriod": ("Assigned in the period, not contacted yet", "Not contacted since assigned"),
    "leadsBacklog": ("Backlog: assigned, never contacted", "Never contacted"),
    # The Lead sheet screen's own cards, whoever holds the lead (unowned ones show as "Unassigned"): all leads, and status new with no call.
    "leadsTotal": ("Leads on the sheet", "Lead"),
    "leadsNotContacted": ("Never contacted (Lead sheet)", "Never contacted"),
    "leadsStale": (f"Not contacted for more than {STALE_LEAD_DAYS} days", "Waiting"),
    "leadsFollowUp": ("Leads that need a follow-up now", "Follow-up due"),
}
_LEAD_LIST_WHERE = {
    "leadMatrixAssigned": (AT, f"l.owner_id IS NOT NULL AND {_VISIBLE_AGING_OWNER}"),
    "leadsStaleUnassigned": (AT, f"l.owner_id IS NULL AND l.status = 'new' AND l.call_count = 0 AND {AT} < :stale_before"),
    "leadsAssignedInPeriod": (AT, f"l.owner_id IS NOT NULL AND {AT} >= :cur_start AND {AT} < :end"),
    "leadsNotContactedInPeriod": (AT, f"l.owner_id IS NOT NULL AND {AT} >= :cur_start AND {AT} < :end AND NOT EXISTS "
                                      f"(SELECT 1 FROM crm_lead_activities x WHERE x.lead_id = l.id AND x.user_id = l.owner_id "
                                      f"AND x.kind IN ('call', 'status') AND x.created_at >= {AT})"),
    "leadsNewInPeriod": ("l.created_at", "l.created_at >= :cur_start AND l.created_at < :end"),
    "leadsBacklog": (AT, "l.owner_id IS NOT NULL AND l.status = 'new' AND l.call_count = 0"),
    "leadsTotal": ("l.created_at", "TRUE"),
    "leadsNotContacted": ("l.created_at", "l.status = 'new' AND l.call_count = 0"),
    "leadsStale": (AT, f"l.status = 'new' AND l.call_count = 0 AND {AT} < :stale_before AND {_VISIBLE_AGING_OWNER}"),
    "leadsFollowUp": ("l.next_follow_up_at", f"l.owner_id IS NOT NULL AND l.next_follow_up_at <= :now AND l.status NOT IN {CLOSED}"),
}


def _lead_list_rows(session, metric, p, staff_id, offset, limit, now):
    """The leads behind the period-aware lead numbers (same conditions as the report's SQL), newest first."""
    at, where = _LEAD_LIST_WHERE[metric]
    return _lead_detail_rows(session, at, where, LEAD_LIST_METRICS[metric][1], staff_id, offset, limit,
                             cur_start=p.start, end=p.end, now=now, stale_before=now - timedelta(days=STALE_LEAD_DAYS))


def _lead_status_rows(session, status, staff_id, offset, limit):
    unassigned, key = status
    params = {}
    if key.startswith("t:"):
        labels = session.scalars(select(m.Lead.status_label).where(m.Lead.status_label.is_not(None)).distinct())
        params["labels"] = [label for label in labels if label.casefold() == key[2:]]
        where = "l.status_label = ANY(:labels)"
    else:
        params["status"] = key
        where = "l.status = :status AND COALESCE(l.status_label, '') = ''"
    if unassigned:
        where += f" AND NOT ({_VISIBLE_AGING_OWNER} AND l.owner_id IS NOT NULL)"
    return _lead_detail_rows(session, "l.updated_at", where, "Status", staff_id, offset, limit, **params)


def _lead_detail_rows(session, at, where, verb, staff_id, offset, limit, **conditions):
    sql = text(f"SELECT {at} AS at, u.name AS owner_name, l.id, l.name, l.position_applied, l.status, l.status_label, count(*) OVER () AS total "
               f"FROM crm_leads l LEFT JOIN auth_users u ON u.id = l.owner_id WHERE {where} "
               f"AND (CAST(:staff AS varchar) IS NULL OR l.owner_id = CAST(:staff AS varchar)) ORDER BY 1 DESC, l.id LIMIT :limit OFFSET :offset")
    rows = session.execute(sql, {"staff": staff_id, "offset": offset, "limit": limit, **conditions}).all()
    return [{"at": r.at.isoformat(), "staffName": r.owner_name or "Unassigned", "kind": "lead", "candidateId": None, "leadId": r.id,
             "name": r.name or "No name", "client": None, "job": r.position_applied,
             "detail": f"{verb}: {r.status_label or LEAD_STATUS_LABELS.get(r.status, r.status)}"} for r in rows], (int(rows[0].total) if rows else 0)


def _owned_lead_rows(session, staff_id, offset, limit):
    L = m.Lead
    at = func.coalesce(L.assigned_at, L.created_at)
    query = select(at, m.User.name, L.id, L.name, L.position_applied, L.status, L.status_label, func.count().over()).select_from(L) \
        .join(m.User, m.User.id == L.owner_id).where(L.owner_id.is_not(None))
    if staff_id:
        query = query.where(L.owner_id == staff_id)
    rows = session.execute(query.order_by(at.desc(), L.id).offset(offset).limit(limit)).all()
    return [{"at": r[0].isoformat(), "staffName": r[1], "kind": "lead", "candidateId": None, "leadId": r[2],
             "name": r[3] or "No name", "client": None, "job": r[4],
             "detail": f"Status: {r[6] or LEAD_STATUS_LABELS.get(r[5], r[5])}"} for r in rows], (int(rows[0][7]) if rows else 0)


def _task_rows(session, metric, p, staff_id, now, offset, limit):
    T, C = m.Task, m.Candidate
    is_open = and_(T.completed_at.is_(None), T.cancelled_at.is_(None))
    if metric == "tasksDone":
        condition, at, verb = and_(T.completed_at >= p.start, T.completed_at < p.end), T.completed_at, "Task done"
    elif metric == "tasksPending":
        condition, at, verb = is_open, T.created_at, "Task pending"
    else:
        condition, at, verb = and_(is_open, T.due_at < now), T.due_at, "Task overdue"
    query = (select(at, m.User.name, C.id, C.name, m.Company.name, m.Designation.title, T.title, func.count().over())
             .select_from(T).join(C, C.id == T.candidate_id).outerjoin(m.User, m.User.id == T.owner_id)
             .outerjoin(m.Application, m.Application.id == T.application_id).outerjoin(m.Order, m.Order.id == m.Application.order_id)
             .outerjoin(m.Company, m.Company.id == m.Order.company_id).outerjoin(m.Designation, m.Designation.id == m.Order.designation_id)
             .where(condition))
    if staff_id:
        query = query.where(T.owner_id == staff_id)
    rows = session.execute(query.order_by(at.desc(), T.id).offset(offset).limit(limit)).all()
    return [{"at": r[0].isoformat(), "staffName": r[1] or "Unknown user", "kind": "candidate", "candidateId": r[2], "leadId": None,
             "name": r[3], "client": r[4], "job": r[5], "detail": f"{verb}: {r[6]}"} for r in rows], \
        (int(rows[0][7]) if rows else 0)


def _day_text(value, zone: str | None = None) -> str:
    """'20 Nov' for the detail line of a waiting list (the date the placement reached the stage), in the agency's zone: a stage reached at 02:00 IST
    is stored as the evening of the day before in UTC and must still read as the local day."""
    if not value:
        return "an unknown date"
    if zone and value.tzinfo is not None:
        value = value.astimezone(ZoneInfo(zone))
    return f"{value.day} {value.strftime('%b')}"


def _stage_now_rows(session, number, staff_id, offset, limit, zone: str | None = None, task_apps=None):
    """The candidates behind a 'waiting at this stage now' figure. `at` is WHEN THEY REACHED THE STAGE (never the row's last edit: a bulk edit or an
    import touches `updated_at` of every row and made a whole list read '20 Nov'), newest arrival first. With no recruiter named, the same people the
    matrix counts: its stage figures (`stages.totals`) add up every OWNER, the Administrator included, but not the candidates nobody owns (they have
    no row to belong to), so this list has the same people, and the number of rows always equals the number on screen."""
    A, C, O = m.Application, m.Candidate, m.Order
    if number == 0 and task_apps is not None:
        return [], 0
    if number == 0:
        closed = (select(func.max(func.coalesce(A.closed_at, A.updated_at))).where(A.candidate_id == C.id, A.status == m.ApplicationStatus.closed).correlate(C).scalar_subquery())
        since = func.coalesce(closed, C.created_at)   # not on an order since: the last placement ended, else since they were added
        query = (select(since, m.User.name, C.id, C.name, cast(None, String).label("client"),
                        cast(None, String).label("job"), func.count().over())
                 .select_from(C).join(m.User, m.User.id == C.owner_id)
                 .where(C.status.in_(WORKABLE), ~exists().where(A.candidate_id == C.id, A.status == m.ApplicationStatus.active).correlate(C),
                        ~_parked()))
        if staff_id:
            query = query.where(C.owner_id == staff_id)
        rows = session.execute(query.order_by(since.desc(), C.id).offset(offset).limit(limit)).all()
        return [{"at": r[0].isoformat(), "staffName": r[1], "kind": "candidate", "candidateId": r[2], "leadId": None,
                 "name": r[3], "client": None, "job": None, "detail": f"Not on an order yet · since {_day_text(r[0], zone)}"} for r in rows], (int(rows[0][6]) if rows else 0)
    owner = func.coalesce(C.owner_id, A.owner_id)
    since = _entered_stage()
    query = (select(since, m.User.name, C.id, C.name, m.Company.name, m.Designation.title, func.count().over())
             .select_from(A).join(C, C.id == A.candidate_id).outerjoin(O, O.id == A.order_id).outerjoin(m.Company, m.Company.id == O.company_id)
             .outerjoin(m.Designation, m.Designation.id == O.designation_id).outerjoin(m.User, m.User.id == owner)
             .where(A.status == m.ApplicationStatus.active, A.current_stage == number))
    query = query.where(owner == staff_id) if staff_id else query.where(owner.is_not(None))
    if task_apps is not None:
        query = query.where(A.id.in_(task_apps))
    rows = session.execute(query.order_by(since.desc(), A.id).offset(offset).limit(limit)).all()
    title = STAGE_NOW_KEYS[number][1]
    return [{"at": r[0].isoformat(), "staffName": r[1] or "Unknown user", "kind": "candidate", "candidateId": r[2], "leadId": None,
             "name": r[3], "client": r[4], "job": r[5], "detail": f"At stage {number}: {title} · since {_day_text(r[0], zone)}"} for r in rows], (int(rows[0][6]) if rows else 0)


def _flow_source(kind: str, which: str, p: Period, staff_id, client_id):
    """The records behind a 'work done' cell: one row per stage record completed in the period (newest first), by whom and when, and, for Prescreening, one per
    candidate who said no or was rejected at the initial call (their audit entry). The very conditions of `read_stage_flow` (completed in the period, never
    reopened, a person to credit, not 'Unfit: reapplying', the client filter) over the people the report counts (the Administrator account is no row, so its
    records are no cell either), so the number of rows always equals the number clicked.
    `kind` is 'done' (every record) or 'lost' (the ones that ended the placement); `which` is a stage number or 'all'."""
    AS, A, C, O, AE = m.ApplicationStage, m.Application, m.Candidate, m.Order, m.AuditEntry
    who = func.coalesce(AS.completed_by, AS.owner_id)
    hidden = select(m.User.id).where(m.User.role.in_(sorted(HIDDEN_ROLES)))
    conditions = [AS.completed_at >= p.start, AS.completed_at < p.end, _clean(AS), who.is_not(None), AS.outcome != "Unfit: reapplying",
                  who.not_in(hidden)]
    if which != "all":
        conditions.append(AS.stage == int(which))
    if kind == "lost":
        ends = [and_(AS.stage == no, AS.outcome.in_(sorted(outcomes))) for no, outcomes in STOPPED_OUTCOMES.items()
                if outcomes and (which == "all" or no == int(which))]
        conditions.append(or_(*ends) if ends else false())
    if staff_id:
        conditions.append(who == staff_id)
    if client_id:
        conditions.append(AS.application_id.in_(select(A.id).join(O, O.id == A.order_id).where(O.company_id == client_id)))
    stage_part = (select(AS.completed_at.label("at"), m.User.name.label("who"), C.id.label("cid"), C.name.label("cname"),
                         m.Company.name.label("client"), m.Designation.title.label("job"), AS.stage.label("stage"), AS.outcome.label("outcome"),
                         cast(AS.id, String).label("rid"), AS.application_id.label("app"), AS.data["reason"].astext.label("reason"))
                  .select_from(AS).outerjoin(A, A.id == AS.application_id).outerjoin(C, C.id == A.candidate_id).outerjoin(O, O.id == A.order_id)
                  .outerjoin(m.Company, m.Company.id == O.company_id).outerjoin(m.Designation, m.Designation.id == O.designation_id)
                  .outerjoin(m.User, m.User.id == who).where(*conditions))
    parts = [stage_part]
    if not client_id and which in ("all", "1"):
        label = _call_stop_label()
        latest = (select(AE.at.label("at"), AE.actor_id.label("actor"), AE.entity_id.label("entity"), label.label("outcome"), cast(AE.id, String).label("rid"))
                  .where(*_call_stop_conditions(p, p.start, staff_id), AE.actor_id.not_in(hidden))
                  .distinct(AE.actor_id, AE.entity_id, label).order_by(AE.actor_id, AE.entity_id, label, AE.at.desc(), AE.id).subquery("call_stops"))
        parts.append(select(latest.c.at, m.User.name, C.id, C.name, cast(None, String), cast(None, String), literal(1), latest.c.outcome, latest.c.rid, cast(None, String), cast(None, String))
                     .select_from(latest).outerjoin(C, C.id == latest.c.entity).outerjoin(m.User, m.User.id == latest.c.actor))
    return union_all(*parts).subquery("flow")


def _flow_rows(session, kind, which, p, staff_id, client_id, offset, limit):
    joined = _flow_source(kind, which, p, staff_id, client_id)
    rows = session.execute(select(*joined.c, func.count().over()).order_by(joined.c.at.desc(), joined.c.rid).offset(offset).limit(limit)).all()
    verb = "Stopped" if kind == "lost" else "Completed"
    return [{"at": r[0].isoformat(), "staffName": r[1] or "Unknown user", "kind": "candidate", "candidateId": r[2], "leadId": None,
             "name": r[3] or "No name", "client": r[4], "job": r[5],
             "detail": f"{verb} stage {r[6]}: {STAGE_NOW_KEYS[r[6]][1]}" + (f" · {r[7]}" if r[7] else "")} for r in rows], (int(rows[0][-1]) if rows else 0)


def _call_stop_group(outcome):
    return case((outcome == CALL_STOP_LABELS["no"], "Declined"),
                (outcome == CALL_STOP_LABELS["rejected"], "Rejected"), else_="Other")


def _stage_status_page(db, metric, number, selected, p, staff, client, cutoff, page, size):
    d = _flow_source("done", str(number), p, staff, client).c
    status = case((d.app.is_(None), _call_stop_group(d.outcome)),
                  (d.outcome == "Completed manually", "Completed"),
                  else_=_record_group(number, d.outcome, d.reason))
    record_id = case((d.app.is_(None), "call:"), else_="done:") + d.rid
    done = select(d.at, d.who, d.cid, d.cname, d.client, d.job, record_id.label("rid"),
                  func.coalesce(func.nullif(d.outcome, ""), "Outcome not recorded").label("result"), status.label("status"))

    placements = select(report_pending.placements(cutoff, None, client, STOPPED_OUTCOMES, saved_drafts=True)).cte("cutoff_placements")
    open_rows = report_pending.detail_query(placements, str(number))
    if staff:
        open_rows = open_rows.where(placements.c.owner == staff)
    w = open_rows.subquery().c
    app = m.Application
    saved = and_(app.current_stage == number, app.draft_saved_at >= w.at, app.draft_saved_at < cutoff)
    draft = app.draft
    detail = case((and_(saved, func.lower(func.trim(draft["customReply"].astext)) == "pending"), "Pending (custom reply)"),
                  (and_(saved, number == TICKET_STAGE, draft["ticketStatus"].astext == "pending"), "Ticket pending"),
                  else_=literal(f"Pending at stage {number} at cutoff"))
    waiting = (select(w.at, w.who, w.cid, w.cname, w.client, w.job, literal("pending:") + w.app, detail, literal("Pending"))
               .join(app, app.id == w.app))
    facts = report_stage_pending.attempts(number, cutoff, STOPPED_OUTCOMES[number])
    f = facts.c
    done = done.where(d.at < cutoff, or_(d.app.is_(None), d.rid.not_in(select(f.rid))))
    # An open workflow attempt already has a row (and an owner reconstructed at cutoff).
    # Suppress its recorded reply across all recruiters before applying the work-credit scope.
    explicit = (select(f.at, m.User.name, m.Candidate.id, m.Candidate.name, m.Company.name, m.Designation.title,
                       literal("reply:") + f.rid, f.reason, literal("Pending"))
                .select_from(facts).join(m.Application, m.Application.id == f.app)
                .join(m.Candidate, m.Candidate.id == m.Application.candidate_id)
                .join(m.Order, m.Order.id == m.Application.order_id).join(m.Company, m.Company.id == m.Order.company_id)
                .join(m.Designation, m.Designation.id == m.Order.designation_id).join(m.User, m.User.id == f.owner)
                .where(f.effective, m.User.role.not_in(sorted(HIDDEN_ROLES)),
                       f.app.not_in(select(placements.c.app).where(placements.c.stage == number))))
    if staff:
        explicit = explicit.where(f.owner == staff)
    if client:
        explicit = explicit.where(m.Order.company_id == client)
    records = union_all(done, waiting, explicit).cte("stage_status")
    return _outcome_page(db, records, metric, metric_label(metric), selected, page, size, grouped=True)


def _cohort_page(db, metric, number, selected, p, staff, client, cutoff, page, size):
    # Start from exactly the clicked cell, including its deduplicated initial-call stops.
    source = select(_flow_source("done", str(number), p, staff, client)).cte("source_records")
    c = source.c
    grouped = metric.startswith("group:")
    if number == TOTAL_STAGES:
        records = select(*c, c.outcome.label("result"), _record_group(number, c.outcome, c.reason).label("status")).cte()
        return _outcome_page(db, records, metric, metric_label(metric), selected, page, size, grouped=True)
    S, A = m.ApplicationStage, m.Application
    # Follow the placement across recruiter handoffs. An unrelated forwarding by the
    # selected recruiter must never supply the next outcome for this record.
    H = m.AuditEntry
    reopen = select(H.at).where(
        H.entity_type == "application", H.entity_id == S.application_id,
        or_(H.action.like("Reopened stage %"), H.action == "Reopened application"),
        cast(H.meta["stage"].astext, Integer) <= S.stage,
        H.at >= S.completed_at,
    ).correlate(S)
    following = (select(S.outcome, S.data["reason"].astext.label("reason")).where(S.application_id == c.app, S.stage == number + 1,
                 S.completed_at >= c.at, S.completed_at < cutoff,
                 ~reopen.where(H.at < cutoff).exists(),
                 or_(_clean(S), reopen.where(H.at >= cutoff).exists()),
                 S.outcome.is_not(None), S.outcome != "Unfit: reapplying")
                 .order_by(S.completed_at, S.attempt, S.id).limit(1).correlate(source).lateral())
    pending = report_pending.placements(cutoff, None, None, STOPPED_OUTCOMES, cohort_apps=select(c.app))
    closed_at = func.coalesce(A.closed_at, A.updated_at)
    cohort = (select(*c, following.c.outcome.label("following"), following.c.reason.label("next_reason"), pending.c.stage.label("pending"),
                     case((and_(A.status != m.ApplicationStatus.active, closed_at >= c.at, closed_at < cutoff),
                           func.coalesce(cast(A.closure_reason, String), cast(A.status, String)))).label("closure"))
              .select_from(source).outerjoin(A, A.id == c.app).outerjoin(pending, pending.c.app == c.app)
              .outerjoin(following, literal(True)).subquery())
    r = cohort.c
    waiting = r.pending == number + 1
    if grouped:
        waiting = and_(waiting, r.outcome.in_(ADVANCING_RESULTS[number]))
    source_stop = r.outcome.in_(sorted(STOPPED_OUTCOMES[number]))
    outcome = case(
        (r.app.is_(None), r.outcome),
        (source_stop, literal(f"Stage {number}: ") + r.outcome),
        (r.following.is_not(None), literal(f"Stage {number + 1}: ") + r.following),
        (r.closure.is_not(None), literal("Closed: ") + func.replace(r.closure, "_", " ")),
        (waiting, literal(f"Pending at stage {number + 1}")),
        else_=literal("Next stage unconfirmed"))
    records = select(*r, outcome.label("result"))
    if grouped:
        status = case(
            (r.app.is_(None), _call_stop_group(r.outcome)),
            (source_stop, _record_group(number, r.outcome, r.reason)),
            (r.following.is_not(None), _record_group(number + 1, r.following, r.next_reason)),
            (r.closure.in_(sorted(DECLINED_REASONS)), "Declined"),
            (r.closure.in_(sorted(REJECTED_REASONS)), "Rejected"),
            (and_(r.closure.is_(None), waiting), "Pending"),
            else_="Other")
        records = records.add_columns(status.label("status"))
    return _outcome_page(db, records.cte("classified"), metric, metric_label(metric) if grouped else
                         f"Outcomes after stage {number}: {STAGE_NOW_KEYS[number][1]}", selected, page, size, grouped=grouped)


def _outcome_page(db, classified, metric, label, selected, page, size, detail_prefix="", *, grouped=False):
    q = classified.c
    key = q.status if grouped else q.result
    groups = select(key.label("key"), func.count().label("n")).group_by(key).subquery()
    summary = select(func.jsonb_object_agg(groups.c.key, groups.c.n).label("counts")).subquery()
    detail = select(classified)
    if selected:
        detail = detail.where(key == selected)
    detail = detail.order_by(q.at.desc(), q.rid).offset(page * size).limit(size).subquery()
    # One database snapshot for both the full partition and the requested page,
    # including an empty page beyond the end.
    rows = db.execute(select(detail, summary.c.counts).select_from(summary)
                      .outerjoin(detail, literal(True)).order_by(detail.c.at.desc(), detail.c.rid)).mappings().all()
    counts = rows[0]["counts"] or {}
    if grouped:
        counts = {group: counts.get(group, 0) for group in COHORT_GROUPS}
    return {"metric": metric, "label": label,
            "total": counts.get(selected, 0) if selected else sum(counts.values()), "page": page, "pageSize": size,
            "outcomes": counts, "rows": [
                {"at": row["at"].isoformat(), "staffName": row["who"], "kind": "candidate", "candidateId": row["cid"],
                 "leadId": None, "name": row["cname"] or "No name", "client": row["client"], "job": row["job"],
                 "detail": detail_prefix + row["result"], **({"group": row["status"]} if grouped else {})} for row in rows if row["rid"] is not None]}


def _task_start(period):
    return datetime.min.replace(tzinfo=timezone.utc) if period.all_time else period.start


def _task_status(tasks, attempts, number, start, cutoff):
    """One outstanding reply or one open attempt, in addition to in-period completions."""
    t, r = tasks.c, attempts.c
    positions = report_pending.placements(cutoff, None, None, STOPPED_OUTCOMES,
                                         cohort_apps=select(t.app), saved_drafts=True)
    opened = (select(t.cid, t.owner, t.app, t.order_id, positions.c.stage, positions.c.at, m.Application.draft,
                     m.Application.draft_saved_at, m.Application.current_stage)
              .select_from(tasks).join(positions, positions.c.app == t.app).join(m.Application, m.Application.id == t.app)
              .where((True if number is None else positions.c.stage == number), ~select(r.rid).where(r.app == t.app, r.stage < positions.c.stage,
                                                                       _task_stopped(r)).correlate(tasks, positions).exists()).cte("task_open"))
    o = opened.c
    facts = report_stage_pending.attempts(number, cutoff, STOPPED_OUTCOMES if number is None else STOPPED_OUTCOMES[number],
                                          cohort_apps=select(t.app))
    f = facts.c
    recorded = (select(r.cid, r.owner, r.app, r.order_id, r.stage, r.at, r.rid,
                       func.coalesce(f.reason, r.outcome, "Outcome not recorded").label("result"),
                       case((r.app.is_(None), _call_stop_group(r.outcome)), (f.rid.is_not(None), "Pending"), (r.outcome == "Completed manually", "Completed"),
                            else_=case(*[(r.stage == no, _record_group(no, r.outcome, r.reason))
                                         for no in (range(1, TOTAL_STAGES + 1) if number is None else (number,))], else_="Other")).label("status"))
                .select_from(attempts).outerjoin(facts, f.rid == r.rid)
                .where((True if number is None else r.stage == number), ~select(o.app).where(o.app == r.app, o.stage == r.stage).exists(),
                       or_(and_(f.rid.is_(None), r.at >= start), f.effective)))
    saved = and_(o.current_stage == o.stage, o.draft_saved_at < cutoff, o.draft_saved_at >= o.at)
    result = case((and_(saved, func.lower(func.trim(o.draft["customReply"].astext)) == "pending"), "Pending (custom reply)"),
                  (and_(saved, o.stage == TICKET_STAGE, o.draft["ticketStatus"].astext == "pending"), "Ticket pending"),
                  else_=literal("Pending at stage ") + cast(o.stage, String) + literal(" at cutoff"))
    waiting = select(o.cid, o.owner, o.app, o.order_id, o.stage, o.at, literal("open:") + o.app, result, literal("Pending"))
    return union_all(recorded, waiting).cte("task_status")


def _task_stage_cohort(tasks, attempts, start, cutoff):
    """Carry each completion forward once, using the same candidate and placement."""
    statuses = _task_status(tasks, attempts, None, start, cutoff)
    cohort = select(statuses).where(statuses.c.stage == 1).cte("task_stage_cohort", recursive=True)
    current = cohort.c
    next_status = statuses.alias("next_status")
    following = next_status.c
    next_stage = current.stage + 1
    next_rows = (
        select(current.cid, current.owner, current.app, current.order_id, next_stage.label("stage"),
               func.coalesce(following.at, current.at).label("at"),
               func.coalesce(following.rid, literal("awaiting:") + current.rid).label("rid"),
               func.coalesce(following.result, "Awaiting next-stage result").label("result"),
               func.coalesce(following.status, "Pending").label("status"))
        .select_from(cohort.outerjoin(next_status, and_(following.cid == current.cid,
                                                       following.app == current.app,
                                                       following.stage == next_stage)))
        .where(current.status == "Completed", current.stage < TOTAL_STAGES)
    )
    return cohort.union_all(next_rows)


def _task_drill(db, metric, p, staff, client, now, zone, page, size):
    kind, which, *filters = metric.split(":", 2)
    cutoff = min(now + timedelta(microseconds=1), p.end)
    tasks = select(daily_work.all_task_candidates(daily_work.recruiter_ids(staff, include_admin=True), now, zone, client)).cte("task_members")
    attempts = _task_attempts(tasks, cutoff)
    r = attempts.c
    done = _task_done(attempts, _task_start(p))
    if which != "all":
        number = int(which)
        done = done.where(r.stage == number)
    selected = filters[0] if filters else None
    work_stage = kind == "taskDone" and which != "all"
    grouped = kind in ("taskGroup", "taskStageStatus") or work_stage
    if work_stage and selected and selected not in COHORT_GROUPS:
        done = done.where(r.outcome == selected)
        selected = None
    if kind == "taskStageStatus":
        cohort = _task_stage_cohort(tasks, attempts, _task_start(p), cutoff)
        source = select(cohort).where(cohort.c.stage == number).subquery()
    elif kind == "taskGroup":
        base = done.subquery()
        b = base.c
        target = min(number + 1, TOTAL_STAGES)
        # Follow the same placement through cutoff, including an open next stage.
        following = _task_status(tasks, attempts, target, datetime.min.replace(tzinfo=timezone.utc), cutoff)
        f = following.c
        match = and_(f.app == b.app, f.at >= b.at)
        stop = _task_stopped(b)
        result = case((stop, literal(f"Stage {number}: ") + b.outcome),
                      (f.result.is_not(None), literal(f"Stage {target}: ") + f.result),
                      else_="Next stage unconfirmed")
        status = case((b.app.is_(None), _call_stop_group(b.outcome)), (stop, _record_group(number, b.outcome, b.reason)), else_=func.coalesce(f.status, "Other"))
        source = (select(b.cid, b.owner, b.order_id, b.at, b.rid, result.label("result"), status.label("status"))
                  .select_from(base).outerjoin(following, match).subquery())
    else:
        if kind == "taskLost":
            done = done.where(_task_stopped(r))
        result = (literal("Stage ") + cast(r.stage, String) + literal(": ") + r.outcome
                  if which == "all" else r.outcome)
        done = done.add_columns(result.label("result"))
        if work_stage:
            status = case((r.app.is_(None), _call_stop_group(r.outcome)),
                          (_task_stopped(r), _record_group(number, r.outcome, r.reason)),
                          else_="Completed")
            done = done.add_columns(status.label("status"))
        source = done.subquery()
    c = source.c
    records = (select(c.at, m.User.name.label("who"), c.cid, m.Candidate.name.label("cname"), m.Company.name.label("client"),
                      m.Designation.title.label("job"), c.rid, c.result)
               .select_from(source).join(m.User, m.User.id == c.owner).join(m.Candidate, m.Candidate.id == c.cid)
               .outerjoin(m.Order, m.Order.id == c.order_id).outerjoin(m.Company, m.Company.id == m.Order.company_id)
               .outerjoin(m.Designation, m.Designation.id == m.Order.designation_id))
    if grouped:
        records = records.add_columns(c.status)
    return _outcome_page(db, records.cte(), metric, metric_label(metric), selected,
                         page, size, grouped=grouped)


def _assigned_now_rows(db, staff, client, now, zone, offset, limit):
    tasks = daily_work.all_task_candidates(daily_work.recruiter_ids(staff, include_admin=True), now, zone, client)
    t = tasks.c
    rows = db.execute(select(m.Candidate.created_at, m.User.name, t.cid, m.Candidate.name, m.Company.name,
                             m.Designation.title, t.status, func.count().over())
                      .select_from(tasks).join(m.Candidate, m.Candidate.id == t.cid).join(m.User, m.User.id == t.owner)
                      .outerjoin(m.Order, m.Order.id == t.order_id).outerjoin(m.Company, m.Company.id == m.Order.company_id)
                      .outerjoin(m.Designation, m.Designation.id == m.Order.designation_id)
                      .order_by(m.Candidate.created_at.desc(), t.cid).offset(offset).limit(limit)).all()
    return [{"at": at.isoformat(), "staffName": owner, "kind": "candidate", "candidateId": cid, "leadId": None,
             "name": name, "client": company, "job": job, "detail": status}
            for at, owner, cid, name, company, job, status, _ in rows], int(rows[0][-1]) if rows else 0


def _stuck_rows(session, number, staff_id, now, offset, limit, task_apps=None):
    """The candidates whose current stage has waited longer than STUCK_DAYS (at one stage when `number`), the longest waiting first."""
    A, C, O = m.Application, m.Candidate, m.Order
    owner = func.coalesce(C.owner_id, A.owner_id)
    since = _entered_stage()
    days = extract("epoch", literal(now, DateTime(timezone=True)) - since) / 86400.0
    admins = select(m.User.id).where(m.User.role == m.Role.admin)
    query = (select(since, m.User.name, C.id, C.name, m.Company.name, m.Designation.title, A.current_stage, days, func.count().over())
             .select_from(A).join(C, C.id == A.candidate_id).join(O, O.id == A.order_id).join(m.Company, m.Company.id == O.company_id)
             .join(m.Designation, m.Designation.id == O.designation_id).outerjoin(m.User, m.User.id == owner)
             .where(A.status == m.ApplicationStatus.active, days > STUCK_DAYS, or_(owner.is_(None), owner.not_in(admins))))
    if number:
        query = query.where(A.current_stage == number)
    if staff_id:
        query = query.where(owner == staff_id)
    if task_apps is not None:
        query = query.where(A.id.in_(task_apps))
    rows = session.execute(query.order_by(since.asc(), A.id).offset(offset).limit(limit)).all()
    return [{"at": r[0].isoformat(), "staffName": r[1] or "Unknown user", "kind": "candidate", "candidateId": r[2], "leadId": None,
             "name": r[3], "client": r[4], "job": r[5],
             "detail": f"Waiting {int(r[7])} days at stage {r[6]}: {STAGE_NOW_KEYS[r[6]][1]}"} for r in rows], (int(rows[0][8]) if rows else 0)


def _with_task_candidate_refs(db, result):
    """Read passport and agency details for candidate IDs already selected by the scoped page."""
    rows = result["rows"]
    if not rows:
        return result
    candidate = m.Candidate
    identifiers = {
        cid: (passport_no, ref)
        for cid, passport_no, ref in db.execute(
            select(candidate.id, candidate.passport_no, agency_display_expression(candidate, require_assignment=True))
            .where(candidate.id.in_({row["candidateId"] for row in rows}))
        )
    }
    for row in rows:
        row["passportNo"], row["ref"] = identifiers.get(row["candidateId"], (None, None))
    return result


def drilldown(db, viewer, metric: str, from_date, to_date, staff, client, page: int, page_size: int, zone: str, now: datetime,
              *, all_time: bool = False) -> dict:
    """The rows behind one number, newest first, in the same scope as the report."""
    label = metric_label(metric)
    if label is None:
        raise HTTPException(422, "Unknown metric.")
    now = now.astimezone(timezone.utc)
    staff = None if staff in (None, "", "all") else staff
    client = None if client in (None, "", "all") else client
    if _is_staff(viewer):
        if staff not in (None, viewer.id):
            raise HTTPException(403, "You can only see your own report.")
        staff = viewer.id

    def paged(fetch):
        rows, total = fetch(page * page_size, page_size)
        if not rows and page > 0:   # a page past the end still reports the real total
            total = fetch(0, 1)[1]
        return {"metric": metric, "label": label, "total": total, "page": page, "pageSize": page_size, "rows": rows}

    if metric == "assignedNow":
        if staff and not _is_staff(viewer) and not db.scalar(daily_work.recruiter_ids(staff, include_admin=True)):
            raise HTTPException(404, "Recruiter not found.")
        return _with_task_candidate_refs(db, paged(lambda offset, limit: _assigned_now_rows(db, staff, client, now, zone, offset, limit)))

    p = resolve_period(None, None, now, zone, all_time=True) if all_time else resolve_period(from_date, to_date, now, zone)
    if metric.startswith(("taskDone:", "taskLost:", "taskStageStatus:", "taskGroup:")):
        return _with_task_candidate_refs(db, _task_drill(db, metric, p, staff, client, now, zone, page, page_size))
    if metric.startswith("done:") and metric != "done:all":
        _, stage, *selected = metric.split(":", 2)
        source = _flow_source("done", stage, p, staff, client)
        outcome = func.coalesce(func.nullif(source.c.outcome, ""), "Outcome not recorded")
        prefix = f"Completed stage {stage}: {STAGE_NOW_KEYS[int(stage)][1]} ? "
        records = select(source, outcome.label("result")).cte("completed_records")
        return _outcome_page(db, records, metric, label, selected[0] if selected else None, page, page_size, prefix)

    if metric.startswith(("cohort:", "group:", "stageStatus:")):
        _, stage, *selected = metric.split(":", 2)
        cutoff = min(now + timedelta(microseconds=1), p.end)
        reader = _stage_status_page if metric.startswith("stageStatus:") else _cohort_page
        return reader(db, metric, int(stage), selected[0] if selected else None, p, staff, client, cutoff, page, page_size)

    lead_status = _matrix_lead_status(metric)
    if (metric == "leadsStaleUnassigned" or (lead_status and lead_status[0])) and staff:
        raise HTTPException(403, "Unassigned leads are only available in the team report.")

    def fetch(offset, limit):
        if lead_status:
            return _lead_status_rows(db, lead_status, staff, offset, limit)
        if metric in ("leadsContacted", "recruiterLeadsContacted"):
            return _lead_rows(db, p, staff, offset, limit, recruiters_only=metric == "recruiterLeadsContacted")
        if metric == "leadsAssigned":
            return _owned_lead_rows(db, staff, offset, limit)
        if metric in LEAD_LIST_METRICS:
            return _lead_list_rows(db, metric, p, staff, offset, limit, now)
        if metric in ("tasksDone", "tasksPending", "tasksOverdue"):
            return _task_rows(db, metric, p, staff, now, offset, limit)
        if metric.startswith("pending:"):
            pending = report_pending.placements(min(now + timedelta(microseconds=1), p.end), staff, client, STOPPED_OUTCOMES)
            return report_pending.detail(db, pending, metric[8:], offset, limit)
        if metric.startswith(("done:", "lost:")):
            return _flow_rows(db, metric[:4], metric[5:], p, staff, client, offset, limit)
        task_apps = None
        if client and (metric.startswith("stage:") or metric.startswith("stuck")):
            members = daily_work.all_task_candidates(daily_work.recruiter_ids(staff, include_admin=True), now, zone, client)
            task_apps = select(members.c.app)
        if metric.startswith("stage:"):
            return _stage_now_rows(db, int(metric[6:]), staff, offset, limit, zone, task_apps)
        if metric.startswith("stuck"):
            return _stuck_rows(db, int(metric[6:] or 0) if metric != "stuck" else 0, staff, now, offset, limit, task_apps)
        return _stage_rows(db, metric, p, staff, client, offset, limit)

    result = paged(fetch)
    if metric == "stuck" or metric.startswith(("stage:", "stuck:", "pending:")):
        return _with_task_candidate_refs(db, result)
    return result


# ------------------------------------------------------------------ Excel export

def export_workbook(report: dict, history_rows: list[dict] | None = None) -> bytes:
    """Summary, By staff, By day and Lead feedback as one .xlsx (the report_exports writer: text cells are inline strings). No ID numbers."""
    from app.services.report_exports import xlsx_rows

    period = report["period"]
    summary = [["Metric", "Definition", "This period", "Previous period", "Change (%)"]]
    summary += [[x["label"], x["definition"], x["value"], x["previous"], x["changePct"]] for x in report["metrics"]]
    summary += [[], ["Online interviews (included in interviews)", "", report["extra"]["interviewsOnline"]],
                ["Period", f'{period["from"]} to {period["to"]}'], ["Previous period", f'{period["previousFrom"]} to {period["previousTo"]}' if period["previousFrom"] else "none (all time)"],
                ["Generated at", report["generatedAt"]], ["Scope", report["scope"]]]

    single = period["days"] == 1
    head = ["Recruiter", "Role"] + [LABELS[k] for k in METRIC_KEYS] + [
        "Total", "Interviews online", "Interested", "Not interested", "No answer", "Wrong number", "Call back", "Other"]
    if single:
        head += ["Day closed", "Submitted at", "Note"]
    by_staff = [head]
    for s in report["staff"]:
        f = s["leadFeedback"]
        line = [s["name"], ROLE_NAMES.get(s["role"], s["role"])] + [s["metrics"][k] for k in METRIC_KEYS] + [
            s["total"], s["interviewsOnline"], f["interested"], f["notInterested"], f["noAnswer"], f["wrongNumber"], f["callback"], f["other"]]
        if single:
            line += ["Yes" if s["submitted"] else "No", s["submittedAt"] or "", s["note"] or ""]
        by_staff.append(line)

    by_day = [[{"week": "Week starting", "month": "Month starting"}.get(period["bucket"], "Date")] + [LABELS[k] for k in METRIC_KEYS]]
    for i, point in enumerate(report["metrics"][0]["series"]):
        by_day.append([point["date"]] + [x["series"][i]["value"] for x in report["metrics"]])

    lead = report["leadFeedback"]
    feedback = [["Outcome", "Leads"]] + [[x["label"], x["count"]] for x in lead["byOutcome"]]
    feedback += [[], ["Leads contacted", lead["contacted"]], ["Of them interested", lead["interested"]],
                 ["Resumes received", lead["resumesReceived"]], ["Call backs due", lead["callbacksDue"]],
                 ["Leads assigned and open", report["extra"]["leadsAssigned"]]]
    sheets = [("Summary", summary), ("By recruiter", by_staff), ("By day", by_day), ("Lead feedback", feedback)]

    # Leads & tasks: one row per person and a Total row, then the lead sheet by current status.
    tasks_on = "tasks" in report
    head = ["Recruiter", "Leads assigned", "Leads contacted", "Interested", "Not interested", "No answer", "Wrong number", "Call back",
            "Not contacted", "Assigned in period", "Not contacted in period", "Backlog (never contacted)"] \
        + (["Tasks done", "Tasks pending", "Tasks overdue"] if tasks_on else [])
    table, sums = [head], [0] * (len(head) - 1)
    for s in report["staff"]:
        f = s["leads"]
        line = [f["assigned"], f["contacted"], f["interested"], f["notInterested"], f["noAnswer"], f["wrongNumber"], f["callback"],
                f["notContacted"], f["assignedInPeriod"], f["notContactedInPeriod"], f["backlog"]] + ([s["tasks"]["done"], s["tasks"]["pending"], s["tasks"]["overdue"]] if tasks_on else [])
        sums = [a + b for a, b in zip(sums, line)]
        table.append([s["name"]] + line)
    table.append(["Total"] + sums)
    sheet = report["leadSheet"]
    table += [[], ["Lead sheet", "Leads"], ["All leads on the sheet", sheet["totalLeads"]], ["Assigned", sheet["assigned"]],
              ["Unassigned", sheet["unassigned"]], ["New leads in period", sheet["newInPeriod"]],
              ["Assigned in period", sheet["assignedInPeriod"]], ["Not contacted in period", sheet["notContactedInPeriod"]],
              ["Backlog (assigned, never contacted)", sheet["backlog"]], ["Never contacted (Lead sheet, all leads)", sheet["neverContacted"]],
              ["Unassigned: never contacted", sheet["unassignedLeads"]["neverContacted"]]] + [[f"Status: {x['label']}", x["count"]] for x in sheet["byStatus"]]
    sheets.append(("Leads & tasks", table))

    if "stages" in report:   # Stages now: candidates currently at each stage, per person
        stages = report["stages"]
        head = ["Recruiter"] + [x["label"] for x in stages["totals"]] + ["Total"]
        names = {s["id"]: s["name"] for s in report["staff"]}
        table = [head] + [[names.get(x["id"], x["id"])] + [x["counts"][str(no)] for no in range(0, TOTAL_STAGES + 1)] + [x["total"]]
                          for x in stages["perStaff"]]
        table.append(["Total"] + [x["count"] for x in stages["totals"]] + [sum(x["total"] for x in stages["perStaff"])])
        sheets.append(("Stages now", table))

    # Same columns and order as the By client table on screen; Total is the sum of exactly those. Interviews conducted (every mode) is
    # not a column of the table, so it stands after Total as a note and is not part of it.
    def column(c, key):
        return c["interviewsOnline"] if key == "interviewsOnline" else c["metrics"][key]
    by_client = [["Client"] + [CLIENT_COLUMN_LABELS.get(k) or LABELS[k] for k in CLIENT_COLUMNS] + ["Total", "Interviews conducted (all modes)"]]
    by_client += [[c["name"]] + [column(c, k) for k in CLIENT_COLUMNS] + [c["total"], c["metrics"]["interviews"]] for c in report["byClient"]]
    sheets.append(("By client", by_client))

    submitted = [["Date", "Recruiter", "Submitted at"] + [k for k in SNAPSHOT_KEYS] + ["Note"]]
    submitted += [[r["date"], r["staffName"], r["submittedAt"]] + [r["figures"][k] for k in SNAPSHOT_KEYS] + [r["note"] or ""]
                  for r in (history_rows or [])]
    sheets.append(("Submitted reports", submitted))
    return xlsx_rows(sheets)


# ------------------------------------------------------------------ Excel export of one report tab (Task report / Lead sheet report)

def _cell(value):
    """Keep a spreadsheet from running text that starts like a formula (the Travelled export's rule)."""
    if isinstance(value, str) and value[:1] in ("=", "+", "-", "@", "\t", "\r"):
        return "'" + value
    return value


def _pct(part, whole):
    return round(part / whole * 100, 1) if whole else None


def _sheet(name: str, rows: list[list]) -> dict:
    from app.services import lead_xlsx
    safe = [[_cell(v) for v in row] for row in rows]
    return {"name": name, "rows": safe, "widths": lead_xlsx.fit_widths(safe), "header": True, "freeze": True, "filter": False}


def _period_lines(report: dict) -> list[list]:
    period = report["period"]
    return [["Period", "All time" if period.get("allTime") else f'{period["from"]} to {period["to"]}'],
            ["Compared with", f'{period["previousFrom"]} to {period["previousTo"]}' if period.get("previousFrom") else "nothing (all time)"],
            ["Generated at", report["generatedAt"]]]


def task_report_workbook(report: dict) -> bytes:
    """The Task report as the screen shows it: the recruiter x stage matrix with its Stuck column and Total row, stage by stage, where candidates are
    lost, the longest waiting, and a Summary sheet. Recruiters and the MD only (the Administrator account is no row)."""
    from app.services import lead_xlsx

    insight = report.get("taskInsight") or {}
    people = sorted((r for r in report["staff"] if r["role"] not in HIDDEN_ROLES), key=lambda r: r["name"].casefold())
    per = {x["id"]: x for x in (report.get("stages") or {}).get("perStaff", [])}
    stuck = insight.get("stuckPerStaff", {})
    head = ["Recruiter", "No job"] + [f"{s.no}. {s.title}" for s in STAGES] + ["Total waiting", f"Stuck (> {STUCK_DAYS} days)"]
    matrix, sums = [head], [0] * (len(head) - 1)
    for r in people:
        counts = per.get(r["id"], {}).get("counts", {})
        line = [counts.get(str(no), 0) for no in range(0, TOTAL_STAGES + 1)]
        line += [sum(line), stuck.get(r["id"], 0)]
        sums = [a + b for a, b in zip(sums, line)]
        matrix.append([r["name"]] + line)
    matrix.append(["Total"] + sums)

    buckets = ("Completed", "Pending", "Declined", "Rejected")
    stage_counts = insight.get("taskStageCounts", {})
    stages = [["Stage", *buckets, "All"]]
    for stage in STAGES:
        counts = stage_counts.get(str(stage.no), {})
        label = "Departure" if stage.no == TOTAL_STAGES else stage.title
        stages.append([label, *(counts.get(key, 0) for key in buckets), sum(counts.values())])

    reasons = [["Why candidates were lost", "Candidates", "Previous period"]]
    reasons += [[x["label"], x["count"], x["previous"]] for x in insight.get("exitReasons", [])]
    if insight.get("exitOther"):
        reasons.append(["Other reasons", insight["exitOther"], None])
    longest = [["Candidate", "Recruiter", "Stage", "Days waiting", "Waiting since"]]
    longest += [[x["name"], x["staffName"], f'{x["stage"]}. {x["stageLabel"]}', x["days"], (x["since"] or "")[:10]]
                for x in insight.get("longest", [])]

    done, lost, waiting = insight.get("completed") or {}, insight.get("stopped") or {}, insight.get("waiting") or {}
    busiest = waiting.get("busiest") or {}
    summary = [["Figure", "Value", "Previous period"],
               ["Candidates waiting now", waiting.get("total", 0), None],
               ["Stages completed in the period", done.get("value", 0), done.get("previous")],
               ["Stopped or lost in the period", lost.get("value", 0), lost.get("previous")],
               [f"Stuck: waiting more than {STUCK_DAYS} days", waiting.get("stuck", 0), None],
               ["Busiest stage", f'{busiest["no"]}. {busiest["label"]}' if busiest else "", None],
               ["Average days waiting there", busiest.get("avgDays"), None], []] + _period_lines(report)
    work = insight.get("taskWorkDone") or {}
    names = {person["id"]: person["name"] for person in report["staff"]}
    done_head = ["Recruiter", *[f"{stage.no}. {stage.title}" for stage in STAGES], "Stages completed", "Stopped or lost"]
    done_sheet = [done_head]
    entries = [(names.get(row["id"], row["id"]), row) for row in work.get("perStaff", [])]
    priority = {"sudhagar": 0, "gayathri": 1}  # Same recruiter order as the Work done grid.
    entries.sort(key=lambda item: (priority.get(item[0].strip().casefold(), 2), item[0].casefold()))
    entries.append(("Total", work.get("totals", {})))
    for name, counts in entries:
        completed = counts.get("completed", {})
        done_sheet.append([name, *[completed.get(str(stage.no), 0) for stage in STAGES],
                           counts.get("total", 0), counts.get("lost", 0)])
    done_sheet += [[], ["Stages completed in the selected period for candidates in the All view of Tasks."]] + _period_lines(report)
    pending = insight.get("pendingAtEnd") or {"perStaff": [], "totals": {"counts": {}, "total": 0}, "notes": []}
    pending_rows = {row["id"]: row for row in pending["perStaff"]}
    pending_sheet = [["Recruiter", *[f"{s.no}. {s.title}" for s in STAGES], "Total pending"]]
    entries = [(r["name"], pending_rows[r["id"]]) for r in people if r["id"] in pending_rows]
    entries.append(("Total", pending["totals"]))
    for name, row in entries:
        pending_sheet.append([name, *[row["counts"].get(str(s.no), 0) for s in STAGES], row["total"]])
    pending_sheet += _period_lines(report) + [[note] for note in pending["notes"]]
    return lead_xlsx.build_workbook([_sheet("Work done", done_sheet), _sheet("Pending at end", pending_sheet), _sheet("Waiting now", matrix), _sheet("Stage by stage", stages),
                                     _sheet("Where candidates are lost", reasons), _sheet("Longest waiting", longest), _sheet("Summary", summary)])


def lead_report_workbook(report: dict, whole_team: bool = True) -> bytes:
    """The Lead sheet report as the screen shows it: the recruiter x lead status matrix with Interested, Conversion % and the aging count, the leads nobody
    has contacted for STALE_LEAD_DAYS days, and a Summary sheet."""
    from app.services import lead_xlsx

    sheet, insight = report["leadSheet"], report.get("leadInsight") or {}
    columns = sheet["statusColumns"]
    per = {x["id"]: x["counts"] for x in sheet["byStatusPerStaff"]}
    stale = (insight.get("stale") or {}).get("perStaff", {})
    head = ["Recruiter", "Assigned"] + [c["label"] for c in columns] + ["Contacted in the period", "Interested", "Conversion to interested (%)",
                                                                           f"Not contacted for > {STALE_LEAD_DAYS} days"]
    people = sorted((r for r in report["staff"] if r["role"] not in HIDDEN_ROLES), key=lambda r: r["name"].casefold())
    matrix, tot = [head], {"assigned": 0, "contacted": 0, "interested": 0, "stale": 0}
    status_totals = {c["key"]: 0 for c in columns}
    for r in people:
        leads, counts = r["leads"], per.get(r["id"], {})
        matrix.append([r["name"], leads["assigned"]] + [counts.get(c["key"], 0) for c in columns]
                      + [leads["contacted"], leads["interested"], _pct(leads["interested"], leads["contacted"]), stale.get(r["id"], 0)])
        tot["assigned"] += leads["assigned"]
        tot["contacted"] += leads["contacted"]
        tot["interested"] += leads["interested"]
        tot["stale"] += stale.get(r["id"], 0)
        for c in columns:
            status_totals[c["key"]] += counts.get(c["key"], 0)
    if "unassigned" in per and whole_team:
        # Match the screen: status counts of leads held by hidden owners are in Unassigned.
        hidden_ids = ["unassigned", *(r["id"] for r in report["staff"] if r["role"] in HIDDEN_ROLES)]
        counts = {c["key"]: sum(per.get(uid, {}).get(c["key"], 0) for uid in hidden_ids) for c in columns}
        unowned = (insight.get("stale") or {}).get("unassigned", 0)
        matrix.append(["Unassigned", None] + [counts.get(c["key"], 0) for c in columns] + [None, None, None, unowned])
        for c in columns:
            status_totals[c["key"]] += counts.get(c["key"], 0)
        tot["stale"] += unowned
    matrix.append(["Total", tot["assigned"]] + [status_totals[c["key"]] for c in columns]
                  + [tot["contacted"], tot["interested"], _pct(tot["interested"], tot["contacted"]), tot["stale"]])

    aging = [["Lead", "Recruiter", "Waiting since", "Days waiting"]]
    aging += [[x["name"], x["staffName"], x["since"] or "", x["days"]] for x in insight.get("aging", [])]

    prev, before = sheet.get("previous") or {}, insight.get("previous") or {}
    notint = {x["key"]: x["count"] for x in report["leadFeedback"]["byOutcome"]}.get("notInterested", 0)
    contacted, interested = report["leadFeedback"]["contacted"], report["leadFeedback"]["interested"]
    summary = [["Figure", "Value", "Previous period"],
               ["New leads in the period", sheet["newInPeriod"], prev.get("newInPeriod")],
               ["Contacted", contacted, prev.get("contacted")],
               ["Interested", interested, before.get("interested")],
               ["Not interested", notint, before.get("notInterested")],
               ["Needs a follow-up now", report["leadFeedback"]["callbacksDue"], None],
               ["Conversion, contacted to interested (%)", _pct(interested, contacted),
                _pct(before.get("interested", 0), prev.get("contacted", 0)) if before and prev.get("contacted") else None],
               [f"Not contacted for more than {STALE_LEAD_DAYS} days", (insight.get("stale") or {}).get("total", 0), None], []] + _period_lines(report)
    return lead_xlsx.build_workbook([_sheet("Leads by status", matrix), _sheet("Aging leads", aging), _sheet("Summary", summary)])
