"""Read the desk's existing wire fields in one PostgreSQL statement.

Independent JSON aggregates avoid a Cartesian join and repeated network round trips.
Only API fields and the small set of fields used for assembly cross the connection:
password hashes, raw OCR output, search vectors and file storage keys are not read.
This is a fresh database snapshot, not a cross-user cache.

The three largest collections (placements with their stage history, tasks and remarks: about nine tenths of a busy
agency's desk) leave the database already written as the API's JSON, camelCase keys and all, and go into the response
as they are. Turning them into rows and passing every row through its Pydantic model cost more than the whole query
(docs/performance.md has the numbers); writing the text costs PostgreSQL about what json_agg did.
"""

import json
from collections.abc import Callable
from typing import Any

from fastapi.encoders import jsonable_encoder
from pydantic import BaseModel
from sqlalchemy import JSON, DateTime, Integer, Select, Text, case, cast, func, literal, literal_column, or_, select
from sqlalchemy.dialects.postgresql import JSONB, aggregate_order_by
from sqlalchemy.exc import ProgrammingError
from sqlalchemy.orm import Session
from sqlalchemy.sql.elements import ColumnElement

from app.api.schemas import (
    ApplicationOut, CandidateOut, ClientOut, CompanyOut, DesignationOut,
    NotificationOut, OrderOut, RemarkOut, StageRecordOut, TaskOut, TodoOut, UserOut, camel,
)
from app.services.document_reading import pending_expression
from app.services.document_identity import rejected_expression
from app.core.roles import ADMIN_LEVEL_ROLES
from app.db.models import (
    AgencySettings, Application, ApplicationStage, Attachment, Candidate, Client, ClientStaff, Company,
    Currency, Designation, HIDDEN_EMAIL_DOMAINS, JobCategory, Notification, Order, Remark, Role, Task, TodoItem, User,
)
from app.services import agency_settings
from app.services.notification_scope import visible_notifications
from app.services.ingestion_revision import revision_expression
from app.services.document_status import latest_statement as manual_documents_statement
from app.services.parallel_reads import parallel_reads


def _fields(model, schema, *extra):
    """Use the response schema as an allowlist, excluding computed wire fields."""
    table = model.__table__
    names = dict.fromkeys([*schema.model_fields, *extra])
    return select(*(table.c[name] for name in names if name in table.c))


def client_staff_ids():
    """Each client's allocated CRM users as a JSON array of ids, in one correlated aggregate (no per-row query).

    Only people who can still work the client's candidates count: an active staff or MD account. A user who was
    deleted has no link left (ON DELETE CASCADE); one who was deactivated or made an admin simply stops being listed.
    """
    found = (
        select(func.json_agg(aggregate_order_by(ClientStaff.user_id, User.name.asc(), User.id.asc()), type_=JSON))
        .select_from(ClientStaff.__table__.join(User.__table__, User.id == ClientStaff.user_id))
        .where(ClientStaff.client_id == Client.id, User.active.is_(True), User.role.in_([Role.staff, Role.manager]))
        .correlate(Client)
        .scalar_subquery()
    )
    return func.coalesce(found, literal_column("'[]'::json")).label("staff_ids")


def _rows(name: str, statement: Select, *ordering):
    rows = statement.subquery(name)
    record = func.row_to_json(rows.table_valued())
    if ordering:
        record = aggregate_order_by(
            record,
            *(rows.c[column].desc() if descending else rows.c[column].asc()
              for column, descending in ordering),
        )
    return select(func.json_agg(record, type_=JSON)).scalar_subquery().label(name)


def row_defaults(schema: type[BaseModel], **overrides: Any) -> dict[str, Any]:
    """The wire value of every optional field of `schema` when the writer leaves it out, by wire name (JSON-ready).

    The slim desk leaves these keys out of each row and sends this map once (`rowDefaults`) so the browser puts them back."""
    found = {camel(name): field.get_default(call_default_factory=True)
             for name, field in schema.model_fields.items() if not field.is_required()}
    return jsonable_encoder({**found, **overrides})


# ---------------------------------------------------------------- rows written as wire JSON by PostgreSQL

class Written:
    """A field whose JSON text the statement builds itself (a nested list, a masked value); NULL means "none", which
    the slim desk leaves out and the full desk writes as `empty`."""

    __slots__ = ("text", "empty")

    def __init__(self, text: ColumnElement, empty: str) -> None:
        self.text = text
        self.empty = empty


def _constant(value: str) -> ColumnElement:
    """A fixed piece of the JSON (a key, a bracket) written into the statement: never data."""
    return literal_column("'" + value.replace("'", "''") + "'", Text)


def wire_timestamp(column) -> ColumnElement:
    """A timestamptz as Pydantic writes it ("2026-01-10T09:30:00.120000+05:30", "2026-01-10T09:30:00Z"): in the
    session's time zone like everything else the snapshot reads, with microseconds only when there are some."""
    stamp = func.to_char(column, _constant('YYYY-MM-DD"T"HH24:MI:SS.US TZH:TZM'))
    for old, new in ((".000000 ", " "), (" +00:00", "Z"), (" ", "")):
        stamp = func.replace(stamp, _constant(old), _constant(new))
    return _constant('"').concat(stamp).concat(_constant('"'))


def _json_text(column) -> ColumnElement:
    """A column's value as JSON text (NULL stays NULL), the way the wire models write it."""
    kind = column.type
    if isinstance(kind, DateTime):
        if not kind.timezone:
            raise TypeError(f"{column}: only timestamptz has a wire form here")
        return wire_timestamp(column)
    if isinstance(kind, (Integer, JSON)):  # JSONB too. Its text puts a space after ':' and ','; the parsed value is the same.
        return cast(column, Text)
    # Strings, enums and booleans: to_json escapes exactly as json.dumps(ensure_ascii=False) does.
    return cast(func.to_json(column), Text)


def _left_out_when(value, default) -> ColumnElement | None:
    """The SQL condition under which a field holds its slim default (None: only when NULL)."""
    if default is None:
        return None
    if isinstance(default, bool):
        return value.is_(default)
    if isinstance(default, (int, str)):
        return value == default
    if default == {}:
        return value == cast(literal("{}"), JSONB)
    raise TypeError(f"no SQL form for the default {default!r}")


def wire_object(schema: type[BaseModel], values, defaults: dict[str, Any] | None) -> ColumnElement:
    """One row as the JSON object `schema.model_dump(by_alias=True, mode="json")` gives, keys in the schema's order.

    `values` maps each field name to its column (or to a `Written`). With `defaults` (the slim desk) a key holding its
    default is left out, exactly as `rowDefaults` says; without, every key is written and NULL is `null`."""
    members = []
    for index, name in enumerate(schema.model_fields):
        key = camel(name)
        source = values[name]
        head = _constant(("{" if index == 0 else ",") + json.dumps(key) + ":")
        text, empty = (source.text, source.empty) if isinstance(source, Written) else (_json_text(source), "null")
        # A NOT NULL column (a primary key typed `str | None = None` in its schema) never holds a NULL default.
        never_default = key in (defaults or {}) and defaults[key] is None and getattr(source, "nullable", True) is False
        if defaults is None or key not in defaults or never_default:
            members.append(head.concat(func.coalesce(text, _constant(empty))))
            continue
        assert index, "the first key opens the object, so it can never be left out"
        when = None if isinstance(source, Written) else _left_out_when(source, defaults[key])
        # concat() skips NULL arguments, and `head || NULL` is NULL: a NULL value takes its key with it.
        members.append(head.concat(text) if when is None
                       else case((when, None), else_=head.concat(func.coalesce(text, _constant(empty)))))
    return func.concat(*members, _constant("}"))


def _wire_list(row: ColumnElement, *order_by) -> ColumnElement:
    """`[row,row,...]` over the rows of the enclosing select, NULL when there are none."""
    separator = aggregate_order_by(_constant(","), *order_by) if order_by else _constant(",")
    return _constant("[").concat(func.string_agg(row, separator)).concat(_constant("]"))


def _wire_column(name: str, statement: Select) -> ColumnElement:
    return func.coalesce(statement.scalar_subquery(), _constant("[]")).label(name)


# The document slots the desk snapshot reports on (data.DOCUMENT_SLOTS has the labels; a test keeps the two in step).
DESK_DOCUMENT_SLOTS = ("resume", "passport", "aadhaar", "source_bundle", "photo", "education", "experience")


def document_counts():
    """(subquery, column): how many files each candidate holds per desk slot, as one JSON object per candidate ({"passport": 2}).

    The compact snapshot carries this instead of every file's name, id, uploader and timestamps (about half of each
    candidate's bytes): the screens that list candidates only need to know which slots hold a file, and the few that
    show the files read one candidate's own profile when it opens. One grouped pass over the attachments, joined on.
    """
    per_slot = (
        select(Attachment.entity_id.label("candidate_id"), Attachment.slot.label("slot"), func.count().label("n"))
        .where(Attachment.entity_type == "candidate", Attachment.slot.in_(DESK_DOCUMENT_SLOTS), Attachment.deleted_at.is_(None))
        .group_by(Attachment.entity_id, Attachment.slot).subquery("per_slot")
    )
    per_candidate = (
        select(per_slot.c.candidate_id, func.jsonb_object_agg(per_slot.c.slot, per_slot.c.n).label("counts"))
        .group_by(per_slot.c.candidate_id).subquery("per_candidate")
    )
    return per_candidate, func.coalesce(per_candidate.c.counts, cast(literal("{}"), JSONB)).label("document_counts")


def snapshot_statements(user_id: str, *, compact: bool = False, slim: bool = False, settings: bool = True,
                        categories: bool = True) -> list[Select]:
    """The desk snapshot as three statements PostgreSQL answers side by side: everything but the big three, the
    placements, and the tasks with their remarks.

    One statement runs in one server process, and writing the two large collections is most of the work, so splitting
    them off cuts the wait to the slowest part. Each part is still one consistent snapshot of what it reads; the
    ingestion revision stays beside the candidates, so the token always describes exactly the candidates it came with.
    """
    supervisor = select(User.role.in_(ADMIN_LEVEL_ROLES)).where(User.id == user_id).scalar_subquery()
    owned_candidates = select(Candidate.id).where(Candidate.owner_id == user_id)
    visible_tasks = or_(supervisor, Task.owner_id == user_id)
    visible_applications = or_(supervisor, Application.candidate_id.in_(owned_candidates))
    candidate_fields = _fields(Candidate, CandidateOut, "created_at", "call_called",
                              "call_interested", "call_remarks", "call_recorded_at")
    if compact:
        # Resume text can dwarf the rest of the desk. Full profile reads and
        # server-side resume search retain it; list navigation does not need it.
        candidate_fields = candidate_fields.with_only_columns(*(
            literal("").label("resume_text") if column.name == "resume_text" else column
            for column in candidate_fields.selected_columns
        ))
    if slim:
        # Slim: per-slot file counts replace every candidate's file list (see `document_counts`).
        counted, counts_column = document_counts()
        candidate_fields = candidate_fields.add_columns(counts_column).select_from(
            Candidate.__table__.outerjoin(counted, counted.c.candidate_id == Candidate.id))
    # Placement summaries remain shared for Data Bank availability; another
    # recruiter's draft and detailed stage/task history do not cross the boundary.
    stage_list = (
        select(_wire_list(wire_object(StageRecordOut, ApplicationStage.__table__.c, row_defaults(StageRecordOut) if slim else None),
                          ApplicationStage.stage, ApplicationStage.attempt, ApplicationStage.id))
        .where(ApplicationStage.application_id == Application.id)
        .correlate(Application).scalar_subquery()
    )
    application_row = wire_object(ApplicationOut, {
        **Application.__table__.c,
        "draft": case((visible_applications, Application.draft), else_=cast(literal("{}"), JSONB)),
        "stages": Written(case((visible_applications, stage_list)), "[]"),
    }, row_defaults(ApplicationOut) if slim else None)
    candidate_files = select(
        Attachment.id, Attachment.entity_id, Attachment.slot, Attachment.version,
        Attachment.file_name, Attachment.size_kb, Attachment.uploaded_by, Attachment.uploaded_at, pending_expression(), rejected_expression(),
    ).where(Attachment.entity_type == "candidate", Attachment.deleted_at.is_(None))
    # DISTINCT ON returns only the latest agreement, not all historical versions.
    agreements = (
        select(Attachment.entity_id, Attachment.id, Attachment.file_name)
        .where(Attachment.entity_type == "company", Attachment.slot == "agreement", Attachment.deleted_at.is_(None))
        .distinct(Attachment.entity_id)
        .order_by(Attachment.entity_id, Attachment.version.desc())
    )
    # The agency profile and currency list ride in the same statement: no extra request or round trip.
    # `settings=False` leaves them out for a database that has not had migration 0017 yet.
    agency_row = select(
        AgencySettings.name, AgencySettings.short_name, AgencySettings.default_order_currency,
        AgencySettings.default_advance_currency, AgencySettings.home_calling_code,
        AgencySettings.default_nationality, AgencySettings.acknowledgement_text, AgencySettings.auto_assign,
        AgencySettings.updated_by, AgencySettings.updated_at,
    ).where(AgencySettings.id == 1).subquery("agency_row")
    settings_columns = [
        select(func.row_to_json(agency_row.table_valued())).scalar_subquery().label("agency"),
        _rows("currencies", select(Currency.code, Currency.name, Currency.symbol, Currency.active, Currency.sort_order),
              ("sort_order", False), ("code", False)),
    ] if settings else []
    # The job category list needs migration 0019; `categories=False` leaves it out for a database without it.
    if settings and categories:
        settings_columns.append(_rows("categories", select(JobCategory.id, JobCategory.name, JobCategory.is_active, JobCategory.sort_order),
                                      ("sort_order", False), ("name", False)))
    summary = select(
        # Use the candidates' SQL snapshot, so a completion between bootstrap
        # and the first browser poll cannot be mistaken for an initial baseline.
        revision_expression().label("ingestionRevision"),
        _rows("users", _fields(User, UserOut).add_columns(or_(*(User.email.like(f"%@{domain}") for domain in HIDDEN_EMAIL_DOMAINS)).label("deleted"))),
        _rows("clients", _fields(Client, ClientOut).add_columns(client_staff_ids())),
        _rows("companies", _fields(Company, CompanyOut)),
        _rows("designations", _fields(Designation, DesignationOut)),
        _rows("orders", _fields(Order, OrderOut)),
        _rows(
            "candidates",
            candidate_fields,
            ("created_at", True), ("id", False),
        ),
        # The slim desk carries per-slot counts on each candidate instead (above); the file lists, and the audit-log
        # read for manual checklist marks, are for the full snapshot and the one-candidate profile.
        *([] if slim else [_rows("files", candidate_files, ("version", False)),
                              _rows("manual_documents", manual_documents_statement())]),
        _rows("agreements", agreements),
        _rows("todos", _fields(TodoItem, TodoOut).where(TodoItem.owner_id == user_id)),
        _rows(
            "notifications",
            _fields(Notification, NotificationOut).where(Notification.user_id == user_id, visible_notifications(user_id)),
            ("created_at", True), ("id", False),
        ),
        *settings_columns,
    )
    # Finished JSON text (see the module docstring): each placement with its stage history inside, tasks and their remarks.
    placements = select(_wire_column("applications", select(_wire_list(application_row))))
    work = select(
        _wire_column("tasks", select(_wire_list(wire_object(TaskOut, Task.__table__.c, row_defaults(TaskOut) if slim else None)))
                     .where(visible_tasks)),
        # Remarks were never trimmed in the slim desk, so they always carry every key.
        _wire_column("remarks", select(_wire_list(wire_object(RemarkOut, Remark.__table__.c, None)))
                     .where(Remark.deleted_at.is_(None), Remark.task_id.in_(select(Task.id).where(visible_tasks)))),
    )
    return [summary, placements, work]


def snapshot_reads(user_id: str, *, compact: bool = False, slim: bool = False) -> list[Callable[[Session], dict[str, Any]]]:
    """The snapshot's statements as reads for `parallel_reads`, each answering {column: value} (see `read_snapshot`)."""
    use_settings = agency_settings.assume_present()
    use_categories = use_settings and agency_settings.assume_categories_present()
    statements = snapshot_statements(user_id, compact=compact, slim=slim, settings=use_settings, categories=use_categories)

    def summary(db: Session) -> dict[str, Any]:
        settings, categories = use_settings, use_categories
        try:
            row = db.execute(statements[0]).mappings().one()
        except ProgrammingError as error:
            if not settings:
                raise
            if agency_settings.is_missing_table(error):
                # An un-migrated database: read the desk without the settings and remember that for a little while.
                db.rollback()
                agency_settings.mark_present(False)
                settings = categories = False
            elif categories and agency_settings.is_missing_categories(error):
                # Settings are there, the category list (migration 0019) is not yet.
                db.rollback()
                agency_settings.mark_categories_present(False)
                categories = False
            else:
                raise
            retry = snapshot_statements(user_id, compact=compact, slim=slim, settings=settings, categories=categories)[0]
            row = db.execute(retry).mappings().one()
            if settings:
                agency_settings.mark_present(True)
        else:
            if settings:
                agency_settings.mark_present(True)
            if categories:
                agency_settings.mark_categories_present(True)
        snapshot = {name: rows or [] for name, rows in row.items() if name not in ("agency", "categories")}
        snapshot["agency"] = row["agency"] if "agency" in row else None
        # None (not an empty list) says the server has no category table.
        snapshot["categories"] = (row["categories"] or []) if "categories" in row else None
        agency_settings.note_snapshot(snapshot["agency"])
        return snapshot

    def written(statement: Select) -> Callable[[Session], dict[str, Any]]:
        return lambda db: dict(db.execute(statement).mappings().one())

    return [summary, *(written(statement) for statement in statements[1:])]


def read_snapshot(db: Session, user_id: str, *, compact: bool = False, slim: bool = False) -> dict[str, Any]:
    """The whole desk snapshot, its three statements run at once (see `snapshot_statements`).

    `applications`, `tasks` and `remarks` are finished JSON text in the wire form; everything else is rows."""
    snapshot: dict[str, Any] = {}
    for part in parallel_reads(db, *snapshot_reads(user_id, compact=compact, slim=slim)):
        snapshot.update(part)
    return snapshot
