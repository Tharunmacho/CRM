"""One placement per open numbered stage immediately before a report cutoff."""
from collections import defaultdict

from sqlalchemy import Integer, and_, case, cast, func, literal, or_, select, union_all

from app.core.roles import ADMIN_LEVEL_VALUES
from app.db import models as m
from app.domain.stages import TOTAL_STAGES


NOTES = [
    "Pending covers numbered placement stages. Unmapped candidates have no placement stage.",
    "Mapping opens stage 1. Later stages use recorded completions and dated reopenings. "
    "Missing stage history can leave imported placements uncounted.",
    "Ownership uses recorded transfers when available. Missing assignment history can affect recruiter attribution.",
    "For an unfinished or future day the snapshot uses the latest available records.",
]


def placements(end, staff, client, stopped_outcomes, *, cohort_apps=None, saved_drafts=False):
    A, S, T, E, H = m.Application, m.ApplicationStage, m.Task, m.TaskEvent, m.AuditEntry
    C, O = m.Candidate, m.Order
    # Each dated transition records the stage that became pending (0 means closed).
    def transition(app, at, stage, priority):
        return select(app.label("app"), at.label("at"), stage.label("stage"), literal(priority).label("priority")).where(at < end)

    mapped = transition(A.id, A.created_at, literal(1), 0)
    stopped = or_(*(and_(S.stage == n, S.outcome.in_(sorted(values))) for n, values in stopped_outcomes.items() if values))
    stage_after = case((stopped, 0), (S.outcome == "Unfit: reapplying", S.stage),
                       (S.stage == TOTAL_STAGES, 0), else_=S.stage + 1)
    recorded = transition(S.application_id, S.completed_at, stage_after, 2)
    reopened = transition(H.entity_id, H.at, cast(H.meta["stage"].astext, Integer), 4).where(
        H.entity_type == "application", or_(H.action.like("Reopened stage %"), H.action == "Reopened application"))
    ended = transition(H.entity_id, H.at, literal(0), 3).where(
        H.entity_type == "application", H.action.in_(["Unmapped candidate", "Changed the job before prescreening",
            "Candidate not interested at the initial call: taken off the order",
            "Candidate rejected at the initial call: taken off the order"]))
    closed = transition(A.id, A.closed_at, literal(0), 3)
    transitions = [mapped, recorded, closed, ended, reopened]
    if saved_drafts:
        # A dated draft establishes the stage even for imports with no preceding attempt.
        transitions.append(transition(A.id, A.draft_saved_at, A.current_stage, 1).where(
            A.status == m.ApplicationStatus.active, A.draft.is_not(None)))
        transitions.append(transition(H.entity_id, H.at, cast(H.meta["stage"].astext, Integer), 1).where(
            H.entity_type == "application", H.action.like("Saved stage % draft")))
    events = union_all(*transitions).subquery()
    last = (select(events).distinct(events.c.app)
            .order_by(events.c.app, (events.c.priority > 0).desc(), events.c.at.desc(), events.c.priority.desc(), events.c.stage.desc()).subquery())
    tasks = (select(T.application_id.label("app"), T.id, T.created_at, T.owner_id, T.stage)
             .where(T.stage.is_not(None), T.created_at < end,
                    or_(T.completed_at.is_(None), T.completed_at >= end),
                    or_(T.cancelled_at.is_(None), T.cancelled_at >= end))
             .distinct(T.application_id).order_by(T.application_id, T.created_at.desc(), T.id).subquery())
    old_owner = (select(E.meta["fromOwnerId"].astext).where(
        E.task_id == tasks.c.id, E.kind == "assignment", E.occurred_at >= end,
        E.meta["fromOwnerId"].astext.is_not(None)).order_by(E.occurred_at, E.id).limit(1).correlate(tasks).scalar_subquery())
    candidate_owner = (select(func.coalesce(H.meta["fromUserId"].astext, H.meta["fromOwnerId"].astext))
                       .where(H.entity_type == "candidate", H.entity_id == C.id, H.at >= end,
                              or_(H.meta["fromUserId"].astext.is_not(None), H.meta["fromOwnerId"].astext.is_not(None)))
                       .order_by(H.at, H.id).limit(1).correlate(C).scalar_subquery())
    who = func.coalesce(old_owner, tasks.c.owner_id, candidate_owner, C.owner_id, A.owner_id)
    # Mapping starts stage 1. A task or an imported current-stage pointer alone
    # cannot establish that the preceding stage was completed.
    mapped_only = last.c.priority == 0
    unsupported = and_(mapped_only, or_(tasks.c.stage > 1,
                                        and_(A.updated_at < end, A.current_stage > 1)))
    # Stage renumbering can leave later stages already completed when an earlier
    # one is finished. Mirror workflow advancement past those retained attempts.
    numbers = select(func.generate_series(1, TOTAL_STAGES).label("n")).subquery()
    # A later reopen clears attempts at and beyond its target. Use the dated
    # event because reopened_reason may have been written after this cutoff.
    superseded = select(H.id).where(
        H.entity_type == "application", H.entity_id == S.application_id,
        or_(H.action.like("Reopened stage %"), H.action == "Reopened application"),
        H.at >= S.completed_at, H.at < end, cast(H.meta["stage"].astext, Integer) <= S.stage,
    ).correlate(S).exists()
    completed = select(S.id).where(
        S.application_id == A.id, S.stage == numbers.c.n, S.completed_at < end,
        ~superseded,
        S.outcome.is_distinct_from("Unfit: reapplying"),
    ).correlate(A, numbers).exists()
    outstanding = (select(func.min(numbers.c.n)).where(numbers.c.n >= last.c.stage, ~completed)
                   .correlate(A, last).scalar_subquery())
    stage = case((last.c.priority == 2, outstanding), else_=last.c.stage)
    q = (select(A.id.label("app"), C.id.label("cid"), who.label("owner"), stage.label("stage"),
                last.c.at.label("at"), A.order_id)
         .select_from(A).join(C, C.id == A.candidate_id).join(last, last.c.app == A.id).outerjoin(tasks, tasks.c.app == A.id)
         .where(A.created_at < end, last.c.stage.between(1, TOTAL_STAGES), stage.is_not(None),
             ~func.coalesce(unsupported, False),
             ~and_(A.updated_at < end, A.status != m.ApplicationStatus.active, A.updated_at >= last.c.at)))
    if cohort_apps is not None:
        # The previous completion already established scope. An unassigned placement
        # or a transfer to an administrator still has an outcome for that recruiter.
        return q.where(A.id.in_(cohort_apps)).subquery()
    q = q.join(m.User, m.User.id == who).where(m.User.role.not_in(sorted(ADMIN_LEVEL_VALUES)))
    if staff:
        q = q.where(m.User.id == staff)
    if client:
        q = q.join(O, O.id == A.order_id).where(O.company_id == client)
    return q.subquery()


def matrix(groups, shown):
    by_owner = defaultdict(dict)
    for who, stage, count in groups:
        by_owner[who][stage] = count
    rows = []
    totals = {str(n): 0 for n in range(1, TOTAL_STAGES + 1)}
    for who in sorted(shown):
        counts = {n: by_owner[who].get(int(n), 0) for n in totals}
        for n, count in counts.items():
            totals[n] += count
        rows.append({"id": who, "counts": counts, "total": sum(counts.values())})
    return {"perStaff": rows, "totals": {"counts": totals, "total": sum(totals.values())}, "notes": NOTES}


def detail_query(pending, which):
    p = pending.c
    q = (select(p.at, m.User.name.label("who"), p.cid, m.Candidate.name.label("cname"), m.Company.name.label("client"),
                m.Designation.title.label("job"), p.stage, p.app)
         .select_from(pending).join(m.User, m.User.id == p.owner).join(m.Candidate, m.Candidate.id == p.cid)
         .join(m.Order, m.Order.id == p.order_id).join(m.Company, m.Company.id == m.Order.company_id)
         .join(m.Designation, m.Designation.id == m.Order.designation_id))
    if which != "all":
        q = q.where(p.stage == int(which))
    return q


def detail(session, pending, which, offset, limit):
    p = pending.c
    q = detail_query(pending, which).add_columns(func.count().over())
    rows = session.execute(q.order_by(p.at.desc(), p.app).offset(offset).limit(limit)).all()
    return [{"at": at.isoformat(), "staffName": who, "candidateId": cid, "kind": "candidate", "leadId": None,
             "name": name, "client": client, "job": job, "detail": f"Pending at stage {stage} at cutoff"}
            for at, who, cid, name, client, job, stage, _, _ in rows], (rows[0][-1] if rows else 0)
