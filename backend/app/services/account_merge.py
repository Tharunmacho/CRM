"""Merge one person's duplicate account into their real account (Admin and MD only), in ONE transaction.

Why: a person can end up with two accounts (the owner's case: "Sudhagar" had a Recruiter account but is the MD; "Gayathri" had a
Recruiter account but is the Admin). Every report must show the work under the real account, so EVERYTHING the duplicate (the
*source*) holds moves to the real account (the *target*), and the source is then soft-deleted (never hard-deleted: its row stays so
old ids in history keep resolving; it can no longer sign in and no screen lists it).

What moves, discovered at run time so a table added later is covered without touching this file:

* every column with a foreign key to ``auth_users.id`` (the SQLAlchemy metadata AND the database catalog, so a column added by a
  migration only is still found): owners, created_by, completed_by, author_id, actor_id, attendance, presence, tasks, remarks ...
* user ids kept WITHOUT a foreign key (``NON_FK_REFERENCES`` below): audit entries about the person (``entity_type`` user /
  daily_goal, e.g. the day-close "Daily report submitted" the Monthly statement counts), and the JSON columns in
  ``JSON_USER_REFERENCES`` where an id is stored as a JSON string (``fromOwnerId`` / ``toUserId`` in audit and task-event meta, which
  the pending and assignment reports read; an approval's ``actorId``; a job requirement's ``owner_ids``; a picked person in a sheet
  cell). Every JSON column of the schema is classified in one of the two JSON tables below, and a test fails when a new one is not.
  Free text (names typed into ``target``, notes, emails) is history and is never rewritten.

Unique clashes (the two accounts each have a row for the same thing) are decided by ``UNIQUE_RULES``, keyed by index name and found
in the catalog. A unique index on a person column WITHOUT a rule refuses the merge (409) instead of guessing; a test keeps the rules
complete. Only per-day / per-person SETTINGS are ever dropped (the target's own row wins) and every dropped row is listed in the
answer. Work rows (candidates, applications, stages, tasks, remarks, to-do lines, Custom report pages and entries, leads, attendance
sessions ...) are never dropped: a clash there is resolved by changing a flag (an earlier Custom report page, a closed session, a
released daily-work slot), listed under ``adjusted``.

The source's sign-in sessions and unfinished mailbox sign-in links are deleted (it is signed out at once). ``dry_run`` performs the
very same statements and rolls back, so its counts are exactly what the real run does.
"""
from __future__ import annotations

from dataclasses import dataclass
import re

from fastapi import HTTPException
from sqlalchemy import bindparam, text
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from app.core.roles import is_real_admin, role_label
from app.db.models import DELETED_EMAIL_DOMAIN, AuditEntry, Base, Role, User


USERS_TABLE = "auth_users"

# Rows that only made sense while the source could sign in: deleted, not moved (listed under `dropped`).
DELETE_FROM_SOURCE: dict[str, str] = {
    "auth_sessions.user_id": "Sign-in sessions of the merged account (it is signed out).",
    "email_oauth_states.user_id": "Unfinished mailbox sign-in links of the merged account.",
}
# Live pointers that must not point at a person who cannot take that job: blanked instead of moved (listed under `cleared`).
# - The intake accounts route new candidates to an explicitly assigned RECRUITER only (client_routing.source_recruiter, and the
#   Accounts screen offers recruiters only): when the target is not a recruiter the account is left unassigned for the admin to set.
# - The round-robin cursor only remembers who got the last candidate: blank simply restarts the rotation.
CLEAR_UNLESS_TARGET_IS_RECRUITER: dict[str, str] = {
    "email_accounts.recruiter_id": "Intake mailbox routed to the merged recruiter; only a recruiter can own an intake account, so it is unassigned now.",
    "whatsapp_channels.recruiter_id": "WhatsApp line routed to the merged recruiter; only a recruiter can own an intake account, so it is unassigned now.",
}
CLEAR_ALWAYS: dict[str, str] = {
    "workflow_assignment_cursor.last_user_id": "Automatic assignment rotation pointer; the rotation simply restarts.",
}

# Audit entries ABOUT a person: entity_type -> the entity_id is a user id.
USER_ENTITY_TYPES = ("user", "daily_goal")
NON_FK_REFERENCES = (
    ("system_audit_log", "entity_id", "Audit entries about the person (entity_type user / daily_goal), e.g. day-close submissions."),
)

# JSON columns that may hold a user id as a JSON string (a key or a value): every exact `"<source id>"` token becomes the target id.
JSON_USER_REFERENCES: dict[str, str] = {
    "system_audit_log.meta": "fromUserId / toUserId / fromOwnerId / toOwnerId / recruiterId / userId / coverUserId ... of an action",
    "workflow_task_events.meta": "fromOwnerId / toOwnerId / actorId of a task assignment",
    "crm_lead_activities.meta": "previous and new owner of a lead",
    "staff_attendance_hr_requests.approvals": "actorId of the person who decided each approval stage",
    "crm_job_requirements.owner_ids": "the recruiters a requirement is assigned to (de-duplicated after the move)",
    "crm_job_requirements.details": "requirement form values (a picked person, if any)",
    "crm_job_requirements.positions": "requirement positions (a picked person, if any)",
    "crm_job_requirements.general": "requirement general details (a picked person, if any)",
    "crm_job_requirements.custom": "recruiter-added requirement columns (a picked person, if any)",
    "todo_sheet_rows.cells": "To Do line cells (a picked person, if any)",
    "todo_sheet_columns.options": "To Do column choices (a person choice, if any)",
    "custom_report_rows.cells": "Custom report entry cells (a picked person, if any)",
    "custom_reports.columns": "Custom report column definitions",
    "custom_reports.display_fields": "Custom report displayed fields",
    "personal_todos.details": "personal to-do details",
    "crm_applications.draft": "a saved stage draft (who it was saved for / by, if recorded)",
    "crm_application_stages.data": "a completed stage's form data (a picked person, if any)",
    "staff_attendance_duty_plans.shift": "a duty plan's shift",
    "staff_attendance_work_timings.shift": "a work timing's shift",
    "staff_attendance_cover_items.task_ids": "the tasks handed over during a leave cover",
}
# JSON columns that never hold a CRM user id, or must never be rewritten (an issued document, credentials, raw provider data).
JSON_NOT_USER_REFERENCES: dict[str, str] = {
    "crm_client_contacts.staff_contacts": "the client's own team (names and phones), not CRM users",
    "crm_reference_agencies.staff_contacts": "the agency's own team (names and phones), not CRM users",
    "crm_reference_agencies.specialisations": "text list",
    "crm_reference_agencies.preferred_countries": "text list",
    "crm_invoice_settings.profile": "the agency's invoice profile",
    "crm_job_designations.required_skills": "text list",
    "crm_job_orders.benefits": "text list",
    "crm_candidates.languages": "candidate content", "crm_candidates.designations": "candidate content",
    "crm_candidates.skills": "candidate content", "crm_candidates.education": "candidate content",
    "crm_candidates.work_history": "candidate content", "crm_candidates.field_sources": "where each candidate field was read from",
    "crm_candidates.source_claims": "document claims", "crm_candidates.ocr_data": "document reading output",
    "crm_lead_batches.column_map": "file header mapping", "crm_lead_batches.report": "import report",
    "crm_leads.extra": "the lead file's own columns", "crm_leads.raw": "the original lead row",
    "document_person_intakes.sources": "document pages", "document_person_intakes.pages": "document pages",
    "document_person_intakes.ignored_pages": "document pages",
    "document_person_groups.fields": "document reading output", "document_person_groups.pages": "document pages",
    "document_extraction_jobs.state": "document reading state", "document_extraction_jobs.result": "document reading output",
    "document_extraction_jobs.draft": "document reading draft",
    "email_accounts.secrets": "mailbox credentials: never touched", "email_accounts.sync_state": "provider sync cursor",
    "email_messages.to_addresses": "email addresses", "email_messages.cc_addresses": "email addresses",
    "email_messages.bcc_addresses": "email addresses", "email_messages.remote_operation": "provider operation",
    "email_messages.automation_headers": "email headers",
    "email_drafts.to_addresses": "email addresses", "email_drafts.cc_addresses": "email addresses",
    "email_drafts.bcc_addresses": "email addresses",
    "email_ingestion_jobs.state": "email reading state", "email_ingestion_jobs.inspection": "email reading output",
    "email_send_attempts.snapshot": "the email exactly as sent: immutable", "email_send_attempts.refused_recipients": "email addresses",
    "intake_acknowledgement_settings.whatsapp_template": "WhatsApp template", "whatsapp_templates.components": "WhatsApp template",
    "whatsapp_send_attempts.template": "WhatsApp template as sent", "whatsapp_messages.processing_state": "message reading state",
    "crm_candidate_invoices.snapshot": "the issued invoice exactly as printed: immutable",
}


@dataclass(frozen=True)
class UniqueRule:
    """How a clash on one unique index is resolved before the source's rows move.

    action: drop (delete the SOURCE's clashing settings row; the target's own row wins) | unprimary | close_session |
    close_presence | release_item (change a flag on a work row; nothing is deleted).
    keys: the index's other columns, compared between a source row and a target row. where: the index predicate (``{a}`` = alias)."""
    action: str
    keys: tuple[str, ...]
    reason: str
    where: str = ""
    label: tuple[str, ...] = ()   # columns returned to describe each dropped/adjusted row


UNIQUE_RULES: dict[str, UniqueRule] = {
    "crm_client_staff_pkey": UniqueRule("drop", ("client_id",), "Both accounts were allocated to the same client; the allocation is kept once.", label=("client_id",)),
    "staff_presence_clients_pkey": UniqueRule("drop", ("client_id",), "Browser presence marker of the same browser; kept once.", label=("client_id",)),
    "uq_attendance_calendar_day": UniqueRule("drop", ("attendance_date",), "Both accounts had an attendance calendar mark (leave/holiday/override) for the same day; the real account's mark is kept.", label=("attendance_date", "status")),
    "uq_attendance_duty_plan": UniqueRule("drop", ("attendance_date",), "Both accounts had a duty plan for the same day; the real account's plan is kept.", label=("attendance_date",)),
    "uq_attendance_weekly_off": UniqueRule("drop", ("week_start",), "Both accounts had a weekly off for the same week; the real account's is kept.", label=("week_start",)),
    "uq_attendance_work_timing": UniqueRule("drop", ("effective_from",), "Both accounts had a work timing starting the same day; the real account's is kept.", label=("effective_from",)),
    "uq_daily_goal_progress": UniqueRule("drop", ("goal_date", "metric"), "Daily goal progress of the same day and metric; the real account's is kept.", label=("goal_date", "metric")),
    "uq_daily_goal_scope_metric": UniqueRule("drop", ("metric",), "Both accounts had their own daily goal for the same metric; the real account's goal is kept.", where="{a}.user_id IS NOT NULL", label=("metric",)),
    "uq_document_extraction_source": UniqueRule("drop", ("group_id", "kind", "content_hash"), "The same file was read for both accounts; the real account's reading is kept.", label=("group_id", "kind")),
    "uq_custom_reports_owner_primary": UniqueRule("unprimary", (), "Both accounts had a current Custom report sheet: the merged account's becomes an earlier page (all its entries stay).", where="{a}.is_primary", label=("id", "title")),
    "ix_staff_attendance_one_open": UniqueRule("close_session", (), "Both accounts were checked in: the merged account's open session is closed now (its time stays).", where="{a}.checked_out_at IS NULL", label=("id",)),
    "ix_staff_presence_one_open": UniqueRule("close_presence", ("client_id",), "Open browser presence of the merged account closed.", where="{a}.ended_at IS NULL", label=("id",)),
    "uq_daily_work_task_owner_live": UniqueRule("release_item", ("task_id",), "Both accounts had a live daily-work slot for the same task: the open one is released (a completed one is never touched).", where="{a}.status <> 'released'", label=("id", "status")),
}


def _q(name: str) -> str:
    if not re.fullmatch(r"[a-z_][a-z0-9_]*", name):
        raise HTTPException(500, "Unexpected table or column name.")
    return '"' + name + '"'


def metadata_user_columns() -> list[tuple[str, str]]:
    """Every (table, column) with a foreign key to auth_users.id in the SQLAlchemy models (auth_users itself excluded)."""
    users = Base.metadata.tables[USERS_TABLE]
    found = []
    for table in Base.metadata.sorted_tables:
        if table is users:
            continue
        for column in table.columns:
            if any(fk.column.table is users for fk in column.foreign_keys):
                found.append((table.name, column.name))
    return sorted(found)


def metadata_json_columns() -> list[str]:
    found = []
    for table in Base.metadata.sorted_tables:
        for column in table.columns:
            if "JSON" in type(column.type).__name__.upper() or "JSON" in repr(column.type).upper():
                found.append(f"{table.name}.{column.name}")
    return sorted(found)


def _catalog(db: Session) -> tuple[list[tuple[str, str]], dict[str, list[tuple[str, str]]], dict[str, str], set[tuple[str, str]]]:
    """ONE round trip: the catalog's foreign keys to auth_users, every unique index of those tables, json column types, all columns."""
    rows = db.execute(text("""
SELECT 'fk' AS kind, k.relname AS tbl, a.attname AS col, NULL AS extra
  FROM pg_constraint c JOIN pg_class k ON k.oid = c.conrelid JOIN pg_namespace n ON n.oid = k.relnamespace
  JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY (c.conkey)
 WHERE c.contype = 'f' AND c.confrelid = 'public.auth_users'::regclass AND c.conrelid <> 'public.auth_users'::regclass
   AND n.nspname = 'public'
UNION ALL
SELECT 'ux', t.relname, i.relname, pg_get_indexdef(x.indexrelid)
  FROM pg_index x JOIN pg_class i ON i.oid = x.indexrelid JOIN pg_class t ON t.oid = x.indrelid
  JOIN pg_namespace n ON n.oid = t.relnamespace
 WHERE x.indisunique AND n.nspname = 'public' AND t.relname <> 'auth_users'
UNION ALL
SELECT 'col', table_name, column_name, data_type FROM information_schema.columns WHERE table_schema = 'public'
""")).all()
    fks = sorted({(r.tbl, r.col) for r in rows if r.kind == "fk"})
    indexes: dict[str, list[tuple[str, str]]] = {}
    for r in rows:
        if r.kind == "ux":
            indexes.setdefault(r.tbl, []).append((r.col, r.extra))
    types = {f"{r.tbl}.{r.col}": r.extra for r in rows if r.kind == "col"}
    columns = {(r.tbl, r.col) for r in rows if r.kind == "col"}
    return fks, indexes, types, columns


_INDEX_DEF = re.compile(r"USING \w+ \((?P<cols>.*?)\)(?: INCLUDE \(.*?\))?(?: WHERE (?P<where>.*))?$")


def _indexes_on(indexes: dict[str, list[tuple[str, str]]], table: str, column: str) -> list[str]:
    """Names of the unique indexes of `table` whose key (a column or an expression) uses `column`."""
    names = []
    for name, definition in indexes.get(table, []):
        match = _INDEX_DEF.search(definition)
        if match and re.search(rf"(?<![a-z0-9_]){re.escape(column)}(?![a-z0-9_])", match["cols"]):
            names.append(name)
    return names


def _person(user: User) -> dict:
    return {"id": user.id, "name": user.name, "role": user.role.value, "roleLabel": role_label(user), "email": user.email}


def _plain(value):
    return value.isoformat() if hasattr(value, "isoformat") else value


def _resolve(db: Session, table: str, column: str, index: str, rule: UniqueRule, params: dict) -> tuple[str, list[dict]]:
    """Apply one clash rule for the source's rows of table.column; returns (bucket, described rows)."""
    t, c = _q(table), _q(column)
    pred = lambda alias: (" AND " + rule.where.format(a=alias)) if rule.where else ""
    same = "".join(f" AND x.{_q(k)} IS NOT DISTINCT FROM s.{_q(k)}" for k in rule.keys)
    clash = f"EXISTS (SELECT 1 FROM {t} x WHERE x.{c} = :tgt{pred('x')}{same})"
    label = ", ".join(f"s.{_q(k)}" for k in rule.label) or "s.ctid"
    if rule.action == "drop":
        sql = f"DELETE FROM {t} s WHERE s.{c} = :src{pred('s')} AND {clash} RETURNING {label}"
        bucket = "dropped"
    elif rule.action == "unprimary":
        sql = f"UPDATE {t} s SET is_primary = false WHERE s.{c} = :src{pred('s')} AND {clash} RETURNING {label}"
        bucket = "adjusted"
    elif rule.action == "close_session":
        sql = (f"UPDATE {t} s SET checked_out_at = greatest(s.checked_in_at, now()) WHERE s.{c} = :src{pred('s')} AND {clash} "
               f"RETURNING {label}")
        bucket = "adjusted"
    elif rule.action == "close_presence":
        sql = (f"UPDATE {t} s SET ended_at = greatest(s.started_at, least(now(), s.last_seen_at)) WHERE s.{c} = :src{pred('s')} AND {clash} "
               f"RETURNING {label}")
        bucket = "adjusted"
    elif rule.action == "release_item":
        # Release whichever of the two live slots is still OPEN; two completed slots for one task cannot be merged without losing one.
        both_done = db.execute(text(
            f"SELECT count(*) FROM {t} s WHERE s.{c} = :src AND s.status = 'completed' AND EXISTS (SELECT 1 FROM {t} x WHERE x.{c} = :tgt "
            f"AND x.status = 'completed'{same})"), params).scalar()
        if both_done:
            raise HTTPException(409, f"Both accounts completed the same daily-work task ({both_done}); this cannot be merged automatically.")
        # (`same` compares x and s symmetrically, so it serves both directions.)
        target_label = ", ".join(f"x.{_q(k)}" for k in rule.label)
        target_open = db.execute(text(
            f"UPDATE {t} x SET status = 'released', released_at = now(), release_reason = 'reassigned' WHERE x.{c} = :tgt AND x.status = 'open' "
            f"AND EXISTS (SELECT 1 FROM {t} s WHERE s.{c} = :src AND s.status = 'completed'{same}) RETURNING {target_label}"), params).mappings().all()
        source_open = db.execute(text(
            f"UPDATE {t} s SET status = 'released', released_at = now(), release_reason = 'reassigned' WHERE s.{c} = :src AND s.status = 'open' "
            f"AND {clash} RETURNING {label}"), params).mappings().all()
        return "adjusted", [{k: _plain(v) for k, v in row.items()} for row in [*source_open, *target_open]]
    else:  # pragma: no cover - a typo in UNIQUE_RULES
        raise HTTPException(500, f"Unknown merge rule for {index}.")
    found = db.execute(text(sql), params).mappings().all()
    return bucket, [{k: _plain(v) for k, v in row.items()} for row in found]


def _sum(entries: list[dict]) -> int:
    return sum(entry["rows"] for entry in entries)


def merge(db: Session, actor: User, source_id: str, target_id: str, *, dry_run: bool) -> dict:
    """Move everything of `source_id` to `target_id` and soft-delete the source. One transaction; `dry_run` rolls it back."""
    from app.services import user_admin
    if source_id == target_id:
        raise HTTPException(400, "Choose two different accounts.")
    users = user_admin._directory(db, actor)   # locks the assignment cursor and every account; 403 unless an active Admin or MD
    by_id = {user.id: user for user in users}
    source, target = by_id.get(source_id), by_id.get(target_id)
    if source is None or source.deleted:
        raise HTTPException(404, "The account to merge was not found.")
    if target is None:
        raise HTTPException(404, "The account to merge into was not found.")
    if target.deleted:
        raise HTTPException(409, "You cannot merge into a deleted account.")
    if source.id == actor.id:
        raise HTTPException(409, "You cannot merge away the account you are signed in with.")
    if is_real_admin(source) and source.active and sum(row.active and is_real_admin(row) and not row.deleted for row in users) <= 1 \
            and not is_real_admin(target):
        raise HTTPException(409, "There must always be at least one active admin: merge into an Admin account instead.")

    params = {"src": source.id, "tgt": target.id}
    meta_columns = metadata_user_columns()
    fks, indexes, types, existing = _catalog(db)
    columns = sorted(set(fks) | {pair for pair in meta_columns if pair in existing})
    unhandled = [f"{table}.{column} ({name})" for table, column in columns for name in _indexes_on(indexes, table, column)
                 if name not in UNIQUE_RULES]
    if unhandled:
        raise HTTPException(409, "These accounts cannot be merged safely yet: no merge rule for " + ", ".join(unhandled) + ".")
    json_columns = [key for key in JSON_USER_REFERENCES if tuple(key.split(".", 1)) in existing]

    # ONE statement counts every place the source appears, so only the places that hold something are touched (round trips).
    parts, keys = [], []
    for table, column in columns:
        keys.append(("fk", table, column))
        parts.append(f"(SELECT count(*) FROM {_q(table)} WHERE {_q(column)} = :src)")
    keys.append(("entity", "system_audit_log", "entity_id"))
    parts.append("(SELECT count(*) FROM system_audit_log WHERE entity_type IN :types AND entity_id = :src)")
    for key in json_columns:
        table, column = key.split(".", 1)
        keys.append(("json", table, column))
        parts.append(f"(SELECT count(*) FROM {_q(table)} WHERE strpos(CAST({_q(column)} AS text), :token) > 0)")
    token = '"' + source.id.replace("\\", "\\\\").replace('"', '\\"') + '"'
    counted = db.execute(text("SELECT " + ", ".join(parts)).bindparams(bindparam("types", expanding=True)),
                         {**params, "types": list(USER_ENTITY_TYPES), "token": token}).one()
    held = {key: int(n or 0) for key, n in zip(keys, counted)}

    moves: list[dict] = []
    dropped: list[dict] = []
    adjusted: list[dict] = []
    cleared: list[dict] = []
    try:
        # The source signs out now; its open browser presence ends (the same helper deleting / signing out uses).
        from app.services.staff_activity import close_user_presence
        close_user_presence(db, source.id)
        db.flush()
        for table, column in columns:
            if not held[("fk", table, column)]:
                continue
            key = f"{table}.{column}"
            t, c = _q(table), _q(column)
            if key in DELETE_FROM_SOURCE:
                n = db.execute(text(f"DELETE FROM {t} WHERE {c} = :src"), params).rowcount
                dropped.append({"table": table, "column": column, "rows": n, "reason": DELETE_FROM_SOURCE[key], "items": []})
                continue
            if key in CLEAR_ALWAYS or (key in CLEAR_UNLESS_TARGET_IS_RECRUITER and target.role != Role.staff):
                n = db.execute(text(f"UPDATE {t} SET {c} = NULL WHERE {c} = :src"), params).rowcount
                cleared.append({"table": table, "column": column, "rows": n,
                                "reason": CLEAR_ALWAYS.get(key) or CLEAR_UNLESS_TARGET_IS_RECRUITER[key]})
                continue
            for index in _indexes_on(indexes, table, column):
                rule = UNIQUE_RULES[index]
                bucket, items = _resolve(db, table, column, index, rule, params)
                if items:
                    entry = {"table": table, "column": column, "rows": len(items), "reason": rule.reason, "items": items[:200]}
                    (dropped if bucket == "dropped" else adjusted).append(entry)
            n = db.execute(text(f"UPDATE {t} SET {c} = :tgt WHERE {c} = :src"), params).rowcount
            if n:
                moves.append({"table": table, "column": column, "rows": n})

        if held[("entity", "system_audit_log", "entity_id")]:
            n = db.execute(text("UPDATE system_audit_log SET entity_id = :tgt WHERE entity_type IN :types AND entity_id = :src")
                           .bindparams(bindparam("types", expanding=True)), {**params, "types": list(USER_ENTITY_TYPES)}).rowcount
            if n:
                moves.append({"table": "system_audit_log", "column": "entity_id (entity_type user / daily_goal)", "rows": n})

        target_token = '"' + target.id.replace("\\", "\\\\").replace('"', '\\"') + '"'
        for key in json_columns:
            table, column = key.split(".", 1)
            if not held[("json", table, column)]:
                continue
            t, c = _q(table), _q(column)
            cast = "json" if types.get(key) == "json" else "jsonb"
            if key == "crm_job_requirements.owner_ids":
                # The list follows the person, in order, without the same id twice (the same rule as deleting a user).
                n = db.execute(text("""
UPDATE crm_job_requirements SET owner_ids = (
    SELECT COALESCE(jsonb_agg(v ORDER BY first_at), '[]'::jsonb) FROM (
      SELECT v, min(ord) AS first_at FROM (
        SELECT CASE WHEN e = :src THEN :tgt ELSE e END AS v, ord FROM jsonb_array_elements_text(owner_ids) WITH ORDINALITY AS t(e, ord)
      ) s GROUP BY v) d)
  WHERE owner_ids @> jsonb_build_array(CAST(:src AS text))"""), params).rowcount
            else:
                n = db.execute(text(f"UPDATE {t} SET {c} = CAST(replace(CAST({c} AS text), :token, :target_token) AS {cast}) "
                                    f"WHERE strpos(CAST({c} AS text), :token) > 0"),
                               {"token": token, "target_token": target_token}).rowcount
            if n:
                moves.append({"table": table, "column": f"{column} (JSON)", "rows": n})

        # Soft delete, the way the app hides a removed account: the reserved `deleted.invalid` domain (never listed, never assignable,
        # never able to sign in: no password, inactive). The row stays, so every old id in history still resolves to a name.
        original = _person(source)
        source.email = f"merged-{source.id}@{DELETED_EMAIL_DOMAIN}"[:255]
        source.active = False
        source.password_hash = None
        source.receives_auto_assign = False
        source.on_leave = False
        total = _sum(moves)
        summary = {"source": original, "target": _person(target), "moves": moves, "dropped": dropped, "adjusted": adjusted,
                   "cleared": cleared, "totalRows": total, "droppedRows": _sum(dropped), "adjustedRows": _sum(adjusted),
                   "clearedRows": _sum(cleared)}
        db.add(AuditEntry(actor_id=actor.id, action="Merged account", target=target.name, entity_type="user", entity_id=target.id,
                          meta={"source": original, "target": _person(target), "totalRows": total,
                                "counts": {f"{m['table']}.{m['column']}": m["rows"] for m in moves},
                                "dropped": {f"{d['table']}.{d['column']}": d["rows"] for d in dropped},
                                "adjusted": {f"{a['table']}.{a['column']}": a["rows"] for a in adjusted},
                                "cleared": {f"{c['table']}.{c['column']}": c["rows"] for c in cleared}}))
        db.flush()
    except IntegrityError as exc:
        db.rollback()
        detail = str(getattr(exc, "orig", exc)).splitlines()[0][:300]
        raise HTTPException(409, f"The accounts could not be merged: {detail}. Nothing was changed.")
    except Exception:
        db.rollback()
        raise
    if dry_run:
        db.rollback()
        return {**summary, "dryRun": True, "done": False}
    db.commit()
    user_admin._forget_signins()
    return {**summary, "dryRun": False, "done": True}
