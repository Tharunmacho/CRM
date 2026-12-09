"""Candidate-level Prescreening (`/api/candidates/{id}/prescreen`): stage 1 without a client or job.

Owner's rule: Prescreening is open without a client and a job (save feedback, decline, reject, move on); a client AND a job are
mandatory from stage 2, so only `forward` needs an order. Runs on the explicitly guarded disposable PostgreSQL DB with the same desk
fixture as test_daily_work; the Tasks views are read through the real endpoint, so the very next read proves the live behaviour.
"""
from datetime import timedelta

import pytest
from sqlalchemy import select, text

from app.api.routers import prescreening as prescreening_router
from app.db.models import Application, AuditEntry, Candidate, Order, OrderStatus, Task, TaskKind
from app.services import candidate_unassign, prescreening
from app.services.candidate_search import pool_counts
from test_daily_work import (  # noqa: F401  (desk is a fixture)
    as_user, desk, follow, frozen, ids, listing, mapped_candidates, owned_candidates, record_call, second_order, set_application, to_stage,
)
from test_daily_work_views import view
from test_database_naming import schema_database  # noqa: F401  (fixture used by desk)

URL = "/api/candidates/{}/prescreen"


@pytest.fixture
def pre(desk):
    desk.app.include_router(prescreening_router.router)
    return desk


def act(env, candidate_id, action, **body):
    return env.client.post(URL.format(candidate_id), json={"action": action, **body})


def tabs(env, user="asha"):
    return {name: ids(view(env, user, name)) for name in ("current", "declined", "rejected", "all")}


def followed(env, user="asha"):
    """Candidates on the Follow-up list (stage 2 onward): the Tasks screen shows Today's list and this one together."""
    return {item["candidateId"]: item["stage"] for item in follow(env, user)["items"]}


def audit_actions(env, entity_id):
    with env.sessions() as db:
        return [row[0] for row in db.execute(text("SELECT action FROM system_audit_log WHERE entity_id = :e ORDER BY at, id"), {"e": entity_id})]


def placements(env, candidate_id):
    with env.sessions() as db:
        return db.execute(text("SELECT id, order_id, status::text, current_stage FROM crm_applications WHERE candidate_id = :c ORDER BY created_at"),
                          {"c": candidate_id}).all()


def test_the_state_of_a_candidate_with_no_job_starts_not_started_and_is_readable_by_anyone_who_may_see_the_candidate(pre):
    owned_candidates(pre, 1)
    as_user(pre, "asha")
    body = pre.client.get(URL.format("u100")).json()
    assert body["state"] == "not_started" and body["canWork"] is True and body["feedback"] == ""
    as_user(pre, "ravi")
    assert pre.client.get(URL.format("u100")).json()["canWork"] is False   # another recruiter's candidate: may look, may not work
    assert pre.client.get(URL.format("nobody")).status_code == 404


def test_saving_feedback_needs_no_client_or_job_and_keeps_the_candidate_on_the_list(pre):
    owned_candidates(pre, 1)
    as_user(pre, "asha")
    assert act(pre, "u100", "save", feedback="   ").status_code == 422        # blank feedback is not a save
    response = act(pre, "u100", "save", feedback="Spoke to him: good English, wants the Gulf.")
    assert response.status_code == 200, response.text
    assert response.json()["state"] == "in_progress"
    state = pre.client.get(URL.format("u100")).json()
    assert state["state"] == "in_progress" and state["feedback"].startswith("Spoke to him") and state["savedAt"]
    assert "u100" in tabs(pre)["current"] and placements(pre, "u100") == []   # still working it, no job needed
    assert "Saved prescreening feedback" in audit_actions(pre, "u100")
    # a second save replaces what the panel shows and keeps the earlier text in the history
    act(pre, "u100", "save", feedback="Second call: confirmed his passport is valid.")
    assert pre.client.get(URL.format("u100")).json()["feedback"].startswith("Second call")
    assert audit_actions(pre, "u100").count("Saved prescreening feedback") == 2


def test_declining_without_a_job_puts_the_candidate_on_declined_at_once(pre):
    owned_candidates(pre, 2)
    as_user(pre, "asha")
    assert "u100" in tabs(pre)["current"]
    before = view(pre, "asha", "current")["viewCounts"]
    response = act(pre, "u100", "decline", feedback="Does not want to work abroad now.")
    assert response.status_code == 200, response.text
    assert response.json()["state"] == "declined" and "Declined" in response.json()["notice"]
    after = tabs(pre)
    assert after["declined"] == ["u100"] and "u100" not in after["current"] and "u100" in after["all"] and "u101" in after["current"]
    counts = view(pre, "asha", "current")["viewCounts"]
    assert counts["declined"] == before["declined"] + 1   # the tab badge moves in the same read
    assert pre.client.get(URL.format("u100")).json()["state"] == "declined"
    assert placements(pre, "u100") == []                  # nothing was created: no client, no job


def test_rejecting_without_a_job_puts_the_candidate_on_rejected_at_once(pre):
    owned_candidates(pre, 1)
    as_user(pre, "asha")
    response = act(pre, "u100", "reject", feedback="Not suitable: no experience.")
    assert response.status_code == 200, response.text
    assert response.json()["state"] == "rejected" and "Rejected" in response.json()["notice"]
    after = tabs(pre)
    assert after["rejected"] == ["u100"] and after["declined"] == [] and "u100" not in after["current"] and after["all"] == ["u100"]
    # a later Yes call brings the candidate back to today's list (the same revive rule as the call dialog)
    assert record_call(pre, "u100", interested="yes").status_code == 200
    assert "u100" in tabs(pre)["current"] and tabs(pre)["rejected"] == []


def test_forwarding_needs_the_client_job_but_feedback_is_optional(pre):
    owned_candidates(pre, 1)
    as_user(pre, "asha")
    no_job = act(pre, "u100", "forward", feedback="Passed prescreening.")
    assert no_job.status_code == 422 and "required from stage 2" in no_job.json()["detail"]
    assert act(pre, "u100", "forward", orderId="", feedback="Passed prescreening.").status_code == 422
    assert placements(pre, "u100") == [] and "u100" in tabs(pre)["current"]
    no_feedback = act(pre, "u100", "forward", orderId="order")
    assert no_feedback.status_code == 200, no_feedback.text
    assert no_feedback.json()["currentStage"] == 2


@pytest.mark.parametrize(("action", "answer", "tab"), [("reject", "rejected", "rejected"), ("decline", "no", "declined")])
def test_reopen_preserves_the_call_and_completed_task_and_starts_one_fresh_task(pre, monkeypatch, action, answer, tab):
    monkeypatch.setattr(prescreening, "datetime", frozen(pre.clock))
    cid, = owned_candidates(pre, 1)
    decided = pre.clock["now"]
    with pre.sessions() as db:
        db.add(Task(id="original", kind=TaskKind.initial_call, title="Initial call", candidate_id=cid, owner_id="asha",
                    created_at=decided - timedelta(days=1), due_at=decided + timedelta(days=1)))
        db.commit()
    assert act(pre, cid, "reopen").status_code == 409
    assert act(pre, cid, "save", feedback="Prior feedback").status_code == 200
    assert act(pre, cid, action, feedback="Reason for decision").status_code == 200
    saved = pre.client.get(URL.format(cid)).json()
    as_user(pre, "ravi")
    assert act(pre, cid, "reopen").status_code == 403
    assert pre.client.get(URL.format(cid)).json()["state"] == tab
    as_user(pre, "manager" if action == "decline" else "asha")
    reopened = pre.clock["now"] = decided + timedelta(minutes=1)
    response = act(pre, cid, "reopen")
    assert response.status_code == 200, response.text
    assert response.json()["state"] == "in_progress" and response.json()["action"] == "reopen"
    assert pre.client.get(URL.format(cid)).json() == {**saved, "state": "in_progress", "decidedAt": None}
    assert act(pre, cid, "reopen").status_code == 200
    current = view(pre, "asha", "current")
    row, = current["items"]
    assert row["candidateId"] == cid and row["status"] == "open" and row["completedAt"] is None
    assert current["viewCounts"][tab] == 0 and ids(view(pre, "asha", "all")) == [cid]
    with pre.sessions() as db:
        c = db.get(Candidate, cid)
        assert (c.call_called, c.call_interested, c.call_remarks, c.call_recorded_at) == (True, answer, "Reason for decision", decided)
        original, fresh = db.scalars(select(Task).where(Task.candidate_id == cid).order_by(Task.created_at)).all()
        assert (original.id, original.completed_at, original.due_at) == ("original", decided, decided + timedelta(days=1))
        assert (fresh.id, fresh.owner_id, fresh.kind, fresh.completed_at, fresh.cancelled_at) == (row["taskId"], "asha", TaskKind.initial_call, None, None)
        assert (fresh.created_at, fresh.sla_started_at, fresh.due_at) == (reopened, reopened, reopened + timedelta(hours=48))
        entry = db.scalars(select(AuditEntry).where(AuditEntry.entity_id == cid, AuditEntry.action == prescreening.REOPEN_AUDIT)).one()
        assert entry.meta["previousOutcome"] == answer and entry.meta["remarks"] == c.call_remarks
        assert pool_counts(db, "asha")[tab] == 0
    assert audit_actions(pre, cid).count("Recorded initial call") == 1
    pre.clock["now"] += timedelta(minutes=1)
    assert record_call(pre, cid, interested="unreachable", called=False).status_code == 200
    assert view(pre, "asha", "current")["items"][0]["status"] == "open"
    assert act(pre, cid, "forward", orderId="order").json()["currentStage"] == 2


def test_reopen_keeps_an_open_task_deadline_and_a_later_off_order_decision_supersedes_the_old_placement(pre, monkeypatch):
    monkeypatch.setattr(prescreening, "datetime", frozen(pre.clock))
    app_id = mapped_candidates(pre, 1)["c0"]
    assert act(pre, "c0", "reopen").status_code == 409
    assert act(pre, "c0", "decline").json()["state"] == "declined"
    closed = pre.clock["now"]
    due = closed + timedelta(hours=7)
    with pre.sessions() as db:
        db.add(Task(id="existing", title="Initial call", kind=TaskKind.initial_call, owner_id="asha", candidate_id="c0",
                    created_at=closed, sla_started_at=closed, due_at=due))
        db.commit()
    pre.clock["now"] += timedelta(hours=1)
    assert act(pre, "c0", "reopen").json()["state"] == "in_progress"
    current = view(pre, "asha", "current")
    row, = current["items"]
    assert row["taskId"] == "existing" and row["status"] == "open" and current["viewCounts"]["declined"] == 0
    with pre.sessions() as db:
        existing = db.scalars(select(Task).where(Task.candidate_id == "c0", Task.cancelled_at.is_(None), Task.completed_at.is_(None))).one()
        assert (existing.id, existing.created_at, existing.sla_started_at, existing.due_at) == ("existing", closed, closed, due)
        assert pool_counts(db, "asha")["declined"] == 0
    pre.clock["now"] += timedelta(hours=1)
    rejected = act(pre, "c0", "reject").json()
    assert rejected["state"] == "rejected" and "Rejected" in rejected["notice"]
    assert tabs(pre) == {"current": [], "declined": [], "rejected": ["c0"], "all": ["c0"]}
    rejected_row, = view(pre, "asha", "rejected")["items"]
    assert rejected_row["outcome"]["kind"] == "rejected" and rejected_row["applicationId"] is None
    with pre.sessions() as db:
        app = db.get(Application, app_id)
        assert (app.closed_at, app.closure_reason.value, app.status.value) == (closed, "not_interested", "closed")
        assert pool_counts(db, "asha")["rejected"] == 1
    set_application(pre, app_id, stage=13, status="deployed", candidate_status="deployed")
    assert act(pre, "c0", "reopen").status_code == 409


def test_forwarding_completes_stage_one_and_leaves_the_placement_on_stage_two_with_its_task(pre):
    owned_candidates(pre, 1)
    as_user(pre, "asha")
    act(pre, "u100", "save", feedback="Early notes.")
    response = act(pre, "u100", "forward", orderId="order", feedback="Passed prescreening: ready for the client.")
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["currentStage"] == 2 and body["taskId"] and body["repeated"] is False and body["state"] == "on_job"
    (app_id, order_id, status, stage), = placements(pre, "u100")
    assert (order_id, status, stage) == ("order", "active", 2)
    with pre.sessions() as db:
        records = db.execute(text("SELECT stage, attempt, outcome, data FROM crm_application_stages WHERE application_id = :a"), {"a": app_id}).all()
        assert [(r.stage, r.attempt, r.outcome) for r in records] == [(1, 1, "Passed")]
        assert records[0].data["feedback"].startswith("Passed prescreening") and records[0].data["result"] == "passed"
        open_tasks = db.execute(text("SELECT stage, kind::text FROM workflow_tasks WHERE candidate_id = 'u100' AND completed_at IS NULL AND cancelled_at IS NULL")).all()
        assert [(t.stage, t.kind) for t in open_tasks] == [(2, "stage")]        # the initial call and the stage-1 tasks are closed
        done = db.execute(text("SELECT count(*) FROM workflow_tasks WHERE candidate_id = 'u100' AND stage = 1 AND completed_at IS NOT NULL")).scalar_one()
        assert done == 1
        candidate = db.execute(text("SELECT status::text, call_interested, call_called FROM crm_candidates WHERE id = 'u100'")).one()
        assert tuple(candidate) == ("in_process", "yes", True)
    actions = audit_actions(pre, app_id)
    assert "Mapped candidate to order" in actions and "Recorded stage 1: Passed" in actions and "Forwarded from candidate prescreening" in actions
    # the very next read: the placement is on the Follow-up list at stage 2 (the Tasks screen shows it there), on no outcome tab, and in no
    # other tab twice
    assert followed(pre) == {"u100": 2}
    after = tabs(pre)
    assert "u100" not in after["current"] and after["declined"] == [] and after["rejected"] == []
    # the stage window continues normally from stage 2
    assert pre.client.get(f"/api/applications/{app_id}/draft").json()["lockVersion"] >= 1


def test_ownerless_reopen_waits_for_assignment_and_keeps_review_and_follow_up_date(pre, monkeypatch):
    monkeypatch.setattr(prescreening, "datetime", frozen(pre.clock))
    monkeypatch.setattr(candidate_unassign, "datetime", frozen(pre.clock))
    follow_up = pre.clock["now"].date() + timedelta(days=3)
    cid, = owned_candidates(pre, 1, owner=None, needs_review=True, interest_level="not_interested", next_follow_up_date=follow_up)
    as_user(pre, "admin")
    assert act(pre, cid, "decline").status_code == 200
    pre.clock["now"] += timedelta(hours=1)
    assert act(pre, cid, "reopen").json()["state"] == "in_progress"
    with pre.sessions() as db:
        c = db.get(Candidate, cid)
        assert c.status.value == "needs_review" and c.needs_review and c.interest_level is None
        assert c.next_follow_up_date == follow_up
        assert db.scalar(select(Task.id).where(Task.candidate_id == cid)) is None
    pre.clock["now"] += timedelta(hours=1)
    pre.actor.name = "Administrator"  # the reassignment notification includes the actor's name
    response = pre.client.post("/api/candidates/reassign", json={"candidateIds": [cid], "toUserId": "asha", "reason": "Assigned for review"})
    assert response.status_code == 200, response.text
    with pre.sessions() as db:
        task = db.scalars(select(Task).where(Task.candidate_id == cid, Task.kind == TaskKind.initial_call)).one()
        assert (task.owner_id, task.sla_started_at, task.due_at) == ("asha", pre.clock["now"], pre.clock["now"] + timedelta(hours=48))
        first_id, first_due = task.id, task.due_at
    pre.clock["now"] += timedelta(hours=1)
    assert pre.client.post("/api/candidates/unassign", json={"candidateIds": [cid], "reason": "Transfer"}).json()["unassigned"] == 1
    response = pre.client.post("/api/candidates/reassign", json={"candidateIds": [cid], "toUserId": "ravi", "reason": "New assignment"})
    assert response.status_code == 200, response.text
    with pre.sessions() as db:
        old, current = db.scalars(select(Task).where(Task.candidate_id == cid, Task.kind == TaskKind.initial_call).order_by(Task.created_at)).all()
        assert (old.id, old.due_at, old.cancelled_at) == (first_id, first_due, pre.clock["now"])
        assert (current.owner_id, current.cancelled_at, current.due_at) == ("ravi", None, pre.clock["now"] + timedelta(hours=48))


def test_a_repeated_forward_answers_with_what_it_did_and_writes_nothing_more(pre):
    owned_candidates(pre, 1)
    as_user(pre, "asha")
    first = act(pre, "u100", "forward", orderId="order", feedback="Passed prescreening.")
    assert first.status_code == 200
    again = act(pre, "u100", "forward", orderId="order", feedback="Passed prescreening.")
    assert again.status_code == 200 and again.json()["repeated"] is True and again.json()["currentStage"] == 2
    assert len(placements(pre, "u100")) == 1
    assert audit_actions(pre, first.json()["applicationId"]).count("Forwarded from candidate prescreening") == 1


def test_forwarding_is_refused_for_a_filled_order_and_for_a_candidate_who_is_already_on_a_job(pre):
    owned_candidates(pre, 2)
    as_user(pre, "asha")
    with pre.sessions() as db:
        db.get(Order, "order").status = OrderStatus.filled
        db.commit()
    filled = act(pre, "u100", "forward", orderId="order", feedback="Passed prescreening.")
    assert filled.status_code == 409 and "Open this order" in filled.json()["detail"]
    assert placements(pre, "u100") == []
    with pre.sessions() as db:
        db.get(Order, "order").status = OrderStatus.open
        db.commit()
    other = second_order(pre)
    assert act(pre, "u101", "forward", orderId="order", feedback="Passed prescreening.").status_code == 200
    busy = act(pre, "u101", "forward", orderId=other, feedback="Passed prescreening.")
    assert busy.status_code == 409 and "already on an order" in busy.json()["detail"]
    assert len(placements(pre, "u101")) == 1


def test_a_candidate_past_prescreening_is_handled_in_the_stage_window_not_here(pre):
    apps = mapped_candidates(pre, 1)
    as_user(pre, "asha")
    to_stage(pre, apps["c0"], 3)
    for action, extra in (("save", {"feedback": "x"}), ("decline", {}), ("reject", {})):
        response = act(pre, "c0", action, **extra)
        assert response.status_code == 409 and "already on a job" in response.json()["detail"], (action, response.text)
    assert act(pre, "c0", "forward", orderId="order", feedback="x").status_code == 409
    assert placements(pre, "c0")[0].current_stage == 3        # nothing moved


def test_declining_a_candidate_whose_job_is_still_at_prescreening_closes_that_job_like_the_call_dialog(pre):
    apps = mapped_candidates(pre, 1)
    as_user(pre, "asha")
    response = act(pre, "c0", "decline", feedback="Not interested any more.")
    assert response.status_code == 200, response.text
    (_id, _order, status, _stage), = placements(pre, "c0")
    assert status == "closed"
    assert tabs(pre)["declined"] == ["c0"] and "c0" not in tabs(pre)["current"]


def test_only_people_who_may_work_the_candidate_can_prescreen_and_a_manager_can_for_anyone(pre):
    owned_candidates(pre, 1)
    as_user(pre, "ravi")                                        # another recruiter's candidate
    for action, extra in (("save", {"feedback": "x"}), ("decline", {}), ("reject", {}), ("forward", {"orderId": "order", "feedback": "x"})):
        assert act(pre, "u100", action, **extra).status_code == 403, action
    assert placements(pre, "u100") == [] and tabs(pre, "asha")["declined"] == []
    as_user(pre, "manager")
    assert act(pre, "u100", "decline", feedback="Checked by the manager.").status_code == 200
    assert tabs(pre, "asha")["declined"] == ["u100"]
    assert act(pre, "u100", "unknown").status_code == 422


def test_every_candidate_is_on_exactly_one_list_after_a_mix_of_prescreening_actions(pre):
    owned_candidates(pre, 5)
    as_user(pre, "asha")
    act(pre, "u100", "save", feedback="Working on him.")
    act(pre, "u101", "decline", feedback="No.")
    act(pre, "u102", "reject", feedback="Not suitable.")
    act(pre, "u103", "forward", orderId="order", feedback="Passed.")
    after, moved = tabs(pre), followed(pre)
    everyone = {f"u{n}" for n in range(100, 105)}
    # Today's list + Declined + Rejected + Follow-up together hold every candidate once: nobody missing, nobody twice
    seen = after["current"] + after["declined"] + after["rejected"] + list(moved)
    assert sorted(seen) == sorted(everyone)
    assert after["declined"] == ["u101"] and after["rejected"] == ["u102"] and moved == {"u103": 2}
    assert set(after["current"]) == {"u100", "u104"}
    assert set(after["all"]) == everyone - {"u103"}       # 'All' is Today's list plus the outcome tabs; Follow-up has its own list
