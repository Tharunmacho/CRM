"""Client status: per client (and job), the candidates the client approved and where each one is with their papers.

It is the recruiter's own Excel sheet, so the recruiter can tell a client "how many passports and visas we have":

    S.No | Name of the Candidate | Position approved for | Passport No. | PP Exp Dt | D.O.B | Contact No | Ref
         | Original PP | Offer | Signed offer | Visa

Nothing on it is typed: every cell is read from what the CRM already stores.

Which rows: one per placement (application) the client approved, that is a placement past the interview result (stage 4
answered "Selected", so its current stage is 5 or later) that is still in progress, plus the ones that travelled (deployed).
Closed placements (withdrawn, declined, not travelling, visa rejected...) are left out, even when they were closed after the
selection: the sheet is what the agency can still deliver. An in-progress placement of a candidate marked not interested is left
out too (the client tracker's rule).

* Name / Contact No / D.O.B / Passport No. / PP Exp Dt: the candidate's profile (name, phone, dob, passport_no, passport_expiry).
  Dates are written as the sheet writes them, 06.03.2034.
* Position approved for: the order's job title (designation).
* Ref: the candidate's referral agency (the assignment form's agency value, see agency_display), else how the candidate came
  (Email, WhatsApp, Walk-in, Referral, Other).
* Original PP: "Recd" once the Passport stage (7) is completed (or the placement is past it / travelled).
* Offer: the day the Offer letter stage (5) was completed, 22.10.26 ("Recd" when the placement is past it without a record).
* Signed offer: "Recd" once the Offer letter stage has the candidate's agreement or the signed offer file (or is past it).
* Visa: "Recd" once the Visa stage (10) is completed (or the placement is past it / travelled).

Who sees what: Admin and MD every placement (and may narrow to one recruiter); a recruiter only the placements they own.

Management history reuses the sheet fields for dated stage completions, current stage starts and recorded travel.

Cost: two reads run side by side (the placements, and their stage 5 / 7 / 10 records), whatever the number of rows; the
filters, the counts and the S.No numbering are worked out in memory.
"""
from __future__ import annotations

from collections import defaultdict
from datetime import date, datetime, timezone
from typing import Annotated, Literal
from zoneinfo import ZoneInfo

from fastapi import HTTPException, Query
from sqlalchemy import func, null, or_, select
from sqlalchemy.orm import Session, aliased

from app.core.roles import is_admin_level
from app.db.models import (
    Application, ApplicationStage, ApplicationStatus, Candidate, CandidateStatus, Company, Designation, Order, Remark, Task, User,
)
from app.domain.stages import ADVANCE_STAGE, PASSPORT_STAGE, TOTAL_STAGES, VISA_STAGE, stage_by_no
from app.services.agency_display import agency_display_expression
from app.services import daily_work
from app.services.advance_text import advance_status
from app.services.client_tracker import STAGE_WORDS, current_stage_task_start, placement_day, recorded_travel_day
from app.services.parallel_reads import parallel_reads
from app.services.response_cache import cached, scope_of

OFFER_STAGE = 5
SELECTED_FROM_STAGE = OFFER_STAGE    # stage 4 answered "Selected" moves the placement on to the offer letter
COLUMNS = ("S.No", "DOC", "Client", "Candidate", "Passport", "Job title", "Agency", "Status", "Remarks")
RECEIVED = "Recd"
COUNT_KEYS = (("offers", "offer"), ("signedOffers", "signedOffer"), ("passports", "originalPassport"), ("visas", "visa"))

TOPICS = ("applications", "candidates", "orders", "companies", "designations", "reference_agencies", "users", "tasks", "remarks")
SECONDS = 30


def _text(value) -> str:
    return " ".join(str(value or "").split())


def sheet_date(value, *, short_year: bool = False) -> str:
    """06.03.2034 (or 22.10.26 with `short_year`); blank for nothing."""
    if not isinstance(value, date):
        return ""
    return value.strftime("%d.%m.%y" if short_year else "%d.%m.%Y")


# ------------------------------------------------------------------------------------------------ filters

class Filters:
    def __init__(self, client_id: str | None = None, order_id: str | None = None, owner_id: str | None = None, q: str | None = None, stage: int | None = None,
                 month: str | None = None, from_date: date | None = None, to_date: date | None = None, missing: str | None = None,
                 process: str | None = None, travelled: bool = False):
        self.client_id = _text(client_id) or None
        self.order_id = _text(order_id) or None
        self.owner_id = _text(owner_id) or None
        self.q = _text(q).lower() or None
        self.stage = stage
        self.month = month
        self.from_day = from_date.isoformat() if from_date else None
        self.to_day = to_date.isoformat() if to_date else None
        self.missing = missing
        self.process = process
        self.travelled = travelled

    def keeps(self, row: dict) -> bool:
        if self.travelled and not row["travelled"]:
            return False
        if self.stage is not None and (row["travelled"] or row["stageNo"] != self.stage):
            return False
        day = row["movementDay"]
        if self.from_day and (not day or day < self.from_day):
            return False
        if self.to_day and (not day or day > self.to_day):
            return False
        if self.missing == "passport" and (row["travelled"] or not row["applicationId"] or row["originalPassport"]):
            return False
        if self.missing == "advance" and (row["travelled"] or not row["advanceMissing"]):
            return False
        if self.month and row["movementMonth"] != self.month:
            return False
        if self.client_id and row["clientId"] != self.client_id:
            return False
        if self.order_id and row["orderId"] != self.order_id:
            return False
        if self.owner_id and row["ownerId"] != self.owner_id:
            return False
        if self.q:
            fields = ("name", "position", "passportNo", "contact", "ref", "client")
            if self.process == "history":
                fields += ("stageLabel", "status")
            haystack = " ".join(str(row[key] or "") for key in fields).lower()
            digits = "".join(ch for ch in self.q if ch.isdigit())
            if self.q not in haystack and not (len(digits) >= 4 and digits in "".join(ch for ch in row["contact"] if ch.isdigit())):
                return False
        return True


def query_filters(clientId: str | None = None, orderId: str | None = None, ownerId: str | None = None, q: str | None = None,
                  stage: Annotated[int | None, Query(ge=1, le=TOTAL_STAGES)] = None,
                  month: Annotated[str | None, Query(pattern=r"^[0-9]{4}-(0[1-9]|1[0-2])$")] = None,
                  from_date: Annotated[date | None, Query(alias="from")] = None,
                  to_date: Annotated[date | None, Query(alias="to")] = None,
                  missing: Literal["passport", "advance"] | None = None,
                  process: Literal["current", "history"] | None = None, travelled: bool = False) -> Filters:
    if from_date and to_date and from_date > to_date:
        raise HTTPException(422, "From date must be on or before To date.")
    return Filters(clientId, orderId, ownerId, q, stage, month, from_date, to_date, missing, process, travelled)


# ------------------------------------------------------------------------------------------------ reading

def _scope(user: User, include_early: bool) -> list:
    clauses = [
        or_(Application.status == ApplicationStatus.deployed,
            (Application.status == ApplicationStatus.active) & (Candidate.status != CandidateStatus.not_interested)),
    ]
    if not include_early:
        clauses.append(Application.current_stage >= SELECTED_FROM_STAGE)
    if not is_admin_level(user):
        clauses.append(Candidate.owner_id == user.id)
    return clauses


def read_rows(db: Session, user: User, zone: str, *, include_early: bool = False, current: bool = False,
              history: bool = False) -> list[dict]:
    """Visible placements in sheet order, cached by visibility and whether the earlier stages are included."""
    now = datetime.now(timezone.utc)
    key = ("client-status", scope_of(db), None if is_admin_level(user) else user.id, zone, include_early, current, history,
           daily_work.agency_today(now, zone) if current else None)
    return cached(key, TOPICS, SECONDS, lambda: _read_rows(db, user, zone, include_early, now, current, history))


def _read_rows(db: Session, user: User, zone: str, include_early: bool, now: datetime, current: bool, history: bool) -> list[dict]:
    owner = aliased(User)
    scope = _scope(user, include_early)
    latest_remark = (select(Remark.body).join(Task, Task.id == Remark.task_id)
                     .where(Task.application_id == Application.id, Remark.deleted_at.is_(None),
                            Remark.cleared_at.is_(None), Remark.kind == "remark")
                     .order_by(Remark.created_at.desc(), Remark.id.desc()).limit(1)
                     .correlate(Application).scalar_subquery())
    mapped_at = func.coalesce(Application.created_at, Candidate.created_at)
    if history:
        members = select(Application.candidate_id.label("cid"), Application.id.label("app")).union_all(
            daily_work.standalone_prescreen_candidates().add_columns(null())).subquery()
        base = (select().select_from(members).join(Candidate, Candidate.id == members.c.cid)
                .outerjoin(Application, Application.id == members.c.app))
        mapped_at = func.coalesce(Application.created_at, Candidate.prescreen_reopened_at, Candidate.created_at)
    elif current:
        owners = daily_work.recruiter_ids(include_admin=True) if is_admin_level(user) else [user.id]
        members = select(daily_work.all_task_candidates(owners, now, zone, current_only=True)).cte("current_members")
        base = (select().select_from(members).join(Candidate, Candidate.id == members.c.cid)
                .outerjoin(Application, Application.id == members.c.app))
        app_ids = select(members.c.app)
    else:
        base = select().select_from(Application).join(Candidate, Candidate.id == Application.candidate_id).where(*scope)
        app_ids = select(Application.id).join(Candidate, Candidate.id == Application.candidate_id).where(*scope)

    placements = (
        base.add_columns(Application.id, Candidate.id, Application.order_id, Candidate.owner_id, owner.name,
               Application.current_stage, Application.status, Candidate.name, Candidate.phone, Candidate.dob, Candidate.passport_no,
               Candidate.passport_expiry, agency_display_expression(require_assignment=True).label("agency"), Company.id, Company.name,
               func.coalesce(Designation.title, Candidate.job_title), Order.ref, mapped_at,
               current_stage_task_start(), Application.commencement_date, latest_remark)
        .outerjoin(Order, Order.id == Application.order_id)
        .outerjoin(Company, Company.id == Order.company_id)
        .outerjoin(Designation, Designation.id == Order.designation_id)
        .outerjoin(owner, owner.id == Candidate.owner_id))
    stages = (select(ApplicationStage.application_id, ApplicationStage.stage, ApplicationStage.attempt, ApplicationStage.completed_at,
                     ApplicationStage.outcome, ApplicationStage.data, ApplicationStage.amount)
              .join(Application, Application.id == ApplicationStage.application_id))
    if history:
        credited_user = aliased(User)
        credited_id = func.coalesce(ApplicationStage.completed_by, ApplicationStage.owner_id)
        stages = stages.add_columns(
            ApplicationStage.id, ApplicationStage.reopened_reason, credited_id, credited_user.name,
        ).outerjoin(credited_user, credited_user.id == credited_id)
    else:
        stages = stages.where(or_(ApplicationStage.stage.in_((OFFER_STAGE, ADVANCE_STAGE, PASSPORT_STAGE, VISA_STAGE, TOTAL_STAGES)),
                         ApplicationStage.stage == Application.current_stage - 1),
                     ApplicationStage.reopened_reason.is_(None),
                     ApplicationStage.application_id.in_(app_ids))
    found, stage_rows = parallel_reads(db, lambda s: s.execute(placements).all(), lambda s: s.execute(stages).all())
    if history:
        return assemble_history(found, stage_rows, zone)
    return assemble(found, stage_rows, zone)


def _signed(outcome, data: dict) -> bool:
    return (_text(outcome).lower() == "agreed" or data.get("result") == "agreed" or data.get("obtained") == "yes"
            or bool(data.get("file")))


def assemble(found, stage_rows, zone: str) -> list[dict]:
    tz = ZoneInfo(zone)
    latest: dict[tuple[str, int], tuple] = {}   # (application, stage) -> its newest completed record
    for application_id, stage, attempt, completed_at, outcome, data, amount in stage_rows:
        current = latest.get((application_id, stage))
        if current is None or (attempt, completed_at) > (current[0], current[1]):
            latest[(application_id, stage)] = (attempt, completed_at, outcome, data or {}, amount)
    rows = []
    for (app_id, candidate_id, order_id, owner_id, owner_name, stage_no, status, name, phone, dob, passport_no, passport_expiry,
         agency, company_id, company, job, order_ref, mapped_at, task_start, doc, remarks) in found:
        stage_no = stage_no or 1
        travelled = getattr(status, "value", status) == "deployed"

        def done(stage: int) -> bool:
            return (app_id, stage) in latest or travelled or (stage_no or 0) > stage

        previous = latest.get((app_id, stage_no - 1))
        ticket = latest.get((app_id, TOTAL_STAGES))
        travel_day = recorded_travel_day(ticket[3].get("travelDate")) if ticket else None
        day = placement_day(stage_no, travelled, travel_day, task_start, mapped_at, previous[1] if previous else None, tz)
        advance = latest.get((app_id, ADVANCE_STAGE))
        advance_missing = stage_no >= ADVANCE_STAGE and (not advance or advance_status(advance[3], advance[4]) != "collected")

        offer = latest.get((app_id, OFFER_STAGE))
        offer_day = ""
        if offer and isinstance(offer[1], datetime):
            moment = offer[1] if offer[1].tzinfo else offer[1].replace(tzinfo=ZoneInfo("UTC"))
            offer_day = sheet_date(moment.astimezone(tz).date(), short_year=True)
        elif done(OFFER_STAGE):
            offer_day = RECEIVED
        signed = (offer is not None and _signed(offer[2], offer[3])) or (offer is None and done(OFFER_STAGE))
        rows.append({
            "applicationId": app_id, "candidateId": candidate_id, "orderId": order_id, "clientId": company_id,
            "client": _text(company), "orderRef": _text(order_ref), "ownerId": owner_id, "owner": _text(owner_name),
            "name": _text(name), "position": _text(job), "passportNo": _text(passport_no).upper(),
            "passportExpiry": sheet_date(passport_expiry), "dob": sheet_date(dob), "contact": _text(phone),
            "ref": _text(agency),
            "originalPassport": RECEIVED if done(PASSPORT_STAGE) else "",
            "offer": offer_day, "signedOffer": RECEIVED if signed else "",
            "visa": RECEIVED if done(VISA_STAGE) else "",
            "stageNo": stage_no, "travelled": travelled, "movementDay": day, "movementMonth": day[:7] if day else None,
            "doc": sheet_date(doc), "status": "Travelled" if travelled else STAGE_WORDS.get(stage_no, ""),
            "remarks": _text(remarks), "advanceMissing": advance_missing,
        })
    rows.sort(key=lambda r: (r["client"].lower(), r["position"].lower(), r["name"].lower(), r["candidateId"], r["applicationId"] or ""))
    return rows


def assemble_history(found, stage_rows, zone: str) -> list[dict]:
    tz = ZoneInfo(zone)
    completed = defaultdict(list)
    tickets = {}
    for record in stage_rows:
        app_id, stage, attempt, _, outcome, _, _, _, reopened, _, _ = record
        if not reopened and outcome != "Unfit: reapplying":
            completed[app_id].append(record)
        if stage == TOTAL_STAGES and (app_id not in tickets or attempt > tickets[app_id].attempt):
            tickets[app_id] = record

    placements = {(placement[0], placement[1]): placement for placement in found}
    rows = assemble(found, [record[:7] for records in completed.values() for record in records], zone)
    events = []
    for row in rows:
        app_id, candidate_id = row["applicationId"], row["candidateId"]
        placement = placements[(app_id, candidate_id)]
        for _, stage, _, moment, outcome, data, _, record_id, _, actor_id, actor_name in completed[app_id]:
            day = moment.astimezone(tz).date().isoformat()
            event = _activity(row, f"completed:{record_id}", stage, day, _text(outcome) or "Completed")
            event.update(
                ownerId=actor_id, owner=_text(actor_name), completion=True, activityKind="Stage completed",
                offer=day if stage == OFFER_STAGE and outcome in ("Agreed", "Declined") else "",
                signedOffer=RECEIVED if stage == OFFER_STAGE and (outcome == "Agreed" or (data or {}).get("result") == "agreed") else "",
                originalPassport=RECEIVED if stage == PASSPORT_STAGE and outcome == "Collected" else "",
                visa=RECEIVED if stage == VISA_STAGE and outcome == "Arrived" else "",
            )
            events.append(event)

        if (app_id is None or placement.status == ApplicationStatus.active) and row["movementDay"]:
            activity_id = f"current:{app_id}:{row['stageNo']}" if app_id else f"prescreen:{candidate_id}"
            events.append(_activity(row, activity_id, row["stageNo"], row["movementDay"], row["status"]))

        # Like the Travelled report, choose the latest ticket attempt before checking whether it was reopened.
        ticket = tickets.get(app_id)
        if row["travelled"]:
            day = recorded_travel_day((ticket.data or {}).get("travelDate")) if ticket and not ticket.reopened_reason else None
            events.append(_activity(row, f"travel:{app_id}", TOTAL_STAGES, day, "Travelled", travelled=True))

    return sorted(events, key=lambda event: (event["movementDay"] or "", event["activityId"]), reverse=True)


def _activity(row: dict, activity_id: str, stage: int, day: str | None, status: str, *, travelled: bool = False) -> dict:
    return {**row, "completion": False, "activityKind": "Travelled" if travelled else "In progress", "offer": "", "signedOffer": "", "originalPassport": "", "visa": "",
            "activityId": activity_id, "stageNo": stage, "stageLabel": stage_by_no(stage).title,
            "movementDay": day, "movementMonth": day[:7] if day else None, "status": status, "travelled": travelled}


# ------------------------------------------------------------------------------------------------ the answer

def counts(rows: list[dict]) -> dict:
    result = {"selected": sum(row.get("completion", True) for row in rows)}
    for key, field in COUNT_KEYS:
        result[key] = sum(1 for row in rows if row[field])
    return result


def build(rows: list[dict], wanted: Filters, user: User) -> dict:
    """The rows the filters keep, numbered 1..N, their counts, and the clients / jobs / recruiters the pickers offer."""
    kept = [{"sNo": number, **row} for number, row in enumerate((row for row in rows if wanted.keeps(row)), 1)]
    clients = sorted({(row["clientId"], row["client"]) for row in rows if row["clientId"]}, key=lambda pair: (pair[1].lower(), pair[0]))
    orders: dict[str, dict] = {}
    for row in rows:
        if not row["orderId"]:
            continue
        label = row["position"] + (f" ({row['orderRef']})" if row["orderRef"] else "")
        orders.setdefault(row["orderId"], {"id": row["orderId"], "label": label, "clientId": row["clientId"]})
    recruiters = sorted({(row["ownerId"], row["owner"] or "Unassigned") for row in rows if row["ownerId"]},
                        key=lambda pair: (pair[1].lower(), pair[0])) if is_admin_level(user) else []
    return {
        "columns": list(COLUMNS), "rows": kept, "total": len(kept), "counts": counts(kept),
        "clients": [{"id": cid, "name": name} for cid, name in clients],
        "months": sorted({row["movementMonth"] for row in rows if row["movementMonth"]}, reverse=True),
        "orders": sorted(orders.values(), key=lambda item: (item["label"].lower(), item["id"])),
        "recruiters": [{"id": rid, "name": name} for rid, name in recruiters],
    }
