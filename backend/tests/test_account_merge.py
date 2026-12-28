"""Admin > merge a duplicate account into the real one (account_merge.merge and POST /api/users/{source}/merge-into/{target}).

The owner's case, with invented data: "Gayathri" had a Recruiter account (`dup`) but is the Admin (`admin`, the Administrator account);
"Sudhagar" had a Recruiter account but is the MD (`md`). Everything the duplicate holds must end up under the real account, nothing may
still point at the duplicate, the duplicate is soft-deleted (row kept, cannot sign in), and a dry run reports exactly what the real
run does. Runs on the explicitly guarded disposable PostgreSQL DB (TEST_DATABASE_URL, a loopback crm_schema_test* database).
"""
from __future__ import annotations

from datetime import date, datetime, timedelta, timezone

from fastapi import FastAPI
from fastapi.testclient import TestClient
import pytest
from sqlalchemy import func, select, text
from sqlalchemy.orm import sessionmaker

from app.core.deps import current_user
from app.db.models import (Application, ApplicationStage, ApplicationStatus, AttendanceCalendarDay, AuditEntry, Candidate, Client,
                           Company, CustomReport, CustomReportRow, Designation, JobRequirement, Lead, Notification, Order, Remark,
                           Role, Session as LoginSession, Source, StaffAttendanceSession, Task, TaskEvent, TaskKind, TodoItem,
                           TodoSheetRow, User, not_deleted_user)
from app.db.session import get_db
from app.services import account_merge
from test_database_naming import _migrate, schema_database  # noqa: F401  (fixture)

NOW = datetime(2026, 12, 20, 6, 0, tzinfo=timezone.utc)
DAY = date(2026, 12, 18)


@pytest.fixture
def world(schema_database):  # noqa: F811
    _migrate(schema_database, "head")
    sessions = sessionmaker(bind=schema_database, autoflush=False, expire_on_commit=False)
    with sessions() as db:
        for key, name, role in (("admin", "Administrator", Role.admin), ("md", "Sudhagar", Role.manager), ("dup", "Gayathri", Role.staff),
                                ("dupmd", "Sudhagar", Role.staff), ("rec", "Yuvaraj", Role.staff)):
            db.add(User(id=key, name=name, email=f"{key}@example.test", role=role, active=True, password_hash="x"))
        db.flush()
        db.add(Client(id="client", name="Mr Contact"))
        db.flush()
        db.add(Company(id="company", client_id="client", name="Gulf Builders", country="UAE"))
        db.add(Designation(id="designation", title="Welder"))
        db.flush()
        db.add(Order(id="order", company_id="company", designation_id="designation", openings=4, country="Qatar"))
        db.flush()
        # the duplicate's work
        db.add(Candidate(id="c1", ref="CND-1", name="Candidate one", phone="9000000001", source=Source.walk_in, owner_id="dup",
                         created_by="dup", intake_owner_id="dup"))
        db.add(Candidate(id="c2", ref="CND-2", name="Candidate two", phone="9000000002", source=Source.walk_in, owner_id="admin",
                         created_by="dup"))
        db.flush()
        db.add(Application(id="a1", candidate_id="c1", order_id="order", owner_id="dup", current_stage=2, status=ApplicationStatus.active))
        db.flush()
        db.add(ApplicationStage(application_id="a1", stage=1, attempt=1, outcome="Passed", completed_by="dup", owner_id="dup",
                                completed_at=NOW - timedelta(days=2), data={"by": "dup"}))
        db.add(Task(id="t1", kind=TaskKind.initial_call, title="Initial call", candidate_id="c1", owner_id="dup"))
        db.flush()
        db.add(TaskEvent(kind="assignment", task_id="t1", candidate_id="c1", owner_id="dup", event_key="assign:t1", occurred_at=NOW,
                         meta={"fromOwnerId": "rec", "toOwnerId": "dup"}))
        db.add(Remark(task_id="t1", body="Called, will come", author_id="dup"))
        db.add(TodoItem(owner_id="dup", title="Call agent", due_at=NOW))
        db.add(TodoSheetRow(owner_id="dup", work_date=DAY, section="admin", purpose="Call agent", status="pending", created_by_id="dup"))
        # both have a current Custom report sheet: the duplicate's becomes an earlier page, its entries stay
        db.add_all([CustomReport(id="cr-dup", owner_id="dup", title="Calls", is_primary=True),
                    CustomReport(id="cr-dup-old", owner_id="dup", title="Calls (earlier)", is_primary=False),
                    CustomReport(id="cr-admin", owner_id="admin", title="Admin sheet", is_primary=True)])
        db.flush()
        db.add_all([CustomReportRow(report_id="cr-dup", cells={}, status="completed"), CustomReportRow(report_id="cr-dup-old", cells={}, status="pending")])
        # attendance: two sessions, one calendar day that clashes with the admin's own mark and one that does not
        db.add_all([StaffAttendanceSession(user_id="dup", checked_in_at=NOW - timedelta(days=2, hours=9), checked_out_at=NOW - timedelta(days=2),
                                           checkin_request_key="k1", checkout_request_key="k2"),
                    StaffAttendanceSession(user_id="dup", checked_in_at=NOW - timedelta(hours=1), checkin_request_key="k3")])
        db.add_all([AttendanceCalendarDay(user_id="dup", attendance_date=DAY, status="PL", reason="Leave", actor_id="admin"),
                    AttendanceCalendarDay(user_id="admin", attendance_date=DAY, status="UL", reason="Admin's own mark", actor_id="md"),
                    AttendanceCalendarDay(user_id="dup", attendance_date=DAY - timedelta(days=1), status="PL", reason="Leave", actor_id="md")])
        db.add(Lead(id="lead1", name="A lead", phone="9100000001", owner_id="dup"))
        db.add(JobRequirement(id="jr1", owner_id="dup", owner_ids=["dup", "admin", "rec"], created_by="dup"))
        db.add(Notification(user_id="dup", kind="assignment", title="You were given a candidate"))
        db.add(LoginSession(id="login-dup", user_id="dup", expires_at=NOW + timedelta(days=30)))
        db.add(LoginSession(id="login-admin", user_id="admin", expires_at=NOW + timedelta(days=30)))
        db.add_all([AuditEntry(actor_id="dup", action="Recorded initial call", entity_type="candidate", entity_id="c1", meta={"called": True}),
                    AuditEntry(actor_id="dup", action="Daily report submitted", target="Gayathri", entity_type="user", entity_id="dup",
                               meta={"date": "2026-12-18"}),
                    AuditEntry(actor_id="admin", action="Candidate reassigned", entity_type="candidate", entity_id="c1",
                               meta={"fromUserId": "rec", "toUserId": "dup"}),
                    AuditEntry(actor_id="admin", action="Free text mentions dup", target="dup the person", entity_type="candidate",
                               entity_id="c2", meta={"note": "dupe of dup?"})])   # not an exact id token: never rewritten
        db.commit()
    return sessions


def references(db, user_id) -> dict[str, int]:
    """Every foreign-key column to auth_users (found in the catalog) that still holds `user_id`, with its row count."""
    columns = db.execute(text("""
SELECT k.relname, a.attname FROM pg_constraint c JOIN pg_class k ON k.oid = c.conrelid
  JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY (c.conkey)
 WHERE c.contype = 'f' AND c.confrelid = 'auth_users'::regclass AND c.conrelid <> 'auth_users'::regclass""")).all()
    assert len(columns) >= 70
    found = {}
    for table, column in columns:
        n = db.execute(text(f'SELECT count(*) FROM "{table}" WHERE "{column}" = :id'), {"id": user_id}).scalar()
        if n:
            found[f"{table}.{column}"] = n
    return found


def merge(world, source="dup", target="admin", *, dry_run, actor="admin"):
    with world() as db:
        return account_merge.merge(db, db.get(User, actor), source, target, dry_run=dry_run)


def as_counts(result) -> dict:
    return {f"{m['table']}.{m['column']}": m["rows"] for m in result["moves"]}


# ------------------------------------------------------------------ the merge itself

def test_dry_run_changes_nothing_and_counts_exactly_what_the_real_merge_does(world):
    with world() as db:
        before = references(db, "dup")
    dry = merge(world, dry_run=True)
    assert dry["dryRun"] is True and dry["done"] is False
    with world() as db:
        assert references(db, "dup") == before                     # nothing written
        assert db.get(User, "dup").email == "dup@example.test" and db.get(User, "dup").active
    real = merge(world, dry_run=False)
    assert real["done"] is True
    for key in ("moves", "dropped", "adjusted", "cleared", "totalRows", "droppedRows", "adjustedRows"):
        assert dry[key] == real[key], key
    assert real["source"]["id"] == "dup" and real["source"]["name"] == "Gayathri" and real["source"]["role"] == "staff"
    assert real["target"]["id"] == "admin" and real["target"]["role"] == "admin"
    assert real["totalRows"] == sum(as_counts(real).values()) > 0


def test_after_the_merge_nothing_points_at_the_duplicate_and_the_real_account_has_everything(world):
    result = merge(world, dry_run=False)
    counts = as_counts(result)
    with world() as db:
        assert references(db, "dup") == {}                          # every FK column scanned dynamically
        assert db.get(Candidate, "c1").owner_id == "admin" and db.get(Candidate, "c1").created_by == "admin"
        assert db.get(Candidate, "c1").intake_owner_id == "admin" and db.get(Candidate, "c2").created_by == "admin"
        assert db.get(Application, "a1").owner_id == "admin"
        stage = db.scalar(select(ApplicationStage).where(ApplicationStage.application_id == "a1"))
        assert stage.completed_by == "admin" and stage.owner_id == "admin" and stage.data == {"by": "admin"}
        assert db.get(Task, "t1").owner_id == "admin"
        assert db.scalar(select(Remark.author_id)) == "admin"
        assert db.scalar(select(TaskEvent.meta)) == {"fromOwnerId": "rec", "toOwnerId": "admin"}
        assert db.scalar(select(TodoItem.owner_id)) == "admin"
        row = db.scalar(select(TodoSheetRow))
        assert row.owner_id == "admin" and row.created_by_id == "admin"
        assert db.get(Lead, "lead1").owner_id == "admin"
        requirement = db.get(JobRequirement, "jr1")
        assert requirement.owner_id == "admin" and requirement.owner_ids == ["admin", "rec"] and requirement.created_by == "admin"
        assert db.scalar(select(func.count()).select_from(Notification).where(Notification.user_id == "admin")) == 1
        # Custom report: every page and entry moved; the admin keeps ONE current sheet, the duplicate's is an earlier page now
        pages = {r.id: r for r in db.scalars(select(CustomReport))}
        assert {r.owner_id for r in pages.values()} == {"admin"}
        assert pages["cr-admin"].is_primary and not pages["cr-dup"].is_primary and not pages["cr-dup-old"].is_primary
        assert db.scalar(select(func.count()).select_from(CustomReportRow)) == 2
        # attendance: both sessions moved; the clashing calendar day keeps the admin's mark, the other day moved
        assert db.scalar(select(func.count()).select_from(StaffAttendanceSession).where(StaffAttendanceSession.user_id == "admin")) == 2
        marks = {(m.attendance_date, m.status) for m in db.scalars(select(AttendanceCalendarDay).where(AttendanceCalendarDay.user_id == "admin"))}
        assert marks == {(DAY, "UL"), (DAY - timedelta(days=1), "PL")}
        # audit: actions, the day-close entry about the person and the ids in meta follow; free text never changes
        audits = list(db.scalars(select(AuditEntry).order_by(AuditEntry.at, AuditEntry.id)))
        assert not any(a.actor_id == "dup" for a in audits)
        day_close = next(a for a in audits if a.action == "Daily report submitted")
        assert day_close.entity_id == "admin" and day_close.target == "Gayathri"
        assert next(a for a in audits if a.action == "Candidate reassigned").meta == {"fromUserId": "rec", "toUserId": "admin"}
        free = next(a for a in audits if a.action == "Free text mentions dup")
        assert free.target == "dup the person" and free.meta == {"note": "dupe of dup?"}
        merged = next(a for a in audits if a.action == "Merged account")
        assert merged.actor_id == "admin" and merged.entity_id == "admin" and merged.meta["source"]["id"] == "dup"
        assert merged.meta["counts"] == counts and merged.meta["totalRows"] == result["totalRows"]
        # the duplicate: soft-deleted, signed out, never listed again; its row stays for history
        source = db.get(User, "dup")
        assert source is not None and source.deleted and not source.active and source.password_hash is None
        assert source.email == "merged-dup@deleted.invalid" and source.name == "Gayathri"
        assert "dup" not in set(db.scalars(select(User.id).where(not_deleted_user())))
        assert db.get(LoginSession, "login-dup") is None and db.get(LoginSession, "login-admin") is not None
    assert counts["crm_candidates.owner_id"] == 1 and counts["crm_candidates.created_by"] == 2
    assert counts["staff_attendance_sessions.user_id"] == 2 and counts["staff_attendance_calendar.user_id"] == 1
    assert counts["custom_reports.owner_id"] == 2 and counts["system_audit_log.actor_id"] == 2
    assert counts["system_audit_log.entity_id (entity_type user / daily_goal)"] == 1
    assert counts["system_audit_log.meta (JSON)"] == 1 and counts["workflow_task_events.meta (JSON)"] == 1
    dropped = {f"{d['table']}.{d['column']}": d for d in result["dropped"]}
    assert dropped["staff_attendance_calendar.user_id"]["rows"] == 1
    assert dropped["staff_attendance_calendar.user_id"]["items"] == [{"attendance_date": DAY.isoformat(), "status": "PL"}]
    assert dropped["auth_sessions.user_id"]["rows"] == 1
    assert set(dropped) == {"staff_attendance_calendar.user_id", "auth_sessions.user_id"}   # nothing else is ever dropped here
    adjusted = {f"{a['table']}.{a['column']}": a for a in result["adjusted"]}
    assert adjusted["custom_reports.owner_id"]["items"] == [{"id": "cr-dup", "title": "Calls"}]


def test_merged_duplicate_cannot_sign_in(world):
    from app.api.routers import auth
    merge(world, dry_run=False)
    app = FastAPI(); app.include_router(auth.router)

    def database():
        with world() as db:
            yield db
    app.dependency_overrides[get_db] = database
    client = TestClient(app)
    response = client.post("/api/auth/login", json={"email": "dup@example.test", "password": "whatever-password-1"})
    assert response.status_code == 401


def test_an_open_session_on_both_accounts_closes_the_duplicates_and_keeps_its_time(world):
    with world() as db:
        db.add(StaffAttendanceSession(user_id="admin", checked_in_at=NOW - timedelta(minutes=30), checkin_request_key="k4"))
        db.commit()
    result = merge(world, dry_run=False)
    with world() as db:
        rows = list(db.scalars(select(StaffAttendanceSession).where(StaffAttendanceSession.user_id == "admin")))
        assert len(rows) == 3 and sum(row.checked_out_at is None for row in rows) == 1
    assert any(a["table"] == "staff_attendance_sessions" and a["rows"] == 1 for a in result["adjusted"])


def test_the_md_duplicate_merges_into_the_md(world):
    with world() as db:
        db.add(Candidate(id="c9", ref="CND-9", name="Candidate nine", phone="9000000009", source=Source.walk_in, owner_id="dupmd"))
        db.commit()
    merge(world, "dupmd", "md", dry_run=False)
    with world() as db:
        assert db.get(Candidate, "c9").owner_id == "md" and references(db, "dupmd") == {} and db.get(User, "dupmd").deleted


# ------------------------------------------------------------------ guards and the route

@pytest.fixture
def client(world):
    from app.api.routers import users
    app = FastAPI(); app.include_router(users.router)
    role = ["admin"]

    def database():
        with world() as db:
            yield db

    def me():
        with world() as db:
            return db.get(User, role[0])
    app.dependency_overrides[get_db] = database
    app.dependency_overrides[current_user] = me
    test_client = TestClient(app)
    test_client.role = role
    return test_client


def test_route_dry_run_by_default_then_real(client, world):
    preview = client.post("/api/users/dup/merge-into/admin")
    assert preview.status_code == 200 and preview.json()["dryRun"] is True and preview.json()["done"] is False
    body = preview.json()
    assert set(body) >= {"source", "target", "moves", "dropped", "totalRows", "done"}
    assert {"table", "column", "rows"} <= set(body["moves"][0]) and {"table", "rows", "reason"} <= set(body["dropped"][0])
    with world() as db:
        assert not db.get(User, "dup").deleted
    done = client.post("/api/users/dup/merge-into/admin?dryRun=false")
    assert done.status_code == 200 and done.json()["done"] is True and done.json()["moves"] == body["moves"]
    assert client.post("/api/users/dup/merge-into/admin?dryRun=false").status_code == 404   # already merged: gone
    assert "dup" not in {row["id"] for row in client.get("/api/users").json()}


@pytest.mark.parametrize("who", ["rec", "dup"])
def test_a_recruiter_may_not_merge(client, who):
    client.role[0] = who
    assert client.post("/api/users/dupmd/merge-into/md").status_code == 403


def test_the_md_may_merge(client):
    client.role[0] = "md"
    assert client.post("/api/users/dup/merge-into/admin").status_code == 200


def test_guards(client, world):
    assert client.post("/api/users/dup/merge-into/dup").status_code == 400
    assert client.post("/api/users/nobody/merge-into/admin").status_code == 404
    assert client.post("/api/users/dup/merge-into/nobody").status_code == 404
    assert client.post("/api/users/admin/merge-into/md").status_code == 409          # never the account you are signed in with
    client.post("/api/users/dupmd/merge-into/md?dryRun=false")
    assert client.post("/api/users/dup/merge-into/dupmd").status_code == 409         # never INTO a deleted account
    client.role[0] = "md"
    assert client.post("/api/users/admin/merge-into/md").status_code == 409          # the last real Admin cannot be merged away into an MD
    with world() as db:
        assert db.get(User, "admin").active and not db.get(User, "dup").deleted


# ------------------------------------------------------------------ the rules stay complete

def test_every_foreign_key_to_auth_users_is_handled_by_construction():
    """The service reads the FK columns from the metadata itself; this pins that every one is either moved by the generic UPDATE or
    named in a special list, and that the special lists only name real FK columns."""
    columns = {f"{t}.{c}" for t, c in account_merge.metadata_user_columns()}
    assert len(columns) >= 70
    special = set(account_merge.DELETE_FROM_SOURCE) | set(account_merge.CLEAR_ALWAYS) | set(account_merge.CLEAR_UNLESS_TARGET_IS_RECRUITER)
    assert special <= columns


def test_every_unique_index_on_a_person_column_has_a_merge_rule(schema_database):  # noqa: F811
    _migrate(schema_database, "head")
    with sessionmaker(bind=schema_database)() as db:
        fks, indexes, _types, _columns = account_merge._catalog(db)
    found = {name for table, column in fks for name in account_merge._indexes_on(indexes, table, column)}
    assert found, "the catalog scan found no unique index at all"
    missing = found - set(account_merge.UNIQUE_RULES)
    assert not missing, f"add a merge rule (account_merge.UNIQUE_RULES) for: {sorted(missing)}"
    assert set(account_merge.UNIQUE_RULES) == found, "a rule names an index that no longer exists"


def test_every_json_column_is_classified():
    columns = set(account_merge.metadata_json_columns())
    classified = set(account_merge.JSON_USER_REFERENCES) | set(account_merge.JSON_NOT_USER_REFERENCES)
    assert not set(account_merge.JSON_USER_REFERENCES) & set(account_merge.JSON_NOT_USER_REFERENCES)
    assert not columns - classified, f"classify these JSON columns in account_merge: {sorted(columns - classified)}"
    assert not classified - columns, f"these classified JSON columns no longer exist: {sorted(classified - columns)}"
