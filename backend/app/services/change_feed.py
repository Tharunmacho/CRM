"""Capture which business data a committed transaction changed, and announce it to every open desk.

Real-time push has three parts; this module is the first and the pure-logic part of the rest:

  1. Capture (here). Every INSERT/UPDATE/DELETE the process runs is noted against its connection, by table, and
     the ORM adds entity ids when it flushed objects. Just before the transaction COMMITs, one
     `pg_notify('crm_changes', <small json>)` is sent on the same connection. PostgreSQL delivers a NOTIFY only if
     the transaction commits, so rolled-back work never reaches anyone and a committed write is never missed.
  2. Fan-out (`live_hub.py`): one LISTEN connection per process hands the payloads to open event streams.
  3. Delivery (`api/routers/events.py`): GET /api/events, a Server-Sent Events stream filtered per user.

Why statements and not only `Session.after_flush`: much of this code base writes with Core statements
(`db.execute(delete(Company)...)`, `update(Notification)...`), which never create ORM flush events. Watching the
statement stream catches every write path, including raw SQL and workers, with no change to any caller. The ORM
`after_flush` hook still runs because only it knows entity ids.

A payload carries topic names and opaque ids only (never names, numbers, e-mail text or any personal data):
    {"t": ["candidates", "tasks", "reports"], "ids": {"candidates": ["<uuid>"]}, "u": {"todos": ["<user-id>"]}, "at": 1730000000000}

Postgres only; on any other dialect (the unit tests run on SQLite) every hook returns at once.
Turn the whole feature off with CRM_LIVE_EVENTS=0.
"""

from __future__ import annotations

import json
import logging
import os
import re
import time
from contextlib import contextmanager
from contextvars import ContextVar
from functools import lru_cache

from sqlalchemy import event, inspect, text
from sqlalchemy.engine import Engine
from sqlalchemy.orm import Session
from sqlalchemy.pool import Pool

from app.core.roles import ADMIN_LEVEL_VALUES

log = logging.getLogger("uvicorn.error")

CHANNEL = "crm_changes"
MAX_PAYLOAD_BYTES = 7000  # PostgreSQL refuses a NOTIFY payload of 8000 bytes or more
MAX_IDS_PER_TOPIC = 25
_KEY = "crm_change_feed"

# Control topic: a sign-in session or account was removed or changed. Never sent to browsers; the event
# streams use it to re-check their user at once (force-logout, deactivation, role change).
AUTH_TOPIC = "_auth"
# Everything may have changed (the listener reconnected, or a subscriber fell behind): refetch the lot.
RESYNC_TOPIC = "*"

# Table -> the client-facing topics it feeds. An allow-list: a table that is not here (and not in IGNORED) is
# reported by a test, so a new table forces a decision instead of silently never pushing.
TOPIC_TABLES: dict[str, tuple[str, ...]] = {
    "crm_candidates": ("candidates",),
    "document_attachments": ("candidates", "documents"),
    "crm_applications": ("applications",),
    "crm_application_stages": ("applications",),
    "crm_application_feedback": ("feedback",),  # recruiter notes on the application form
    "crm_invoice_settings": ("candidates", "reports"),
    "crm_candidate_invoices": ("candidates", "documents", "reports"),
    "crm_invoice_payments": ("candidates", "reports"),
    "workflow_tasks": ("tasks",),
    "workflow_task_remarks": ("tasks",),
    "workflow_task_events": ("tasks",),
    "workflow_daily_work_items": ("tasks",),
    "workflow_daily_goals": ("tasks",),
    "workflow_settings": ("tasks",),
    "crm_client_contacts": ("clients",),
    "crm_client_staff": ("clients",),  # the CRM staff allocated to a client are part of the client's wire form
    "crm_reference_agencies": ("reference_agencies",),
    "crm_employer_companies": ("companies",),
    "crm_job_orders": ("orders",),
    "crm_job_designations": ("designations",),
    "crm_job_requirements": ("job_requirements",),  # the Job requirements sheet and its dashboard card
    "crm_job_requirement_fields": ("job_requirements",),
    "crm_job_requirement_options": ("job_requirements",),
    "system_notifications": ("notifications",),
    "personal_todos": ("todos",),
    "auth_users": ("users",),
    "staff_attendance_sessions": ("attendance",),
    "staff_attendance_requests": ("attendance",),
    "staff_presence_intervals": ("attendance",),
    "staff_attendance_hr_requests": ("attendance",),
    "staff_attendance_weekly_off": ("attendance",),
    "staff_attendance_work_timings": ("attendance",),
    "staff_attendance_duty_plans": ("attendance",),
    "staff_attendance_calendar": ("attendance",),
    "staff_attendance_adjustments": ("attendance",),
    "staff_attendance_cover_items": ("attendance",),
    "email_accounts": ("mail",),
    "email_messages": ("mail",),
    "email_attachments": ("mail",),
    "email_replies": ("mail",),
    "email_drafts": ("mail",),
    "email_draft_attachments": ("mail",),
    "email_send_attempts": ("mail",),
    "email_ingestion_jobs": ("mail", "documents"),
    "intake_acknowledgement_settings": ("mail", "whatsapp"),
    "intake_acknowledgements": ("mail", "whatsapp"),
    "whatsapp_channels": ("whatsapp",),
    "whatsapp_messages": ("whatsapp", "documents"),
    "whatsapp_conversations": ("whatsapp",),
    "whatsapp_send_attempts": ("whatsapp",),
    "whatsapp_delivery_events": ("whatsapp",),
    "whatsapp_templates": ("whatsapp",),
    "whatsapp_ignored_numbers": ("whatsapp",),  # the admin's list of numbers the CRM never reads or answers
    "document_extraction_jobs": ("documents",),
    "document_person_intakes": ("documents",),
    "document_person_groups": ("documents",),
    "ingestion_failures": ("documents",),
    "agency_settings": ("settings",),
    "currencies": ("settings",),
    "job_categories": ("settings",),
    "remark_templates": ("settings",),
    "crm_form_options": ("form_options", "settings"),
    "crm_leads": ("leads",),
    "crm_lead_batches": ("leads",),
    "crm_lead_activities": ("leads",),
    "crm_lead_status_templates": ("leads",),
}

# Internal bookkeeping that no screen shows: writing to it announces nothing.
IGNORED_TABLES = frozenset({
    "system_audit_log",           # the audit trail is written beside every change it records
    "workflow_assignment_cursor",  # round-robin cursor
    "workflow_daily_goal_progress",  # report snapshot refreshed by reads; screens show computed progress, so it announces nothing
    "staff_presence_clients",     # per-page heartbeat ordering checkpoint
    "email_oauth_states",         # short-lived consent handshakes
    "crm_worker_heartbeats",      # reading workers report in every few seconds; no screen shows the rows
    "crm_candidate_id_counters",  # RETIRED Data Bank ID counter (nothing writes it any more)
    "crm_traveller_id_counters",  # RETIRED Traveller number counter (nothing writes it any more)
    "todo_sheet_rows",            # the To Do sheet reads its own endpoint and re-reads every 45 seconds; it is not part of the workspace snapshot
    "todo_sheet_columns",         # the To Do box columns are read with the sheet itself; they are not part of the workspace snapshot
})

# Columns that workers rewrite continuously (heartbeats, retry clocks, OCR checkpoints). An UPDATE that sets only
# these is not news; it would wake every desk every few seconds for nothing.
NOISE_COLUMNS = frozenset({
    "updated_at", "worker_seen_at", "extraction_seen_at", "last_seen_at", "last_sync_at", "sync_state",
    "attempts", "next_attempt_at", "ready_at", "state", "lease_until", "draft", "last_run_at", "last_daily_check_date", "last_received_at",
})

# A change to any of these also stales the dashboard and report numbers built from them.
REPORT_SOURCES = frozenset({
    "candidates", "applications", "tasks", "clients", "companies", "orders", "designations", "attendance",
    "mail", "whatsapp", "documents", "users",
})
# Personal topics: only the owner is told when the writer named the owner (otherwise everyone is, harmlessly).
OWNER_COLUMN = {"personal_todos": ("todos", "owner_id"), "system_notifications": ("notifications", "user_id")}
OWNER_TOPICS = frozenset({"todos", "notifications"})

# Everything a browser may be told about. The two control topics are deliberately missing.
CLIENT_TOPICS = frozenset({
    "candidates", "applications", "tasks", "clients", "companies", "orders", "designations", "notifications",
    "todos", "users", "attendance", "mail", "whatsapp", "documents", "reports", "settings", "form_options", "leads",
    "reference_agencies", "feedback", "daily_report", "job_requirements",
})
# Only supervisors get entity ids; a recruiter's stream carries topic names alone.
ID_ROLES = ADMIN_LEVEL_VALUES  # admin and MD (stored as "manager")
# Candidate ids touched through related tables, so an open profile knows its candidate moved.
_CANDIDATE_LINKS = {"crm_applications": "candidate_id", "workflow_tasks": "candidate_id", "crm_candidate_invoices": "candidate_id"}
# These records invalidate screens but their own ids are neither candidate nor document ids.
# Invoice rows still contribute their actual candidate_id through _CANDIDATE_LINKS.
_TOPIC_ONLY_IDS = frozenset({"crm_invoice_settings", "crm_candidate_invoices", "crm_invoice_payments"})


def enabled() -> bool:
    return os.environ.get("CRM_LIVE_EVENTS", "1").strip().lower() not in {"0", "false", "off", "no"}


# A background pass that rewrites thousands of rows in small commits (the job-title fill after a deploy) must not announce
# every batch: each announcement empties the kept desk and makes every open browser read the whole workspace again, so for
# as long as the pass runs nobody is served from memory. Inside `quiet()` this thread's writes are not noted at all (neither
# here nor in the response memo); the pass calls `announce_once` when it is done.
_quiet: ContextVar[bool] = ContextVar("crm_changes_quiet", default=False)


def is_quiet() -> bool:
    return _quiet.get()


@contextmanager
def quiet():
    token = _quiet.set(True)
    try:
        yield
    finally:
        _quiet.reset(token)


def announce_once(bind, topics) -> None:
    """Tell this process's memo and every open desk, in one NOTIFY, that `topics` changed (the end of a `quiet()` pass)."""
    from app.services import response_cache
    response_cache.bump(topics)
    if not enabled() or bind.dialect.name != "postgresql":
        return
    pending = Pending()
    pending.topics.update(topics)
    payload = pending.payload()
    if payload:
        with bind.connect() as connection:
            connection.execute(text("SELECT pg_notify(:channel, :payload)"), {"channel": CHANNEL, "payload": payload})
            connection.commit()


# ------------------------------------------------------------------ statement parsing

_DML = re.compile(r'^\s*(INSERT\s+INTO|UPDATE(?:\s+ONLY)?|DELETE\s+FROM)\s+(?:"?public"?\.)?"?([A-Za-z_][A-Za-z0-9_]*)"?', re.I)
_SET = re.compile(r"\bSET\s+(.*?)(?:\s+(?:FROM|WHERE|RETURNING)\b|;?\s*$)", re.I | re.S)
_COLUMN = re.compile(r'(?:^|,)\s*"?([A-Za-z_][A-Za-z0-9_]*)"?\s*=')


@lru_cache(maxsize=1024)
def classify_statement(statement: str) -> tuple[str, str] | None:
    """('INSERT'|'UPDATE'|'DELETE', table) for a write that announces something, else None."""
    found = _DML.match(statement)
    if not found:
        return None
    verb = found.group(1).split()[0].upper()
    table = found.group(2)
    if table in IGNORED_TABLES:
        return None
    if verb == "UPDATE":
        assigned = _SET.search(statement)
        columns = set(_COLUMN.findall(assigned.group(1))) if assigned else set()
        if columns and columns <= NOISE_COLUMNS:
            return None
    if table in ("auth_sessions", "auth_users"):
        # Signing in only adds a session; removing or changing one can end someone's access.
        return (verb, table) if (table == "auth_users" or verb != "INSERT") else None
    if table not in TOPIC_TABLES:
        return None
    return verb, table


# ------------------------------------------------------------------ what one transaction changed

class Pending:
    """Changes noted on one connection since its last COMMIT/ROLLBACK."""

    __slots__ = ("topics", "ids", "owners", "owner_known", "candidates", "auth")

    def __init__(self) -> None:
        self.topics: set[str] = set()
        self.ids: dict[str, set[str]] = {}
        self.owners: dict[str, set[str]] = {}
        self.owner_known: set[str] = set()
        self.candidates: set[str] = set()
        self.auth = False

    def note_table(self, verb: str, table: str) -> None:
        if table == "auth_sessions":
            self.auth = True
            return
        if table == "auth_users" and verb != "INSERT":
            self.auth = True
        self.topics.update(TOPIC_TABLES.get(table, ()))

    def note_object(self, table: str, row_id: str | None, owner: str | None, candidate_id: str | None) -> None:
        topics = TOPIC_TABLES.get(table, ())
        for topic in topics:
            if row_id and table not in _TOPIC_ONLY_IDS:
                self.ids.setdefault(topic, set()).add(row_id)
        scoped = OWNER_COLUMN.get(table)
        if scoped:
            self.owner_known.add(scoped[0])
            if owner:
                self.owners.setdefault(scoped[0], set()).add(owner)
        if candidate_id:
            self.candidates.add(candidate_id)

    def payload(self, now_ms: int | None = None) -> str | None:
        topics = set(self.topics)
        if not topics and not self.auth:
            return None
        if topics & REPORT_SOURCES:
            topics.add("reports")
        if self.auth:
            topics.add(AUTH_TOPIC)
        body: dict = {"t": sorted(topics), "at": now_ms if now_ms is not None else int(time.time() * 1000)}
        ids = {topic: sorted(found, key=str) for topic, found in self.ids.items() if topic in topics and 0 < len(found) <= MAX_IDS_PER_TOPIC}
        if self.candidates and len(self.candidates) <= MAX_IDS_PER_TOPIC:
            ids["candidates"] = sorted(set(ids.get("candidates", [])) | self.candidates)
        owners = {topic: sorted(found) for topic, found in self.owners.items()
                  if topic in topics and topic in self.owner_known and 0 < len(found) <= MAX_IDS_PER_TOPIC}
        if ids:
            body["ids"] = ids
        if owners:
            body["u"] = owners
        text = json.dumps(body, separators=(",", ":"))
        if len(text.encode()) >= MAX_PAYLOAD_BYTES:  # unreachable with the caps above; kept as a hard guarantee
            body.pop("ids", None)
            body.pop("u", None)
            text = json.dumps(body, separators=(",", ":"))
        return text


def _pending(info: dict) -> Pending:
    pending = info.get(_KEY)
    if pending is None:
        pending = info[_KEY] = Pending()
    return pending


def announce_document_status(db, candidate_id):
    """A checklist confirmation is stored in audit history but changes the document views."""
    connection = db.connection()
    from app.services.response_cache import note_transaction_topics
    note_transaction_topics(connection, ("candidates", "documents", "reports"))
    if not enabled() or not _postgres(connection):
        return
    pending = _pending(connection.info)
    pending.topics.update(("candidates", "documents", "reports"))
    pending.note_object("crm_candidates", candidate_id, None, candidate_id)


def announce_daily_report(db, user_id):
    """A day-close submission is stored as an audit entry (an ignored table) but changes the Daily Work Report's Day-closed column and
    compliance line for everyone: announce the `daily_report` topic with the submitting user's id (opaque, supervisors only)."""
    connection = db.connection()
    if not enabled() or not _postgres(connection):
        return
    pending = _pending(connection.info)
    pending.topics.add("daily_report")
    pending.ids.setdefault("daily_report", set()).add(user_id)


# ------------------------------------------------------------------ what a given user may be told

def visible_to(payload: dict, role: str, user_id: str) -> dict | None:
    """The part of a NOTIFY payload this user may receive, in the shape the browser gets; None when nothing.

    - Personal topics (to-dos, notifications) go only to the owner when the writer named one.
    - Entity ids are for admin/MD; a recruiter's event is topic names only.
    - `users` goes to every role because every role's workspace shows colleagues' names (owners, assignees);
      withholding it would leave a renamed or added colleague stale for staff. It carries no data.
    - Control topics never leave the server.
    """
    owners = payload.get("u") or {}
    topics: list[str] = []
    for topic in payload.get("t") or ():
        if topic not in CLIENT_TOPICS:
            continue
        if topic in OWNER_TOPICS and topic in owners and user_id not in owners[topic]:
            continue
        topics.append(topic)
    if not topics:
        return None
    event_body: dict = {"topics": topics, "at": payload.get("at")}
    if role in ID_ROLES and payload.get("ids"):
        # Lead ids go to everyone who sees every lead (admin and MD); a recruiter gets the topic and refetches.
        shown = {topic: found for topic, found in payload["ids"].items() if topic in topics and (topic != "leads" or role in ADMIN_LEVEL_VALUES)}
        if shown:
            event_body["ids"] = shown
    return event_body


def merge_events(first: dict, second: dict) -> dict:
    """Combine two client-facing events into one (used when several arrive within one coalescing window)."""
    topics = list(dict.fromkeys([*first.get("topics", ()), *second.get("topics", ())]))
    merged: dict = {"topics": topics, "at": max(first.get("at") or 0, second.get("at") or 0) or None}
    if first.get("resync") or second.get("resync"):
        merged["resync"] = True
    ids: dict[str, list[str]] = {}
    for source in (first.get("ids") or {}, second.get("ids") or {}):
        for topic, found in source.items():
            ids[topic] = sorted(set(ids.get(topic, [])) | set(found))[: MAX_IDS_PER_TOPIC * 2]
    if ids and not merged.get("resync"):
        merged["ids"] = ids
    return merged


def is_auth_event(payload: dict) -> bool:
    return AUTH_TOPIC in (payload.get("t") or ())


# ------------------------------------------------------------------ hooks

def _postgres(conn) -> bool:
    return conn.dialect.name == "postgresql"


_CTE_DML = re.compile(r"(?:^|[\s(,])(INSERT\s+INTO|UPDATE(?:\s+ONLY)?|DELETE\s+FROM)\s", re.I)


def classify_statements(statement: str) -> list[tuple[str, str]]:
    """Every announcing write in a statement. A `WITH ... (UPDATE ...), (DELETE ...)` statement (one round trip for
    a whole multi-table change) carries several; a plain INSERT/UPDATE/DELETE carries at most one."""
    text = statement.lstrip()
    if text[:6].upper() in ("INSERT", "UPDATE", "DELETE"):
        found = classify_statement(statement)
        return [found] if found else []
    if text[:5].upper() != "WITH ":
        return []
    writes = []
    for match in _CTE_DML.finditer(statement):
        found = classify_statement(statement[match.start(1):])
        if found:
            writes.append(found)
    return writes


@lru_cache(maxsize=1024)
def rowcount_decides(statement: str) -> bool:
    """True when the statement's own row count says whether it changed anything: a plain write, or a ``WITH ... UPDATE``
    whose CTEs only read. A data-modifying CTE (``x AS (UPDATE ...)``) can change rows while the final SELECT returns none."""
    for match in _CTE_DML.finditer(statement):
        if statement[:match.start(1)].rstrip().endswith("("):
            return False
    return True


def _statement_hook(conn, cursor, statement, parameters, context, executemany):
    """Classify the write now; it is announced in ``_result_hook`` once the database says rows actually changed."""
    head = statement.lstrip()[:6].upper()
    if head not in ("INSERT", "UPDATE", "DELETE") and head[:5] != "WITH ":
        return
    if _quiet.get() or not _postgres(conn):
        return
    found = classify_statements(statement)
    if found:
        context._crm_writes = found


def _result_hook(conn, cursor, statement, parameters, context, executemany):
    """An UPDATE / DELETE / INSERT that matched no row is not news (an idle worker's empty claim used to wake every
    open desk several times a second and empty the shared response memo each time). Unknown counts (-1) announce."""
    found = getattr(context, "_crm_writes", None)
    if not found:
        return
    try:
        if cursor.rowcount == 0 and rowcount_decides(statement):
            return
    except Exception:  # a cursor without a row count: announce, as before
        pass
    pending = _pending(conn.info)
    for item in found:
        pending.note_table(*item)


def _commit_hook(conn):
    pending = conn.info.pop(_KEY, None)
    if pending is None:
        return
    payload = pending.payload()
    if payload is None:
        return
    raw = conn.connection.driver_connection if hasattr(conn.connection, "driver_connection") else None
    if raw is not None and hasattr(raw, "pgconn") and not getattr(raw, "autocommit", True):
        # One round trip instead of two: the NOTIFY and the COMMIT travel in the same message (a hosted database costs a full
        # network round trip per statement). The NOTIFY still joins this very transaction and is delivered only if the COMMIT
        # succeeds. The driver then finds nothing left to commit. A failed COMMIT is raised like any other commit failure.
        try:
            from psycopg import sql
            statement = sql.SQL("SELECT pg_notify({channel}, {payload}); COMMIT").format(
                channel=sql.Literal(CHANNEL), payload=sql.Literal(payload)).as_string(raw)
            with raw.cursor() as cursor:
                cursor.execute(statement, prepare=False)
        except Exception as error:
            raise _as_sqlalchemy_error(conn, error) from error
        return
    try:
        # The raw DBAPI cursor: no events, no statement log, and the NOTIFY joins this very transaction.
        with conn.connection.cursor() as cursor:
            cursor.execute("SELECT pg_notify(%s::text, %s::text)", (CHANNEL, payload))
    except Exception as error:  # never fail a save because the announcement could not be queued
        log.warning("Live change notification skipped (%s).", type(error).__name__)


def _as_sqlalchemy_error(conn, error):
    """The error the driver's own commit would have raised through SQLAlchemy (IntegrityError, OperationalError ...)."""
    from sqlalchemy import exc
    dbapi = getattr(conn.dialect, "loaded_dbapi", None) or conn.dialect.dbapi
    if isinstance(error, dbapi.Error):
        return exc.DBAPIError.instance(None, None, error, dbapi.Error, dialect=conn.dialect)
    return error


def _rollback_hook(conn):
    conn.info.pop(_KEY, None)


def _checkout_hook(dbapi_connection, connection_record, connection_proxy):
    connection_record.info.pop(_KEY, None)  # nothing carried over from a previous borrower


def _table_of(obj) -> str | None:
    table = getattr(obj, "__table__", None)
    return getattr(table, "name", None)


def _flush_hook(session: Session, flush_context) -> None:
    """Add entity ids (and the owner of personal rows) for ORM objects that were just flushed."""
    if _quiet.get():
        return
    try:
        bind = session.get_bind()
        if bind.dialect.name != "postgresql":
            return
        pending = _pending(session.connection().info)
        for objects, changed_only in ((session.new, False), (session.dirty, True), (session.deleted, False)):
            for obj in objects:
                table = _table_of(obj)
                if table not in TOPIC_TABLES:
                    continue
                if changed_only:
                    state = inspect(obj)
                    touched = set(state.committed_state)
                    if touched and touched <= NOISE_COLUMNS:
                        continue
                owner = getattr(obj, OWNER_COLUMN[table][1], None) if table in OWNER_COLUMN else None
                link = _CANDIDATE_LINKS.get(table)
                candidate_id = getattr(obj, link, None) if link else (getattr(obj, "id", None) if table == "crm_candidates" else None)
                pending.note_object(table, getattr(obj, "id", None), owner, candidate_id)
                pending.topics.update(TOPIC_TABLES[table])
    except Exception as error:  # ids are an optimisation; the statement hook already recorded the topics
        log.debug("Change feed could not read flushed objects (%s).", type(error).__name__)


_installed = False


def install() -> None:
    """Register the hooks once. Safe to call repeatedly; does nothing when CRM_LIVE_EVENTS=0."""
    global _installed
    if _installed or not enabled():
        return
    _installed = True
    event.listen(Engine, "before_cursor_execute", _statement_hook)
    event.listen(Engine, "after_cursor_execute", _result_hook)
    event.listen(Engine, "commit", _commit_hook)
    event.listen(Engine, "rollback", _rollback_hook)
    event.listen(Pool, "checkout", _checkout_hook)
    event.listen(Session, "after_flush", _flush_hook)
