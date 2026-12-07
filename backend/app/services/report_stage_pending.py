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


def _valid_at(stage, end):
    reopen = _reopenings(stage)
    return and_(~reopen.where(m.AuditEntry.at < end).exists(),
                or_(func.coalesce(stage.reopened_reason, "") == "", reopen.where(m.AuditEntry.at >= end).exists()))


def _legacy_review_obtained(stage, end):
    visa = aliased(m.ApplicationStage)
    return (select(visa.data["googleReview"].astext == "true")
            .where(visa.application_id == stage.application_id, visa.stage == VISA_STAGE,
                   visa.completed_at < end, _valid_at(visa, end))
            .order_by(visa.attempt.desc(), visa.completed_at.desc(), visa.id.desc())
            .limit(1).correlate(stage).scalar_subquery())


def attempts(number, end, stop_outcomes):
    """All pending-marked records up to the cutoff, with their effective-at-cutoff flag.
    Keeping the superseded IDs also prevents an old pending answer reappearing as a completion.
    """
    s = m.ApplicationStage
    data = s.data
    reasons = [(func.lower(func.trim(data["customReply"].astext)) == "pending", "Pending (custom reply)"),
               (func.lower(func.trim(s.outcome)) == "pending", "Pending")]
    if number == ADVANCE_STAGE:
        # Mirror advance_status: a legacy "no" is pending only without a positive recorded amount.
        raw = data["amount"].astext
        amount = func.coalesce(s.amount, case((raw.op("~")(r"^[0-9]+(\.[0-9]+)?$"), cast(raw, Numeric))), 0)
        legacy = and_(data["advanceStatus"].astext.is_(None), data["collected"].astext == "no", amount <= 0)
        reasons.append((or_(s.outcome == "Advance pending", data["advanceStatus"].astext == "pending", legacy), "Advance pending"))
    elif number == PCC_STAGE:
        reasons.append((or_(s.outcome == "PCC pending", data["pccStatus"].astext == "pending"), "PCC pending"))
    elif number == REVIEW_STAGE:
        missing = and_(func.coalesce(data["googleReview"].astext, "") != "true",
                       func.coalesce(data["file"]["id"].astext, "") == "", ~func.coalesce(_legacy_review_obtained(s, end), False))
        reasons.append((and_(s.outcome.in_(("Completed manually", "Review pending")), missing), "Review pending"))
    elif number == TICKET_STAGE:
        reasons.append((or_(data["ticketStatus"].astext == "pending", s.outcome == "Ticket pending"), "Ticket pending"))
    elif number == MEDICAL_STAGE:
        reasons.append((s.outcome == "Unfit: reapplying", "Unfit: reapplying"))

    reason = case(*reasons)
    newer = aliased(m.ApplicationStage)
    superseded = select(newer.id).where(newer.application_id == s.application_id, newer.stage == number,
                                         newer.completed_at < end, newer.attempt > s.attempt).correlate(s).exists()
    return (select(s.id.label("rid"), s.application_id.label("app"), s.completed_at.label("at"),
                   func.coalesce(s.completed_by, s.owner_id).label("owner"), reason.label("reason"),
                   and_(_valid_at(s, end), ~superseded).label("effective"))
            .where(s.stage == number, s.completed_at < end, reason.is_not(None),
                   func.coalesce(s.outcome, "").not_in(sorted(stop_outcomes | {"Declined", "Rejected"})),
                   func.coalesce(data["stop"].astext, "") == "").cte("recorded_pending"))
