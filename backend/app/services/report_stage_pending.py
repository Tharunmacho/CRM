"""Recorded stage replies that still represent outstanding work at a report cutoff."""
from sqlalchemy import Integer, Numeric, and_, case, cast, func, or_, select
from sqlalchemy.orm import aliased

from app.db import models as m
from app.domain.stages import ADVANCE_STAGE, MEDICAL_STAGE, PCC_STAGE, REVIEW_STAGE, TICKET_STAGE, VISA_STAGE


def _reopenings(stage):
    audit = m.AuditEntry
    return select(audit.id).where(
        audit.entity_type == "application", audit.entity_id == stage.application_id,
        or_(audit.action.like("Reopened stage %"), audit.action == "Reopened application"),
        cast(audit.meta["stage"].astext, Integer) <= stage.stage, audit.at >= stage.completed_at,
    ).correlate(stage)


def valid_at(stage, end):
    reopen = _reopenings(stage)
    return and_(~reopen.where(m.AuditEntry.at < end).exists(),
                or_(func.coalesce(stage.reopened_reason, "") == "", reopen.where(m.AuditEntry.at >= end).exists()))


def _legacy_review_obtained(stage, end):
    visa = aliased(m.ApplicationStage)
    return (select(visa.data["googleReview"].astext == "true")
            .where(visa.application_id == stage.application_id, visa.stage == VISA_STAGE,
                   visa.completed_at < end, valid_at(visa, end))
            .order_by(visa.attempt.desc(), visa.completed_at.desc(), visa.id.desc())
            .limit(1).correlate(stage).scalar_subquery())


def attempts(number, end, stop_outcomes, *, cohort_apps=None):
    """All pending-marked records up to the cutoff, with their effective-at-cutoff flag.
    Keeping the superseded IDs also prevents an old pending answer reappearing as a completion.
    """
    s = m.ApplicationStage
    data = s.data
    reasons = [(func.lower(func.trim(data["customReply"].astext)) == "pending", "Pending (custom reply)"),
               (func.lower(func.trim(s.outcome)) == "pending", "Pending")]
    def add(stage, condition, label):
        reasons.append((and_(s.stage == stage, condition), label))

    if number in (None, ADVANCE_STAGE):
        # Mirror advance_status: a legacy "no" is pending only without a positive recorded amount.
        raw = data["amount"].astext
        amount = func.coalesce(s.amount, case((raw.op("~")(r"^[0-9]+(\.[0-9]+)?$"), cast(raw, Numeric))), 0)
        legacy = and_(data["advanceStatus"].astext.is_(None), data["collected"].astext == "no", amount <= 0)
        add(ADVANCE_STAGE, or_(s.outcome == "Advance pending", data["advanceStatus"].astext == "pending", legacy), "Advance pending")

    if number in (None, PCC_STAGE):
        add(PCC_STAGE, or_(s.outcome == "PCC pending", data["pccStatus"].astext == "pending"), "PCC pending")

    if number in (None, REVIEW_STAGE):
        missing = and_(func.coalesce(data["googleReview"].astext, "") != "true",
                       func.coalesce(data["file"]["id"].astext, "") == "", ~func.coalesce(_legacy_review_obtained(s, end), False))
        add(REVIEW_STAGE, and_(s.outcome.in_(("Completed manually", "Review pending")), missing), "Review pending")

    if number in (None, TICKET_STAGE):
        add(TICKET_STAGE, or_(data["ticketStatus"].astext == "pending", s.outcome == "Ticket pending"), "Ticket pending")

    if number in (None, MEDICAL_STAGE):
        add(MEDICAL_STAGE, s.outcome == "Unfit: reapplying", "Unfit: reapplying")


    reason = case(*reasons)
    scope = [] if cohort_apps is None else [s.application_id.in_(cohort_apps)]
    newer = aliased(m.ApplicationStage)
    superseded = select(newer.id).where(newer.application_id == s.application_id, newer.stage == s.stage,
                                         newer.completed_at < end, newer.attempt > s.attempt).correlate(s).exists()
    stop = (or_(*(and_(s.stage == no, s.outcome.in_(sorted(values))) for no, values in stop_outcomes.items() if values))
            if number is None else s.outcome.in_(sorted(stop_outcomes)))
    return (select(s.id.label("rid"), s.application_id.label("app"), s.completed_at.label("at"),
                   func.coalesce(s.completed_by, s.owner_id).label("owner"), reason.label("reason"),
                   and_(valid_at(s, end), ~superseded).label("effective"))
            .where(*scope, (True if number is None else s.stage == number), s.completed_at < end, reason.is_not(None),
                   ~func.coalesce(stop, False), func.coalesce(s.outcome, "").not_in(("Declined", "Rejected")),
                   func.coalesce(data["stop"].astext, "") == "").cte("recorded_pending"))
