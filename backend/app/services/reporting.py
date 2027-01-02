"""Authorized operational reports with explicit event dates and ownership.

No aggregate comes from the browser's shared Data Bank. Dates use the agency's
timezone, and every report applies the same organizational filters. Waiting in a
stage is not a rejection. Historical task events retain the owner at the event.
"""
from __future__ import annotations

from collections import Counter, defaultdict
from dataclasses import dataclass
from datetime import date, datetime, time, timedelta, timezone
from decimal import Decimal
from statistics import mean
from zoneinfo import ZoneInfo

from fastapi import HTTPException
from sqlalchemy import JSON, func, or_, select

from app.core.config import get_settings
from app.core.roles import is_admin_level
from app.db import models as m
from app.services.order_label import order_label
from app.domain.stages import ADVANCE_STAGE, STAGES as WORKFLOW_STAGES


STAGES = [stage.title for stage in WORKFLOW_STAGES]
REASONS = {"prescreen_failed": "Failed the first screening", "not_interested": "Not interested",
           "resume_not_received": "Resume not received", "interview_rejected": "Interview rejected",
           "medical_unfit": "Not medically fit", "unmapped": "Removed from the order",
           "changed_job": "Moved to another job", "offer_declined": "Offer declined", "offer_not_received": "Offer not received",
           "stage_rejected": "Rejected", "stage_declined": "Candidate declined", "interview_not_possible": "Interview not possible",
           "passport_not_available": "Passport not available", "advance_not_paid": "Advance not paid", "visa_rejected": "Visa rejected",
           "visa_stamping_refused": "Visa stamping refused", "not_travelling": "Not travelling",
           "pcc_not_cleared": "PCC not cleared"}
SOURCE_LABELS = {"email": "Email", "whatsapp": "WhatsApp", "walk_in": "Walk-in",
                 "referral": "Referral", "other": "Other"}


def value(raw):
    return getattr(raw, "value", raw)


def aware(raw):
    if isinstance(raw, str):
        raw = datetime.fromisoformat(raw.replace("Z", "+00:00"))
    return raw.replace(tzinfo=timezone.utc) if raw.tzinfo is None else raw


def owner(row, snapshot="owner_id", fallback=None):
    return row.get(snapshot) or (fallback or {}).get("owner_id")


@dataclass(frozen=True)
class Filters:
    from_date: date
    to_date: date
    client_id: str | None = None
    order_id: str | None = None
    designation_id: str | None = None
    staff_id: str | None = None

    def authorize(self, user):
        if self.from_date > self.to_date:
            raise HTTPException(422, "The start date must be on or before the end date.")
        if value(user.role) == "staff" and self.staff_id not in (None, user.id):
            raise HTTPException(403, "Recruiters can only see their own numbers.")
        return Filters(self.from_date, self.to_date, self.client_id, self.order_id,
                       self.designation_id, user.id if value(user.role) == "staff" else self.staff_id)


def read_reporting_data(db, filters: Filters | None = None, zone=None):
    """Read report inputs without changing historical attribution.

    An authorized period bounds events and execution tasks. Latest effective
    stages are selected BEFORE date filtering, preserving superseded receipts.
    The SQL projection has exact full-response parity with the original reader
    across 60 real-PostgreSQL role/date/relation cases in
    test_reporting_read_projection, including reopened attempts and old tasks
    referenced by current events. Omitting filters preserves the original reader.
    """
    fields = {
        "users": (m.User, "id name role active"),
        "clients": (m.Client, "id name"),
        "companies": (m.Company, "id client_id name"),
        "designations": (m.Designation, "id title"),
        "orders": (m.Order, "id company_id designation_id openings status created_at"),
        "candidates": (m.Candidate, "id ref name owner_id intake_owner_id created_at source source_detail intake_origin"),
        "applications": (m.Application, "id candidate_id order_id owner_id current_stage status closure_reason created_at updated_at closed_at"),
        "stages": (m.ApplicationStage, "id application_id stage attempt data outcome amount amount_currency owner_id completed_by completed_at reopened_reason"),
        "tasks": (m.Task, "id title candidate_id application_id stage owner_id created_at completed_at cancelled_at due_at sla_started_at escalated escalated_at"),
        "events": (m.TaskEvent, "id task_id candidate_id owner_id kind occurred_at"),
        "remarks": (m.Remark, "id task_id author_id created_at"),
    }
    # One statement sees a consistent committed snapshot across all tables and
    # avoids twelve round trips to a remotely hosted PostgreSQL instance.
    if filters is not None:
        tz = ZoneInfo(zone or get_settings().agency_timezone)
        start = datetime.combine(filters.from_date, time.min, tzinfo=tz)
        end = datetime.combine(filters.to_date + timedelta(days=1), time.min, tzinfo=tz)
        events_in_period = (m.TaskEvent.occurred_at >= start, m.TaskEvent.occurred_at < end)
        event_tasks = select(m.TaskEvent.task_id).where(*events_in_period)
    collections = []
    for name, (model, names) in fields.items():
        columns = [getattr(model, field) for field in names.split()]
        if name == "users":  # the hidden "Former user" account keeps resolving old names but is never listed or counted
            columns.append(_hidden_user().label("hidden"))
        if filters is not None and name == "stages":
            columns = [func.json_build_object("result", model.data["result"], "amount", model.data["amount"],
                "currency", model.data["currency"], "advanceStatus", model.data["advanceStatus"]).label("data") if field.key == "data" else field for field in columns]
        query = select(*columns)
        if filters is not None:
            if name == "events":
                query = query.where(*events_in_period)
            elif name == "tasks":
                # Do not filter by current task owner: historical stage/event
                # ownership can differ after reassignment.
                query = query.where(or_((m.Task.completed_at >= start) & (m.Task.completed_at < end), m.Task.id.in_(event_tasks)))
            elif name == "stages":
                query = (query.where(or_(model.reopened_reason.is_(None), model.reopened_reason == ""))
                    .distinct(model.application_id, model.stage)
                    .order_by(model.application_id, model.stage, model.attempt.desc(), model.completed_at.desc()))
            elif name == "remarks":
                # Report missed-update totals use persisted events, not remarks.
                query = query.where(False)
        elif name == "remarks":
            query = query.where(m.Remark.deleted_at.is_(None))   # a deleted note is not an update
        rows = query.subquery(name)
        collections.append(select(func.json_agg(func.row_to_json(rows.table_valued()), type_=JSON)).scalar_subquery().label(name))
    mail = select(m.MailMessage.id, m.MailAccount.address).join(m.MailAccount, m.MailAccount.id == m.MailMessage.account_id)
    if filters is not None:
        # Account attribution follows candidate intake date, never message date.
        # Other messages cannot affect this period's source-account totals.
        mail = mail.where(select(m.Candidate.id).where(m.Candidate.source == m.Source.email,
            m.Candidate.created_at >= start, m.Candidate.created_at < end,
            func.coalesce(m.Candidate.intake_origin, m.Candidate.source_detail) == "email_message:" + m.MailMessage.id).exists())
    mail = mail.subquery("mail_sources")
    collections.append(select(func.json_agg(func.row_to_json(mail.table_valued()), type_=JSON)).scalar_subquery().label("mailSources"))
    return {key: rows or [] for key, rows in db.execute(select(*collections)).mappings().one().items()}


def _hidden_user():
    """SQL: this account is the "Former user" system account or an old tombstone (never a person to list)."""
    return or_(*(m.User.email.like(f"%@{domain}") for domain in m.HIDDEN_EMAIL_DOMAINS))


def sees_team(user):
    """Admin and MD see the whole team on the dashboard; staff only their own work."""
    return is_admin_level(user)


OVERVIEW_STAGES = (4, 5, 10, 12, 13)  # stage 4 feeds "selected"; 5, 10, 12, 13 feed the pipeline overview cards


def read_dashboard_data(db, user, staff_id=None, zone=None, now=None):
    """One fresh projection of operational data, excluding historical report input."""
    if not sees_team(user) and staff_id not in (None, user.id):
        raise HTTPException(403, "Only an admin or MD can change which recruiter the dashboard shows.")
    scope = staff_id if sees_team(user) else user.id
    zone = zone or get_settings().agency_timezone
    today = aware(now or datetime.now(timezone.utc)).astimezone(ZoneInfo(zone)).date()
    start = datetime.combine(today, time.min, ZoneInfo(zone))
    end = datetime.combine(today + timedelta(days=1), time.min, ZoneInfo(zone))
    open_tasks = (m.Task.completed_at.is_(None), m.Task.cancelled_at.is_(None))
    if scope:
        open_tasks += (m.Task.owner_id.in_([scope, user.id]),)
    apps = select(m.Application.id)
    if scope:
        apps = apps.where(m.Application.candidate_id.in_(select(m.Candidate.id).where(m.Candidate.owner_id == scope)))
    fields = {
        "users": (m.User, "id name"), "clients": (m.Client, "id name"),
        "companies": (m.Company, "id client_id name"), "designations": (m.Designation, "id title"),
        "orders": (m.Order, "id company_id designation_id openings status created_at"),
        "candidates": (m.Candidate, "id name owner_id created_at source"),
        "applications": (m.Application, "id candidate_id order_id current_stage status created_at"),
        "tasks": (m.Task, "id title candidate_id application_id stage owner_id created_at due_at sla_started_at escalated"),
        "remarks": (m.Remark, "task_id author_id created_at"),
    }
    collections = []
    for name, (model, names) in fields.items():
        query = select(*(getattr(model, field) for field in names.split()), *((_hidden_user().label("hidden"),) if name == "users" else ()))
        if name == "applications":
            query = query.where(m.Application.id.in_(apps))
        elif name == "tasks":
            query = query.where(*open_tasks)
        elif name == "remarks":
            query = query.join(m.Task, m.Task.id == m.Remark.task_id).where(*open_tasks, m.Remark.deleted_at.is_(None),
                m.Remark.author_id == m.Task.owner_id, m.Remark.created_at >= start, m.Remark.created_at < end)
        rows = query.subquery(name)
        collections.append(select(func.json_agg(func.row_to_json(rows.table_valued()), type_=JSON)).scalar_subquery().label(name))
    # The effective interview result (stage 4) and the offer / visa / ticket receipts (5, 10, 11, 12) feed the
    # dashboard's counts. Never transfer stage attachments, remarks, receipts or other stage payloads.
    clean = (m.ApplicationStage.reopened_reason.is_(None)) | (m.ApplicationStage.reopened_reason == "")
    stages = (select(m.ApplicationStage.application_id, m.ApplicationStage.stage, m.ApplicationStage.attempt,
        func.json_build_object("result", m.ApplicationStage.data["result"].astext).label("data"), m.ApplicationStage.completed_at)
        .where(m.ApplicationStage.application_id.in_(apps), m.ApplicationStage.stage.in_(OVERVIEW_STAGES), clean)
        .distinct(m.ApplicationStage.application_id, m.ApplicationStage.stage)
        .order_by(m.ApplicationStage.application_id, m.ApplicationStage.stage, m.ApplicationStage.attempt.desc(), m.ApplicationStage.completed_at.desc())
        .subquery("stages"))
    collections.append(select(func.json_agg(func.row_to_json(stages.table_valued()), type_=JSON)).scalar_subquery().label("stages"))
    # When each placement last moved (any stage), for the "idle" card.
    moves = (select(m.ApplicationStage.application_id, func.max(m.ApplicationStage.completed_at).label("completed_at"))
        .where(m.ApplicationStage.application_id.in_(apps), clean).group_by(m.ApplicationStage.application_id).subquery("last_moves"))
    collections.append(select(func.json_agg(func.row_to_json(moves.table_valued()), type_=JSON)).scalar_subquery().label("lastMoves"))
    return {key: rows or [] for key, rows in db.execute(select(*collections)).mappings().one().items()}


def _effective_stages(stages):
    effective = defaultdict(dict)
    for row in stages:
        if row.get("reopened_reason"):
            continue
        current = effective[row["application_id"]].get(row["stage"])
        if current is None or (row["attempt"], aware(row["completed_at"])) > (current["attempt"], aware(current["completed_at"])):
            effective[row["application_id"]][row["stage"]] = row
    return effective


SELECTED_PAST_STAGE = 4  # stage 4 is "Interview result": past it, the client has picked the candidate


def order_counts(applications):
    """The one definition of an order's matched / selected / deployed numbers (PRD p.2 "Active orders").

    The PRD names the three numbers but does not define them, so: matched = applications still active on the
    order (not closed, not yet deployed); selected = active applications past stage 4; deployed = applications
    that finished the ticket stage (13). Closed applications never count. The frontend keeps the same rule in
    frontend/src/features/jobs/order-counts.ts, so the dashboard, reports, client page, order page and order
    cards all show identical numbers.
    """
    statuses = [(value(app["status"]), app["current_stage"]) for app in applications]
    return {"matched": sum(status == "active" for status, _ in statuses),
            "selected": sum(status == "active" and stage > SELECTED_PAST_STAGE for status, stage in statuses),
            "deployed": sum(status == "deployed" for status, _ in statuses)}


OVERVIEW_ITEM_LIMIT = 200  # rows listed per overview card; the counts are always the full numbers
OFFER_STAGE, VISA_STAGE, REVIEW_STAGE, STAMPING_STAGE, TICKET_STAGE = 5, 10, 11, 12, 13


def _last_moves(data):
    """When each placement last completed a stage: the compact dashboard read sends it, the full read derives it."""
    if "lastMoves" in data:
        return {row["application_id"]: aware(row["completed_at"]) for row in data["lastMoves"] if row.get("completed_at")}
    moves = {}
    for row in data["stages"]:
        if row.get("reopened_reason") or not row.get("completed_at"):
            continue
        at = aware(row["completed_at"])
        moves[row["application_id"]] = max(at, moves.get(row["application_id"], at))
    return moves


def pipeline_overview(data, apps, candidates, now):
    """The dashboard's four pipeline cards: offer letter, visa, departure and idle placements.

    One definition for every role: `apps` is already limited to the viewer's scope (the staff member's own
    candidates, or the team / the chosen person for admin and MD). Stage records that were reopened never
    count. Per card the headline `current` is the number of ACTIVE placements waiting right now; the other
    numbers are history. Idle uses the weekly staff report's own rule (an active placement with no stage
    completed for STUCK_DAYS or more; one that never completed a stage is measured from when it was created), so
    both screens show the same people.
      offer      current = active at stage 5;                issued = stage 5 completed
      visa       current = active at stage 10, 11 or 12;     received = stage 10 completed, stamped = stage 12 completed
      departure  current = active at stage 13 (ticket);      departed = deployed placements
      idle       count = active placements with no progress for STUCK_DAYS+ days; longestDays = the oldest wait
    `items` lists the placements behind each number, waiting ones first (longest wait first), capped at
    OVERVIEW_ITEM_LIMIT; `itemsTotal` is the uncapped list length.
    """
    from app.services.staff_weekly import STUCK_DAYS

    effective = _effective_stages(data["stages"])
    moves = _last_moves(data)
    orders = {o["id"]: o for o in data["orders"]}
    companies = {c["id"]: c for c in data["companies"]}
    clients = {c["id"]: c for c in data["clients"]}
    designations = {d["id"]: d for d in data["designations"]}
    users = {u["id"]: u for u in data["users"]}

    def row(app, state, since):
        order = orders.get(app["order_id"], {})
        company = companies.get(order.get("company_id"), {})
        candidate = candidates.get(app["candidate_id"], {})
        stage_no = app["current_stage"]
        status = value(app["status"])
        days = max(0, (now - since).days)
        return {"applicationId": app["id"], "candidateId": app["candidate_id"], "candidate": candidate.get("name", ""),
                "orderId": app["order_id"], "order": _order_label(order, companies, designations),
                "designation": designations.get(order.get("designation_id"), {}).get("title", ""),
                "company": company.get("name", ""), "client": clients.get(company.get("client_id"), {}).get("name", ""),
                "stage": stage_no, "stageLabel": "Travelled" if status == "deployed" else STAGES[stage_no - 1],
                "status": status, "state": state, "ownerId": candidate.get("owner_id"),
                "owner": users.get(candidate.get("owner_id"), {}).get("name", ""),
                "since": since.isoformat(), "days": days}

    def finished(app, *numbers):
        times = [aware(effective[app["id"]][n]["completed_at"]) for n in numbers if n in effective.get(app["id"], {})]
        return max(times) if times else None

    def pack(waiting, done, extra):
        # Waiting placements first, longest wait first; then finished ones, newest first.
        waiting.sort(key=lambda r: (r["since"], r["applicationId"]))
        done.sort(key=lambda r: (r["since"], r["applicationId"]), reverse=True)
        rows = waiting + done
        return {**extra, "itemsTotal": len(rows), "items": rows[:OVERVIEW_ITEM_LIMIT]}

    offer_w, offer_d, visa_w, visa_d, ticket_w, ticket_d, idle = [], [], [], [], [], [], []
    issued = received = stamped = 0
    idle_before = now - timedelta(days=STUCK_DAYS)
    for app in apps:
        status, stage_no = value(app["status"]), app["current_stage"]
        active = status == "active"
        last = moves.get(app["id"]) or aware(app["created_at"])
        offered, got_visa, got_stamp = finished(app, OFFER_STAGE), finished(app, VISA_STAGE), finished(app, STAMPING_STAGE)
        issued += offered is not None
        received += got_visa is not None
        stamped += got_stamp is not None
        if active and stage_no == OFFER_STAGE:
            offer_w.append(row(app, "current", last))
        elif offered:
            offer_d.append(row(app, "done", offered))
        if active and stage_no in (VISA_STAGE, REVIEW_STAGE, STAMPING_STAGE):
            visa_w.append(row(app, "current", last))
        elif got_visa or got_stamp:
            visa_d.append(row(app, "done", finished(app, VISA_STAGE, STAMPING_STAGE)))
        if active and stage_no == TICKET_STAGE:
            ticket_w.append(row(app, "current", last))
        elif status == "deployed":
            ticket_d.append(row(app, "done", finished(app, TICKET_STAGE) or last))
        if active and last < idle_before:
            idle.append(row(app, "current", last))
    idle.sort(key=lambda r: (r["since"], r["applicationId"]))
    return {
        "idleDays": STUCK_DAYS,
        "offer": pack(offer_w, offer_d, {"current": len(offer_w), "issued": issued}),
        "visa": pack(visa_w, visa_d, {"current": len(visa_w), "received": received, "stamped": stamped}),
        "departure": pack(ticket_w, ticket_d, {"current": len(ticket_w), "departed": len(ticket_d)}),
        "idle": {"count": len(idle), "longestDays": idle[0]["days"] if idle else 0, "itemsTotal": len(idle), "items": idle[:OVERVIEW_ITEM_LIMIT]},
    }


def _order_label(order, companies, designations) -> str:
    """An order is named by its job and company ("Welder · Al Noor"), never by a number."""
    return order_label(designations.get(order.get("designation_id"), {}).get("title"), companies.get(order.get("company_id"), {}).get("name"))


def _order_rows(orders, cohort, companies, clients, designations, effective, staff_id, inside):
    by_order = defaultdict(list)
    for app in cohort:
        by_order[app["order_id"]].append(app)
    output = []
    for order in orders:
        order_apps = by_order[order["id"]]
        if not order_apps and (staff_id or not inside(order["created_at"])):
            continue
        company = companies.get(order["company_id"], {})
        output.append({"id": order["id"], "company": company.get("name", ""),
            "client": clients.get(company.get("client_id"), {}).get("name", ""),
            "designation": designations.get(order["designation_id"], {}).get("title", ""),
            "status": value(order["status"]), "openings": order["openings"], **order_counts(order_apps)})
    return output


def report_data(data, user, filters: Filters, zone=None, now=None):
    filters = filters.authorize(user)
    zone = zone or get_settings().agency_timezone
    tz = ZoneInfo(zone)
    now = aware(now or datetime.now(timezone.utc))
    start = datetime.combine(filters.from_date, time.min, tzinfo=tz)
    end = datetime.combine(filters.to_date + timedelta(days=1), time.min, tzinfo=tz)
    inside = lambda raw: bool(raw and start <= aware(raw) < end)
    staff_matches = lambda who: not filters.staff_id or who == filters.staff_id
    candidates = {row["id"]: row for row in data["candidates"]}
    companies = {row["id"]: row for row in data["companies"]}
    clients = {row["id"]: row for row in data["clients"]}
    designations = {row["id"]: row for row in data["designations"]}
    users = {row["id"]: row for row in data["users"]}
    orders = {row["id"]: row for row in data["orders"]}
    applications = {row["id"]: row for row in data["applications"]}
    # A repeated stage contributes once to its current effective result.
    effective = _effective_stages(data["stages"])

    def order_matches(order):
        if not order:
            return False
        company = companies.get(order["company_id"], {})
        return (not filters.client_id or company.get("client_id") == filters.client_id) and (
            not filters.order_id or order["id"] == filters.order_id) and (
            not filters.designation_id or order["designation_id"] == filters.designation_id)

    matching_orders = {key for key, order in orders.items() if order_matches(order)}
    related = {app["candidate_id"] for app in applications.values() if app["order_id"] in matching_orders}
    relational_filter = bool(filters.client_id or filters.order_id or filters.designation_id)
    candidate_matches = lambda cid: not relational_filter or cid in related
    app_owner = lambda app: owner(app, fallback=candidates.get(app["candidate_id"]))
    app_scope = [app for app in applications.values() if app["order_id"] in matching_orders and staff_matches(app_owner(app))]
    cohort = [app for app in app_scope if inside(app["created_at"])]
    intake = [c for c in candidates.values() if inside(c["created_at"]) and candidate_matches(c["id"])
              and staff_matches(owner(c, "intake_owner_id", c))]

    pipeline = []
    for no, title in enumerate(STAGES, 1):
        reached = [app for app in cohort if app["current_stage"] >= no or no in effective.get(app["id"], {})]
        closed = sum(value(app["status"]) == "closed" and app["current_stage"] == no for app in reached)
        waiting = sum(value(app["status"]) == "active" and app["current_stage"] == no for app in reached)
        passed = sum(app["current_stage"] > no or value(app["status"]) == "deployed" for app in reached)
        pipeline.append({"stage": no, "label": title, "reached": len(reached), "active": waiting,
                         "progressed": passed, "closed": closed,
                         "dropOffPercent": round(closed / len(reached) * 100, 1) if reached else 0})
    # Drop-off BETWEEN stages (same definition as the screen's stageDropOff): candidates that reached
    # stage n but never reached stage n + 1. The last stage has no next stage, so these are null.
    for index, row in enumerate(pipeline):
        following = pipeline[index + 1] if index + 1 < len(pipeline) else None
        if following is None:
            row["lostToNext"] = row["lostToNextPercent"] = None
            continue
        lost = max(0, row["reached"] - following["reached"])
        row["lostToNext"] = lost
        # Round half up to one decimal, like the screen (integer arithmetic avoids float drift).
        row["lostToNextPercent"] = (lost * 2000 + row["reached"]) // (2 * row["reached"]) / 10 if row["reached"] else 0

    def task_matches(task):
        if not staff_matches(task["owner_id"]):
            return False
        app = applications.get(task.get("application_id"))
        return app["order_id"] in matching_orders if app else candidate_matches(task["candidate_id"])

    scoped_tasks = [t for t in data["tasks"] if task_matches(t)]
    task_by_id = {t["id"]: t for t in data["tasks"]}
    completed = [t for t in scoped_tasks if t.get("completed_at") and not t.get("cancelled_at") and inside(t["completed_at"])]
    events = []
    for event in data["events"]:
        task = task_by_id.get(event["task_id"], {})
        app = applications.get(task.get("application_id"))
        relation_matches = app["order_id"] in matching_orders if app else candidate_matches(event.get("candidate_id"))
        if inside(event["occurred_at"]) and staff_matches(event["owner_id"]) and relation_matches:
            events.append(event)
    completed_tasks_by_stage = defaultdict(list)
    for task in data["tasks"]:
        if task.get("application_id") and task.get("completed_at"):
            completed_tasks_by_stage[(task["application_id"], task.get("stage"), aware(task["completed_at"]))].append(task)
    durations = []
    for app in applications.values():
        if app["order_id"] not in matching_orders:
            continue
        for no, record in effective.get(app["id"], {}).items():
            who = record.get("owner_id") or app_owner(app)
            if not inside(record["completed_at"]) or not staff_matches(who):
                continue
            matching_tasks = completed_tasks_by_stage[(app["id"], no, aware(record["completed_at"]))]
            if not matching_tasks:
                # No fabricated duration for imported/legacy stages without an execution task.
                continue
            task = max(matching_tasks, key=lambda t: aware(t["created_at"]))
            hours = (aware(record["completed_at"]) - aware(task["created_at"])).total_seconds() / 3600
            if hours >= 0:
                durations.append({"ownerId": who, "stage": no, "hours": hours})
    staff = []
    staff_ids = {u["id"] for u in users.values() if value(u["role"]) == "staff" and staff_matches(u["id"])}
    staff_ids.update(t["owner_id"] for t in completed if t["owner_id"])
    staff_ids.update(e["owner_id"] for e in events if e["owner_id"])
    staff_ids -= {uid for uid, u in users.items() if u.get("hidden")}
    for uid in sorted(staff_ids, key=lambda key: users.get(key, {}).get("name", key)):
        own_durations = [d["hours"] for d in durations if d["ownerId"] == uid]
        staff.append({"id": uid, "name": users.get(uid, {}).get("name", "Former user"),
                      "assigned": sum(owner(c, "intake_owner_id", c) == uid for c in intake),
                      "completedTasks": sum(t["owner_id"] == uid for t in completed),
                      "averageStageHours": round(mean(own_durations), 2) if own_durations else None,
                      "durationSamples": len(own_durations),
                      "escalations": sum(e["owner_id"] == uid and e["kind"] == "escalation" for e in events),
                      "missedUpdates": sum(e["owner_id"] == uid and e["kind"] == "missed_update" for e in events)})
    stage_hours = []
    for no, title in enumerate(STAGES, 1):
        samples = [d["hours"] for d in durations if d["stage"] == no]
        stage_hours.append({"stage": no, "label": title, "completed": len(samples),
                            "averageHours": round(mean(samples), 2) if samples else None})

    sources = [{"source": key, "label": label, "count": sum(value(c["source"]) == key for c in intake)}
               for key, label in SOURCE_LABELS.items()]
    mail_sources = {row["id"]: row["address"] for row in data.get("mailSources", [])}
    def source_account(candidate):
        detail = candidate.get("intake_origin") or candidate.get("source_detail") or ""
        if detail.startswith("email_message:"):
            return mail_sources.get(detail.split(":", 1)[1], "Account not recorded")
        return detail if detail and not candidate.get("intake_origin") else "Account not recorded"
    accounts = Counter(source_account(c) for c in intake if value(c["source"]) == "email")
    source_accounts = [{"account": account, "count": count} for account, count in sorted(accounts.items())]
    order_rows = _order_rows((order for order in orders.values() if order["id"] in matching_orders),
        cohort, companies, clients, designations, effective, filters.staff_id, inside)

    # Rejections and receipts use the date of the actual terminal/collection event,
    # allowing a long-running application created before this period to contribute.
    rejection_counts = Counter()
    receipts = []
    for app in applications.values():
        if app["order_id"] not in matching_orders:
            continue
        records = effective.get(app["id"], {})
        terminal = records.get(app["current_stage"])
        if value(app["status"]) == "closed" and staff_matches((terminal or {}).get("owner_id") or app_owner(app)):
            # The closing event: `closed_at`; a row closed before that column existed falls back on its closing stage record, then its last update.
            closed_at = app.get("closed_at") or (terminal["completed_at"] if terminal else app["updated_at"])
            if inside(closed_at):
                rejection_counts[(app["current_stage"], value(app.get("closure_reason")) or "unknown")] += 1
        record = records.get(ADVANCE_STAGE)
        if not record or not inside(record["completed_at"]) or not staff_matches(record.get("owner_id") or app_owner(app)):
            continue
        if (record.get("data") or {}).get("advanceStatus") == "pending":
            continue  # an advance still to be collected is not a collection (its amount is only the one expected)
        amount = record.get("amount")
        if amount is None:
            amount = (record.get("data") or {}).get("amount")
        try:
            amount = Decimal(str(amount))
        except Exception:
            continue
        if not amount.is_finite() or amount <= 0:
            continue
        currency = record.get("amount_currency") or (record.get("data") or {}).get("currency") or "UNSPECIFIED"
        candidate = candidates.get(app["candidate_id"], {})
        receipts.append({"id": record["id"], "candidateId": app["candidate_id"], "candidate": candidate.get("name", ""),
                         "orderId": app["order_id"], "order": _order_label(orders[app["order_id"]], companies, designations),
                         "date": aware(record["completed_at"]).astimezone(tz).date().isoformat(),
                         "month": aware(record["completed_at"]).astimezone(tz).strftime("%Y-%m"),
                         "amount": str(amount.quantize(Decimal("0.01"))), "currency": currency})
    totals = defaultdict(Decimal)
    monthly = defaultdict(Decimal)
    for receipt in receipts:
        totals[receipt["currency"]] += Decimal(receipt["amount"])
        monthly[(receipt["month"], receipt["currency"])] += Decimal(receipt["amount"])

    option_owner = user.id if value(user.role) == "staff" else None
    own_apps = [app for app in applications.values() if not option_owner or app_owner(app) == option_owner]
    option_orders = [order for order in orders.values() if not option_owner or any(a["order_id"] == order["id"] for a in own_apps)]
    company_ids = {o["company_id"] for o in option_orders}
    client_ids = {companies[cid]["client_id"] for cid in company_ids if cid in companies}
    designation_ids = {o["designation_id"] for o in option_orders}
    notes = ["Pipeline and order counts include candidates who were added to an order during the chosen dates. Openings are the total number of places on each order.",
             "Sources and assigned candidates are counted by the day the candidate arrived and the recruiter they were first given to. Completed tasks, time spent in each stage, rejections and moves to the next stage are counted by the day they happened.",
             "The client, order and job title filters show only the candidates and tasks linked to matching orders. Candidates who are waiting are shown separately from those whose application was closed.",
             "If an older record does not show who owned it, we use the current owner. We cannot rebuild history from before tracking began. A stage with no timing records is left blank, not counted as zero."]
    return {
        "generatedAt": now.isoformat(), "timezone": zone,
        "filters": {"fromDate": filters.from_date.isoformat(), "toDate": filters.to_date.isoformat(),
                    "clientId": filters.client_id, "orderId": filters.order_id,
                    "designationId": filters.designation_id, "staffId": filters.staff_id},
        "notes": notes,
        "summary": {"applications": len(cohort), "active": sum(value(a["status"]) == "active" for a in cohort),
                    "deployed": sum(value(a["status"]) == "deployed" for a in cohort), "intake": len(intake)},
        "options": {"clients": [{"id": r["id"], "label": r["name"]} for r in clients.values() if not option_owner or r["id"] in client_ids],
                    "orders": [{"id": r["id"], "label": _order_label(r, companies, designations)} for r in option_orders],
                    "designations": [{"id": r["id"], "label": r["title"]} for r in designations.values() if not option_owner or r["id"] in designation_ids],
                    "staff": [{"id": r["id"], "label": r["name"]} for r in users.values() if not r.get("hidden") and (not option_owner or r["id"] == option_owner)]},
        "pipeline": pipeline, "staff": staff, "stageHours": stage_hours, "sources": sources,
        "accounts": source_accounts, "orders": order_rows,
        "rejections": [{"stage": stage, "reason": reason, "label": REASONS.get(reason, reason), "count": count}
                       for (stage, reason), count in sorted(rejection_counts.items())],
        "advances": sorted(receipts, key=lambda r: (r["date"], r["id"]), reverse=True),
        "advanceTotals": [{"currency": currency, "amount": str(amount)} for currency, amount in sorted(totals.items())],
        "advanceMonths": [{"month": month, "currency": currency, "amount": str(amount)} for (month, currency), amount in sorted(monthly.items())],
    }


def dashboard_data(data, user, staff_id=None, zone=None, now=None):
    """Admin and MD see the team (optionally one person); staff land on their own workload."""
    if not sees_team(user) and staff_id not in (None, user.id):
        raise HTTPException(403, "Only an admin or MD can change which recruiter the dashboard shows.")
    scope = staff_id if sees_team(user) else user.id
    now = aware(now or datetime.now(timezone.utc))
    zone = zone or get_settings().agency_timezone
    tz = ZoneInfo(zone)
    today = now.astimezone(tz).date()
    candidates = {c["id"]: c for c in data["candidates"]}
    own_candidates = [c for c in candidates.values() if not scope or c.get("owner_id") == scope]
    own_ids = {c["id"] for c in own_candidates}
    apps = [a for a in data["applications"] if a["candidate_id"] in own_ids]
    today_candidates = [c for c in own_candidates if aware(c["created_at"]).astimezone(tz).date() == today]
    tasks = [t for t in data["tasks"] if not t.get("completed_at") and not t.get("cancelled_at") and (not scope or t["owner_id"] in (scope, user.id))]
    task_owners = {t["id"]: t["owner_id"] for t in data["tasks"]}
    remarks_today = {r["task_id"] for r in data["remarks"] if r.get("author_id") == task_owners.get(r["task_id"])
                     and aware(r["created_at"]).astimezone(tz).date() == today}
    orders = {o["id"]: o for o in data["orders"]}
    users = {u["id"]: u for u in data["users"]}
    task_rows = []
    for task in tasks:
        due = aware(task.get("due_at") or (aware(task.get("sla_started_at") or task["created_at"]) + timedelta(hours=48)))
        candidate = candidates.get(task["candidate_id"], {})
        task_rows.append({"id": task["id"], "title": task["title"], "candidateId": task["candidate_id"],
                          "candidate": candidate.get("name", ""), "applicationId": task.get("application_id"),
                          "stage": task.get("stage"), "ownerId": task["owner_id"],
                          "owner": users.get(task["owner_id"], {}).get("name", ""),
                          "dueAt": due.isoformat(), "overdue": due < now,
                          "dueToday": due.astimezone(tz).date() == today,
                          "escalated": bool(task.get("escalated")), "notUpdated": task["id"] not in remarks_today})
    task_rows.sort(key=lambda t: (aware(t["dueAt"]), t["id"]))
    scoped_task_rows = [t for t in task_rows if not scope or t["ownerId"] == scope]
    # Share the order definitions without calculating six unused reports. Current
    # candidate ownership governs the desk; reports retain historical ownership.
    start = datetime(1970, 1, 1, tzinfo=tz)
    end = datetime.combine(today + timedelta(days=1), time.min, tzinfo=tz)
    inside = lambda raw: bool(raw and start <= aware(raw) < end)
    companies_by_id = {c["id"]: c for c in data["companies"]}
    designations_by_id = {d["id"]: d for d in data["designations"]}
    active_orders = _order_rows((order for order in orders.values() if value(order["status"]) == "open"),
        [app for app in apps if inside(app["created_at"])],
        companies_by_id, {c["id"]: c for c in data["clients"]},
        designations_by_id, _effective_stages(data["stages"]), scope, inside)
    active_apps = [a for a in apps if value(a["status"]) == "active"]
    return {"generatedAt": now.isoformat(), "timezone": zone, "date": today.isoformat(), "staffId": scope,
            "staffOptions": [{"id": u["id"], "label": u["name"]} for u in users.values() if not u.get("hidden")] if sees_team(user) else [],
            "today": {"total": len(today_candidates), **{key: sum(value(c["source"]) == key for c in today_candidates) for key in SOURCE_LABELS}},
            "taskCounts": {"open": len(scoped_task_rows), "dueToday": sum(t["dueToday"] for t in scoped_task_rows),
                           "overdue": sum(t["overdue"] for t in scoped_task_rows), "escalated": sum(t["escalated"] for t in scoped_task_rows),
                           "notUpdated": sum(t["notUpdated"] for t in scoped_task_rows)},
            "pipeline": [{"stage": n, "label": title, "count": sum(a["current_stage"] == n for a in active_apps),
                          "applications": [{"id": a["id"], "candidateId": a["candidate_id"],
                                            "candidate": candidates[a["candidate_id"]]["name"],
                                            "order": _order_label(orders.get(a["order_id"], {}), companies_by_id, designations_by_id)}
                                           for a in active_apps if a["current_stage"] == n]}
                         for n, title in enumerate(STAGES, 1)],
            "orders": active_orders, "tasks": scoped_task_rows,
            "myTasks": [t for t in task_rows if t["ownerId"] == user.id],
            "overview": pipeline_overview(data, apps, candidates, now)}
