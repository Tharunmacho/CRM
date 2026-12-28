"""Reference attendance workflows on an explicitly disposable loopback database."""
from concurrent.futures import ThreadPoolExecutor
from datetime import date, datetime, timedelta, timezone
from uuid import uuid4

from fastapi import FastAPI, HTTPException
from fastapi.testclient import TestClient
import pytest
from sqlalchemy import func, select

from app.core.deps import current_user
from app.core.security import SESSION_COOKIE
from app.db.models import (AttendanceAdjustment, AttendanceCalendarDay, AttendanceCoverItem,
    AttendanceHRRequest, AuditEntry, Candidate, Notification, Role, Session as LoginSession, Source,
    StaffAttendanceSession, Task, TaskEvent, TaskKind, User)
from app.db.session import get_db
from app.services import attendance_hr as hr, staff_activity
from app.services.attendance_policy import AttendancePolicy, calculate_day, calculate_month
from app.services.attendance_policy_types import Shift
from test_database_naming import schema_database
from test_workflow_scheduler import workspace as base_workspace

NOW = datetime(2026, 10, 21, 3, 30, tzinfo=timezone.utc)  # Wednesday 09:00 IST.
MOVE_KINDS = ('candidate_assigned', 'candidate_removed')  # the per-person ownership notices (the old copy-to-admins 'assignment' kind is retired)


@pytest.fixture
def workspace(base_workspace):
    with base_workspace() as db:
        db.add(User(id="manager2", name="Other manager", email="manager2@example.test", role=Role.manager))
        db.flush()
        db.add_all([LoginSession(id="login-" + key, user_id=key, expires_at=NOW + timedelta(days=365))
                    for key in ("admin", "manager", "manager2", "owner", "other")])
        db.commit()
    return base_workspace


def request(db, user_id="owner", kind="paid_leave", day=date(2026, 10, 21), **values):
    body = {"requestKey": str(uuid4()), "date": day, "kind": kind, "minutes": 0,
            "reason": "Synthetic attendance request", **values}
    if kind in hr.LEAVE_KINDS:
        body.setdefault("coverUserId", "other" if user_id != "other" else "owner")
    result = hr.create_request(db, db.get(User, user_id), body, at=NOW)
    db.commit()
    return result, body


def approve_leave(db, day=date(2026, 10, 21)):
    result, _ = request(db, day=day)
    hr.respond_cover(db, db.get(User, "other"), result["id"], {"accepted": True, "note": "I can cover"}, at=NOW)
    db.commit()
    hr.decide_request(db, db.get(User, "admin"), result["id"], {"approved": True, "reason": "Approved for test"}, at=NOW)
    db.commit()
    return result["id"]


def add_shift(db, day=date(2026, 10, 21), *, hours=9, user_id="owner", start_hour=4, start_minute=30):
    start = datetime(day.year, day.month, day.day, start_hour, start_minute, tzinfo=timezone.utc)
    row = StaffAttendanceSession(user_id=user_id, checked_in_at=start, checked_out_at=start + timedelta(hours=hours),
                                 checkin_request_key=str(uuid4()), checkout_request_key=str(uuid4()))
    db.add(row); db.commit()
    return row


def test_policy_full_workday_flexible_hours_and_no_automatic_ot():
    for start_hour, start_minute in [(4, 0), (4, 30), (5, 0)]:
        start = NOW.replace(hour=start_hour, minute=start_minute)
        row = calculate_day(NOW.date(), [{"action": "check_in", "occurred_at": start},
            {"action": "check_out", "occurred_at": start + timedelta(hours=9)}], now=NOW + timedelta(days=1))
        assert row["required_shift_minutes"] == row["actual_covered_minutes"] == 480
        assert row["uncovered_minutes"] == 0
    assert "extra_ot_minutes" not in row


def test_permission_overlap_cannot_overconsume_grace_or_create_negative_unpaid():
    row = {"date": date(2026, 10, 21), "status": "PP", "approved_actual_minutes": 30,
           "approved_occurrence_minutes": [30, 30], "uncovered_minutes": 0, "unpaid_minutes": 0}
    result = calculate_month([row])[0]
    assert result["paid_permission_minutes"] == 30
    assert result["permission_minutes_remaining"] == 30
    assert result["unpaid_minutes"] == 0


def test_missing_punch_deadline_keeps_grace_and_does_not_double_charge():
    day = date(2026, 10, 21)
    before = calculate_day(day, [], now=datetime(2026, 10, 23, 13, 30, tzinfo=timezone.utc))
    after = calculate_day(day, [], now=datetime(2026, 10, 23, 13, 30, 1, tzinfo=timezone.utc))
    assert before["status"] == "MP" and before["provisional"]
    result = calculate_month([after])[0]
    assert result["status"] == "A" and result["unpaid_minutes"] == 480
    assert result["permission_minutes_remaining"] == 60


def test_leave_cover_then_staged_approval_and_quota(workspace):
    with workspace() as db:
        result, _ = request(db)
        assert result["status"] == "awaiting_cover"
        with pytest.raises(HTTPException):
            hr.decide_request(db, db.get(User, "admin"), result["id"], {"approved": True, "reason": "Too soon"}, at=NOW)
        db.rollback()
        hr.respond_cover(db, db.get(User, "other"), result["id"], {"accepted": True}, at=NOW); db.commit()
        # An MD holds both approval stages, exactly as an admin does: one decision settles a paid-leave request.
        final = hr.decide_request(db, db.get(User, "manager"), result["id"], {"approved": True, "reason": "MD approved"}, at=NOW)
        db.commit()
        assert final["status"] == "approved" and set(final["approvals"]) == {"manager", "admin"}
        second = approve_leave(db, date(2026, 10, 22))
        assert db.get(AttendanceHRRequest, second).converted_from_paid_leave
        statuses = list(db.scalars(select(AttendanceCalendarDay.status).order_by(AttendanceCalendarDay.attendance_date)))
        assert statuses == ["PL", "UL"]


def test_concurrent_paid_leave_calendar_entries_allow_only_one_paid_day(workspace):
    def save(day):
        with workspace() as db:
            result = hr.save_calendar_day(db, db.get(User, "admin"), {"userId": "owner", "date": day, "status": "PL", "reason": "Approved calendar leave"})
            db.commit()
            return result["status"]
    with ThreadPoolExecutor(max_workers=2) as pool:
        assert sorted(pool.map(save, [date(2026, 10, 22), date(2026, 10, 23)])) == ["PL", "UL"]


def test_request_replay_conflicting_payload_and_own_approvals(workspace):
    with workspace() as db:
        result, body = request(db, user_id="manager", kind="extra_ot", minutes=45)
        replay = hr.create_request(db, db.get(User, "manager"), body, at=NOW)
        assert replay["id"] == result["id"]
        with pytest.raises(HTTPException) as exc:
            hr.create_request(db, db.get(User, "manager"), {**body, "minutes": 60}, at=NOW)
        assert exc.value.status_code == 409
        db.rollback()
        with pytest.raises(HTTPException):
            hr.decide_request(db, db.get(User, "manager"), result["id"], {"approved": True, "reason": "Cannot self approve"}, at=NOW)
        db.rollback()
        # Another MD is admin-level, so they may decide it (and, holding both stages, settle it).
        approved = hr.decide_request(db, db.get(User, "manager2"), result["id"], {"approved": True, "reason": "Another MD approved"}, at=NOW)
        assert approved["status"] == "approved"


def test_cover_incoming_visibility_and_decline_renomination(workspace):
    with workspace() as db:
        db.add(User(id="third", name="Third staff", email="third@example.test", role=Role.staff)); db.commit()
        result, _ = request(db)
        incoming = hr.request_report(db, db.get(User, "other"), 2026, 10)["requests"]
        assert incoming[0]["id"] == result["id"] and incoming[0]["canRespondCover"]
        hr.respond_cover(db, db.get(User, "other"), result["id"], {"accepted": False, "note": "Unavailable"}); db.commit()
        replacement = hr.nominate_cover(db, db.get(User, "owner"), result["id"], {"coverUserId": "third"})
        db.commit()
        assert replacement["coverUserId"] == "third" and replacement["status"] == "awaiting_cover"


def _cover_task(db, candidate_id, task_id):
    if candidate_id != "candidate":
        db.add(Candidate(id=candidate_id, ref="CND-" + candidate_id, name="Synthetic cover " + candidate_id,
                         phone="900000" + candidate_id, source=Source.walk_in, owner_id="owner")); db.flush()
    task = Task(id=task_id, kind=TaskKind.initial_call, title="Call candidate", candidate_id=candidate_id,
                owner_id="owner", created_at=NOW - timedelta(hours=12), sla_started_at=NOW - timedelta(hours=12),
                due_at=NOW + timedelta(hours=36))
    db.add(task); db.commit()
    return task


def test_cover_sweep_returns_pending_keeps_completed_and_preserves_clocks(workspace):
    with workspace() as db:
        pending = _cover_task(db, "candidate", "pending")
        completed = _cover_task(db, "completed", "completed")
        request_id = approve_leave(db)
        first = hr.run_cover_sweep(db, at=NOW); db.commit()
        assert first["started"] == 2
        assert pending.owner_id == completed.owner_id == "other"
        assert pending.due_at == NOW + timedelta(hours=36)
        notices = list(db.scalars(select(Notification).where(Notification.kind.in_(MOVE_KINDS))))
        # One grouped notice per person, none for admins: the cover is told about the two candidates handed over, and the
        # person on leave is told the same two were moved off their list.
        assert len(notices) == 2
        assert {notice.user_id for notice in notices} == {'other', 'owner'}
        assert {notice.user_id: notice.kind for notice in notices} == {'other': 'candidate_assigned', 'owner': 'candidate_removed'}
        assert hr.run_cover_sweep(db, at=NOW + timedelta(minutes=1))["started"] == 0
        db.commit()
        assert db.scalar(select(func.count()).select_from(Notification).where(Notification.kind.in_(MOVE_KINDS))) == 2
        completed.completed_at = NOW + timedelta(hours=1)
        db.get(Candidate, "completed").call_recorded_at = NOW + timedelta(hours=1)
        db.commit()
        settled = hr.run_cover_sweep(db, at=NOW + timedelta(days=1)); db.commit()
        assert settled["returned"] == settled["completed"] == 1
        assert pending.owner_id == "owner" and completed.owner_id == "other"
        assert db.get(Candidate, "completed").owner_id == "other"
        assert pending.due_at == NOW + timedelta(hours=36)
        assert hr.run_cover_sweep(db, at=NOW + timedelta(days=1, minutes=1))["settled"] == 0
        assert db.scalar(select(func.count()).select_from(AttendanceCoverItem).where(AttendanceCoverItem.request_id == request_id)) == 2
        assert db.scalar(select(func.count()).select_from(AuditEntry).where(AuditEntry.entity_type == "candidate", AuditEntry.entity_id == "candidate")) == 2
        notices = list(db.scalars(select(Notification).where(Notification.kind.in_(MOVE_KINDS))))
        returned = [notice for notice in notices if 'because the leave cover on' in notice.detail and 'has ended' in notice.detail]
        assert len(notices) == 4 and len(returned) == 2
        # Only the unfinished candidate went back: its owner is told it is theirs again, the cover that it left their list.
        assert {(notice.user_id, notice.kind) for notice in returned} == {('owner', 'candidate_assigned'), ('other', 'candidate_removed')}
        assert next(notice for notice in returned if notice.user_id == 'owner').link_to == '/candidates/candidate/application'


def test_cover_never_steals_human_reassignment_even_back_to_cover(workspace):
    with workspace() as db:
        task = _cover_task(db, "candidate", "task")
        approve_leave(db)
        hr.run_cover_sweep(db, at=NOW); db.commit()
        db.add(AuditEntry(actor_id="admin", action="Reassigned candidate", entity_type="candidate", entity_id="candidate",
            at=NOW + timedelta(hours=1), meta={"fromUserId": "manager", "toUserId": "other", "reason": "Human assignment"}))
        db.commit()
        result = hr.run_cover_sweep(db, at=NOW + timedelta(days=1)); db.commit()
        assert result["released"] == 1 and result["returned"] == 0
        assert task.owner_id == db.get(Candidate, "candidate").owner_id == "other"


def test_weekly_off_cutoff_rotation_and_duty_plan_is_one_day(workspace):
    with workspace() as db:
        owner, admin = db.get(User, "owner"), db.get(User, "admin")
        before = datetime(2026, 10, 22, 18, 29, 59, tzinfo=timezone.utc)
        hr.set_weekly_off(db, owner, {"weekStart": date(2026, 10, 19), "day": "friday"}, at=before); db.commit()
        with pytest.raises(HTTPException):
            hr.set_weekly_off(db, owner, {"weekStart": date(2026, 10, 19), "day": "sunday"}, at=before + timedelta(seconds=1))
        db.rollback()
        add_shift(db)
        body = {"userId": "owner", "date": date(2026, 10, 23), "shift": {"start": "10:00", "end": "19:00", "breakMinutes": 60}, "reason": "Special Friday duty"}
        plan = hr.save_duty_plan(db, admin, body); db.commit()
        day = hr._day(db, owner, date(2026, 10, 23), NOW + timedelta(days=5), hr.policy())
        assert day["status"] == "A"
        hr.delete_duty_plan(db, admin, plan["id"]); db.commit()
        assert hr._day(db, owner, date(2026, 10, 23), NOW + timedelta(days=4), hr.policy())["status"] == "WO"
        assert hr._day(db, owner, date(2026, 10, 30), NOW + timedelta(days=12), hr.policy())["status"] == "A"


def test_md_has_the_admin_roster_but_cannot_change_their_own_attendance(workspace):
    with workspace() as db:
        manager = db.get(User, "manager")
        settings = hr.settings_report(db, manager, 2026, 10, at=NOW)
        # An MD sees every employee, another MD and the Admin (who has attendance too) included, exactly like an admin.
        assert {row["id"] for row in settings["employees"]} == {"owner", "other", "manager", "manager2", "admin"}
        assert {row["id"] for row in settings["coverColleagues"]} == {"owner", "other"}
        assert hr.month_report(db, manager, 2026, 10, "manager2", at=NOW)["staff"][0]["userId"] == "manager2"
        with pytest.raises(HTTPException):   # but nobody changes their own record: a different MD or Admin must
            hr.save_work_timing(db, manager, {"userId": "manager", "effectiveFrom": NOW.date(), "shift": {}, "reason": "Own shift change"})
        db.rollback()
        # Paid or unpaid leave on the calendar needs Admin-level authority, which an MD has.
        saved = hr.save_calendar_day(db, manager, {"userId": "owner", "date": NOW.date(), "status": "PL", "reason": "Finance required"})
        assert saved["status"] == "PL"


def test_monthly_tracking_boundary_inactive_cutoff_and_overnight_shift(workspace):
    with workspace() as db:
        admin, owner = db.get(User, "admin"), db.get(User, "owner")
        assert hr.month_report(db, admin, 2026, 10, "owner", at=NOW)["staff"][0]["days"] == []
        hr.save_work_timing(db, admin, {"userId": "owner", "effectiveFrom": NOW.date(),
            "shift": {"start": "22:00", "end": "07:00", "breakMinutes": 60}, "reason": "Overnight work"}); db.commit()
        add_shift(db, start_hour=16, start_minute=30)
        owner.active = False
        owner.updated_at = NOW + timedelta(days=1)
        db.add(AuditEntry(actor_id="admin", action="User deactivated", entity_type="user", entity_id="owner", at=NOW + timedelta(days=1)))
        db.commit()
        result = hr.month_report(db, admin, 2026, 10, "owner", at=NOW + timedelta(days=7))["staff"][0]
        assert [row["date"] for row in result["days"]] == ["2026-10-21", "2026-10-22"]
        assert result["days"][0]["workedMinutes"] == 480
        assert result["days"][0]["status"] == "P"
        assert hr.month_report(db, admin, 2026, 11, "owner", at=NOW)["staff"][0]["days"] == []


def test_approved_ot_offsets_only_partial_shortfall_not_absence(workspace):
    with workspace() as db:
        add_shift(db, hours=7)  # 120 short; monthly grace absorbs 60.
        result, _ = request(db, kind="extra_ot", minutes=300)
        hr.decide_request(db, db.get(User, "admin"), result["id"], {"approved": True, "reason": "Approved overtime"}, at=NOW); db.commit()
        report = hr.month_report(db, db.get(User, "admin"), 2026, 10, "owner", at=NOW + timedelta(days=6))["staff"][0]
        summary = report["summary"]
        assert summary["extraOtMinutes"] == 300 and summary["otOffsetMinutes"] == 60
        assert summary["unusedOtMinutes"] == 240
        assert summary["unpaidMinutes"] == summary["unpaidBeforeOtMinutes"] - 60
        assert summary["unpaidMinutes"] >= 480


def test_adjustment_is_audited_status_only_and_permissions_enforced(workspace):
    with workspace() as db:
        add_shift(db, hours=7)
        values = {"userId": "owner", "date": NOW.date(), "kind": "status_override", "status": "P", "reason": "Documented status correction"}
        with pytest.raises(HTTPException):
            hr.create_adjustment(db, db.get(User, "owner"), values, at=NOW + timedelta(days=1))   # a recruiter cannot
        db.rollback()
        hr.create_adjustment(db, db.get(User, "admin"), values, at=NOW + timedelta(days=1)); db.commit()
        result = hr.month_report(db, db.get(User, "admin"), 2026, 10, "owner", at=NOW + timedelta(days=1))["staff"][0]["days"][0]
        assert result["status"] == "P" and result["workedMinutes"] == 360 and result["unpaidMinutes"] == 60
        assert hr.adjustment_report(db, db.get(User, "owner"), 2026, 10)["adjustments"][0]["reason"] == values["reason"]
        assert db.scalar(select(func.count()).select_from(AuditEntry).where(AuditEntry.action == "Adjusted attendance")) == 1


def test_api_role_scope_manager_clock_and_schema_validation(workspace, monkeypatch):
    from app.api.routers.attendance import router
    app = FastAPI(); app.include_router(router)
    role = ["manager"]
    def session():
        with workspace() as db:
            yield db
    def user():
        with workspace() as db:
            return db.get(User, role[0])
    app.dependency_overrides[get_db] = session
    app.dependency_overrides[current_user] = user
    monkeypatch.setattr(staff_activity, "utcnow", lambda: NOW)
    client = TestClient(app)
    client.cookies.set(SESSION_COOKIE, "login-manager")
    response = client.post("/api/attendance/check-in", json={"requestKey": str(uuid4())})
    assert response.status_code == 200 and response.json()["attendance"]["status"] == "checked_in"
    assert client.post("/api/presence/heartbeat", json={"clientId": str(uuid4()), "sequence": 1, "visible": True}).status_code == 403
    assert client.get("/api/attendance/month?year=2026&month=10&staffId=manager2").status_code == 200   # an MD reads any employee, like an admin
    role[0] = "admin"   # the Admin has attendance too (Gayathri works from the Admin account) ...
    client.cookies.set(SESSION_COOKIE, "login-admin")
    assert client.post("/api/attendance/check-in", json={"requestKey": str(uuid4())}).status_code == 200
    assert client.post("/api/presence/heartbeat", json={"clientId": str(uuid4()), "sequence": 1, "visible": True}).status_code == 403
    assert client.post("/api/attendance/duty-plans", json={"userId": "owner", "date": "2026-10-21", "reason": "Invalid break",
        "shift": {"start": "10:00", "end": "10:30", "breakMinutes": 60}}).status_code == 422
    role[0] = "owner"
    assert client.get("/api/attendance/settings?year=2026&month=10&staffId=other").status_code == 404


def test_assignment_availability_uses_final_calendar_and_agency_day(workspace):
    from app.services.attendance_availability import unavailable_staff_ids
    with workspace() as db:
        result, _ = request(db)
        assert unavailable_staff_ids(db, at=NOW) == set()
        hr.respond_cover(db, db.get(User, "other"), result["id"], {"accepted": True}); db.commit()
        assert unavailable_staff_ids(db, at=NOW) == set()   # accepted cover alone does not make anyone unavailable
        hr.decide_request(db, db.get(User, "manager"), result["id"], {"approved": True, "reason": "MD approval holds both stages"}, at=NOW); db.commit()
        assert unavailable_staff_ids(db, at=NOW) == {"owner"}
        assert unavailable_staff_ids(db, at=datetime(2026, 10, 20, 18, 30, tzinfo=timezone.utc)) == {"owner"}
        assert unavailable_staff_ids(db, at=datetime(2026, 10, 20, 18, 29, tzinfo=timezone.utc)) == set()
        hr.save_calendar_day(db, db.get(User, "admin"), {"userId": "other", "date": NOW.date(), "status": "UL", "reason": "Recorded absence"}); db.commit()
        assert hr._cover_colleagues(db, db.get(User, "owner"), NOW.date()) == []
        hr.save_calendar_day(db, db.get(User, "admin"), {"userId": "owner", "date": NOW.date(), "status": "H", "reason": "Correct approved leave to holiday"}); db.commit()
        assert unavailable_staff_ids(db, at=NOW) == {"other"}
        assert not db.get(User, "owner").on_leave


def test_cover_sweep_rollback_retries_without_half_transferred_work(workspace):
    with workspace() as db:
        _cover_task(db, "candidate", "retry-task")
        request_id = approve_leave(db)
        assert hr.run_cover_sweep(db, at=NOW)["started"] == 1
        db.rollback()
        assert db.get(Candidate, "candidate").owner_id == "owner"
        assert db.get(AttendanceHRRequest, request_id).cover_started_at is None
        assert db.scalar(select(Notification.id).where(Notification.kind.in_(MOVE_KINDS))) is None
        assert hr.run_cover_sweep(db, at=NOW + timedelta(minutes=1))["started"] == 1
        db.commit()
        assert db.scalar(select(func.count()).select_from(AttendanceCoverItem)) == 1
        assert db.scalar(select(func.count()).select_from(TaskEvent).where(TaskEvent.kind == "assignment")) == 1
        assert db.scalar(select(func.count()).select_from(Notification).where(Notification.kind.in_(MOVE_KINDS))) == 2  # the cover and the owner


def test_status_override_survives_monthly_permission_classification(workspace):
    with workspace() as db:
        add_shift(db, start_hour=5, start_minute=30, hours=8)
        requested, _ = request(db, kind="late", minutes=60)
        hr.decide_request(db, db.get(User, "manager"), requested["id"], {"approved": True, "reason": "Approved late arrival"}, at=NOW)
        db.commit()
        hr.create_adjustment(db, db.get(User, "admin"), {"userId": "owner", "date": NOW.date(),
            "kind": "status_override", "status": "P", "reason": "Explicit classification"}, at=NOW + timedelta(days=1))
        db.commit()
        row = hr.month_report(db, db.get(User, "admin"), 2026, 10, "owner", at=NOW + timedelta(days=1))["staff"][0]["days"][0]
        assert row["status"] == "P" and row["paidPermissionMinutes"] == 60
        assert row["workedMinutes"] == 420 and row["unpaidMinutes"] == 0


def test_late_worker_does_not_start_yesterdays_cover(workspace):
    with workspace() as db:
        _cover_task(db, "candidate", "missed-cover")
        request_id = approve_leave(db)
        result = hr.run_cover_sweep(db, at=NOW + timedelta(days=1)); db.commit()
        assert result["started"] == 0 and result["settled"] == 1
        assert db.get(Candidate, "candidate").owner_id == "owner"
        row = db.get(AttendanceHRRequest, request_id)
        assert row.cover_started_at is None and row.cover_settled_at is not None
        assert hr.run_cover_sweep(db, at=NOW + timedelta(days=1, minutes=1))["settled"] == 0


def test_cover_does_not_start_after_admin_replaces_leave_calendar(workspace):
    with workspace() as db:
        _cover_task(db, "candidate", "corrected-calendar")
        request_id = approve_leave(db)
        hr.save_calendar_day(db, db.get(User, "admin"), {"userId": "owner", "date": NOW.date(),
            "status": "H", "reason": "Leave replaced with office holiday"}); db.commit()
        assert hr.run_cover_sweep(db, at=NOW)["started"] == 0
        db.commit()
        row = db.get(AttendanceHRRequest, request_id)
        assert row.cover_started_at is None and row.cover_settled_at is not None
        assert db.get(Candidate, "candidate").owner_id == "owner"
        assert hr.run_cover_sweep(db, at=NOW + timedelta(minutes=1))["started"] == 0


def test_back_to_back_leave_returns_then_starts_next_cover_atomically(workspace):
    with workspace() as db:
        task = _cover_task(db, "candidate", "consecutive-cover")
        first_id = approve_leave(db)
        second_id = approve_leave(db, NOW.date() + timedelta(days=1))
        assert hr.run_cover_sweep(db, at=NOW)["started"] == 1
        db.commit()
        result = hr.run_cover_sweep(db, at=NOW + timedelta(days=1)); db.commit()
        assert result["returned"] == result["started"] == 1
        assert db.get(AttendanceHRRequest, first_id).cover_settled_at is not None
        assert db.get(AttendanceHRRequest, second_id).cover_started_at is not None
        assert task.owner_id == db.get(Candidate, "candidate").owner_id == "other"
        assert task.due_at == NOW + timedelta(hours=36)


def test_manual_on_leave_prevents_automatic_cover_return(workspace):
    with workspace() as db:
        _cover_task(db, "candidate", "manual-leave")
        approve_leave(db)
        hr.run_cover_sweep(db, at=NOW); db.commit()
        db.get(User, "owner").on_leave = True
        db.commit()
        result = hr.run_cover_sweep(db, at=NOW + timedelta(days=1)); db.commit()
        assert result["returned"] == 0 and result["released"] == 1
        assert db.get(Candidate, "candidate").owner_id == "other"


def test_only_admin_level_roles_can_approve_a_reasoned_emergency_permission_exception(workspace):
    with workspace() as db:
        requested, _ = request(db, kind="late", minutes=30)
        decision = {"approved": True, "reason": "Documented emergency requires another occasion", "emergencyOverride": True}
        with pytest.raises(HTTPException) as exc:
            hr.decide_request(db, db.get(User, "other"), requested["id"], decision, at=NOW)   # a recruiter cannot (no decision stage at all)
        assert exc.value.status_code in (403, 404)
        db.rollback()
        row = db.get(AttendanceHRRequest, requested["id"])
        assert not row.emergency_override and row.status == "pending" and not row.approvals
        result = hr.decide_request(db, db.get(User, "manager"), requested["id"], decision, at=NOW)   # an MD can, like an admin
        db.commit()
        assert result["emergencyOverride"] and result["status"] == "approved"
        history = hr.request_report(db, db.get(User, "owner"), 2026, 10)["requests"][0]
        assert history["emergencyOverride"]
        audit = db.scalar(select(AuditEntry).where(AuditEntry.entity_id == requested["id"], AuditEntry.action == "Decided attendance request"))
        assert audit.meta["emergencyOverride"] and audit.meta["reason"] == decision["reason"]


def test_monthly_attendance_roster_excludes_md_and_sudhagar(workspace):
    with workspace() as db:
        db.get(User, "owner").name = "Yuvaraj"
        db.get(User, "other").name = "Sudhagar"
        db.commit()
        admin = db.get(User, "admin")
        report = hr.month_report(db, admin, 2026, 10, at=NOW, report_roster=True)
        assert {row["userId"] for row in report["staff"]} == {"admin", "owner"}   # the Admin and the roster recruiter; never the MD


def test_the_admin_records_her_own_attendance_but_never_decides_or_corrects_it(workspace, monkeypatch):
    """Gayathri works from the Admin account: she clocks in and out, sees her own day and month, asks for leave like everyone else,
    and only the MD or another Admin decides or changes her record (never herself). The MD is never on the attendance roster."""
    from app.api.routers.attendance import router
    app = FastAPI(); app.include_router(router)
    role = ["admin"]
    def session():
        with workspace() as db:
            yield db
    def user():
        with workspace() as db:
            return db.get(User, role[0])
    app.dependency_overrides[get_db] = session
    app.dependency_overrides[current_user] = user
    monkeypatch.setattr(staff_activity, "utcnow", lambda: NOW)
    client = TestClient(app)
    client.cookies.set(SESSION_COOKIE, "login-admin")
    started = client.post("/api/attendance/check-in", json={"requestKey": str(uuid4())})
    assert started.status_code == 200 and started.json()["attendance"]["status"] == "checked_in"
    identifier = started.json()["attendance"]["sessionId"]
    ended = client.post("/api/attendance/check-out", json={"sessionId": identifier, "requestKey": str(uuid4())})
    assert ended.status_code == 200 and ended.json()["attendance"]["status"] == "checked_out"
    own_day = client.get("/api/attendance?staffId=admin")
    assert own_day.status_code == 200 and [row["userId"] for row in own_day.json()["staff"]] == ["admin"]
    own_month = client.get("/api/attendance/month?year=2026&month=10&staffId=admin")
    assert own_month.status_code == 200 and [row["userId"] for row in own_month.json()["staff"]] == ["admin"]
    team = client.get("/api/attendance/month?year=2026&month=10").json()["staff"]
    assert "admin" in {row["userId"] for row in team} and not {"manager", "manager2"} & {row["userId"] for row in team}
    with workspace() as db:
        admin, manager = db.get(User, "admin"), db.get(User, "manager")
        assert db.scalar(select(StaffAttendanceSession).where(StaffAttendanceSession.user_id == "admin")).checked_out_at is not None
        with pytest.raises(HTTPException) as own:   # nobody changes their own record: a different MD or Admin must
            hr.save_work_timing(db, admin, {"userId": "admin", "effectiveFrom": NOW.date(), "shift": {}, "reason": "Own shift change"})
        assert own.value.status_code == 403
        db.rollback()
        hr.save_work_timing(db, manager, {"userId": "admin", "effectiveFrom": NOW.date(), "shift": {}, "reason": "Shift set by the MD"})
        db.commit()
        asked, _ = request(db, "admin", kind="late", minutes=30)
        with pytest.raises(HTTPException) as self_approval:   # never self-approval
            hr.decide_request(db, db.get(User, "admin"), asked["id"], {"approved": True, "reason": "Own request"}, at=NOW)
        assert self_approval.value.status_code == 403
        db.rollback()
        decided = hr.decide_request(db, db.get(User, "manager"), asked["id"], {"approved": True, "reason": "MD approved"}, at=NOW)
        db.commit()
        assert decided["status"] == "approved"
