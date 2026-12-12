"""Custom report: each person (Recruiter, Admin, MD) keeps ONE sheet of their own, plus the read-only pages made before that rule.

The owner designs their sheet's columns (add, rename, reorder, delete) and writes its entries (automatic created/updated time, status,
manual order, and an editable "Date & time", `entryAt`, that starts as the creation time). An Admin or MD (`is_admin_level`) has every access: they open anybody's sheet and change it as its owner can (columns,
entries, Date & time, order, earlier pages), besides keeping their own. Camel-case JSON.

GET    /api/custom-reports/sheet?userId=            a person's sheet (default: the viewer's own, made on first call), in the page shape
                                                    plus canDesign (the owner, or an Admin/MD) and people: [{id, name, role}] (Admin/MD: the
                                                    active team in staff order; others: themselves). A sheet that does not exist yet is
                                                    made on first open (by its owner or by an Admin/MD).
GET    /api/custom-reports                          the EARLIER pages (not the sheets), for the "Earlier pages" list
POST   /api/custom-reports                          {title} makes the caller's sheet; 409 when they already have one
PATCH  /api/custom-reports/{id}, DELETE .../columns/{columnId}, GET/POST .../rows, PATCH/DELETE .../rows/{rowId}, POST .../rows/{rowId}/move
                                                    the owner, or an Admin/MD, edits the sheet
DELETE /api/custom-reports/{id}                     an earlier page (owner or Admin/MD); the sheet itself is 409 (it can be emptied, not deleted)

Earlier pages stay readable (owner; Admin/MD everyone's); their owner (or an Admin/MD) may delete them or their entries; every other change is 409.
"""
from __future__ import annotations

from datetime import date, datetime, time, timedelta
from typing import Annotated, Literal
from uuid import UUID
from zoneinfo import ZoneInfo

from fastapi import APIRouter, Depends, HTTPException, Query, Response
from pydantic import BaseModel, ConfigDict, Field, StringConstraints, field_validator
from sqlalchemy import func, select, update
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from app.core.config import get_settings
from app.core.deps import current_user
from app.core.roles import ROLE_ORDER, is_admin_level, role_value
from app.db.models import CustomReport, CustomReportRow, User, not_deleted_user
from app.db.session import get_db, transaction_session
from app.services.todo_sheet import clean_cell, clean_options

router = APIRouter(prefix="/api/custom-reports", tags=["custom-reports"])
Db = Annotated[Session, Depends(get_db)]
Viewer = Annotated[User, Depends(current_user)]
Title = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=120)]
Cell = Annotated[str, StringConstraints(max_length=4000)]
Status = Literal["pending", "completed"]
DisplayField = Literal["status", "createdAt", "updatedAt"]
Kind = Literal["text", "longtext", "dropdown", "date", "number"]
SHEET_TITLE = "Custom report"
READ_ONLY = "Earlier pages are read-only; use your Custom report."


class ReportInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    title: Title


class Column(BaseModel):
    model_config = ConfigDict(extra="forbid")
    id: UUID
    name: Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=80)]
    kind: Kind | None = None
    options: list[str] = Field(default_factory=list, max_length=60)


class ReportPatch(BaseModel):
    model_config = ConfigDict(extra="forbid")
    title: Title | None = None
    columns: list[Column] | None = Field(default=None, max_length=30)
    removedColumnIds: set[UUID] = Field(default_factory=set, max_length=30)
    displayFields: list[DisplayField] | None = Field(default=None, max_length=3)


class RowInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    cells: dict[str, Cell] = Field(default_factory=dict, max_length=30)
    status: Status = "pending"


class RowMove(BaseModel):
    model_config = ConfigDict(extra="forbid")
    direction: Literal["up", "down"]


class RowPatch(BaseModel):
    model_config = ConfigDict(extra="forbid")
    cells: dict[str, Cell] | None = Field(default=None, max_length=30)
    status: Status | None = None
    entryAt: datetime | None = None  # the entry's "Date & time" (it starts as when the entry was made)

    @field_validator("entryAt")
    @classmethod
    def _aware_entry_time(cls, value: datetime | None):
        if value is None:
            return value
        if value.tzinfo is None or value.utcoffset() is None:
            raise ValueError("Give the date and time with its time zone offset.")
        if not 2000 <= value.year <= 2100:
            raise ValueError("The date must be between the years 2000 and 2100.")
        return value


def _columns(report: CustomReport):
    return [column for column in report.columns if not column.get("deleted")]


def _report_json(report: CustomReport, name: str, viewer: User):
    return {
        "id": report.id, "title": report.title, "ownerId": report.owner_id, "ownerName": name,
        "columns": _columns(report), "displayFields": report.display_fields,
        "deletedColumns": [column for column in report.columns if column.get("deleted")] if report.owner_id == viewer.id or is_admin_level(viewer) else [],
        "createdAt": report.created_at, "updatedAt": report.updated_at,
        "editable": report.owner_id == viewer.id or is_admin_level(viewer), "isPrimary": report.is_primary,
    }


def _row_json(row: CustomReportRow, live_ids):
    return {
        "id": row.id, "cells": {key: value for key, value in row.cells.items() if key in live_ids}, "status": row.status,
        "position": row.position, "createdAt": row.created_at, "updatedAt": row.updated_at,
        "entryAt": row.entry_at or row.created_at,
    }


def _report(db: Session, viewer: User, report_id: str, *, edit: bool = False, earlier: bool = False, rows: bool = False):
    """A page the viewer may read; with `edit`, one they own and may change: their sheet, or (`earlier`, for deletes) an earlier page.
    An Admin or MD has every access to anybody's pages (columns, entries, earlier pages), as the owner has; `rows` is kept for the callers."""
    statement = select(CustomReport).where(CustomReport.id == report_id)
    if not is_admin_level(viewer.role):
        statement = statement.where(CustomReport.owner_id == viewer.id)
    # A column edit and a row write must agree on the set of column IDs.
    report = db.scalar(statement.with_for_update() if edit else statement)
    if report is None:
        raise HTTPException(404, "Report not found.")
    if edit and report.owner_id != viewer.id and not is_admin_level(viewer):
        raise HTTPException(403, "Only the owner can edit this report.")
    if edit and not earlier and not report.is_primary:
        raise HTTPException(409, READ_ONLY)
    return report


def _people(db: Session, viewer: User) -> list[dict]:
    if not is_admin_level(viewer):
        return [{"id": viewer.id, "name": viewer.name, "role": role_value(viewer)}]
    rank = {role.value: index for index, role in enumerate(ROLE_ORDER)}
    people = db.execute(select(User.id, User.name, User.role).where(User.active.is_(True), not_deleted_user())).all()
    people.sort(key=lambda person: (rank.get(role_value(person.role), len(rank)), (person.name or "").casefold(), person.id))
    return [{"id": person.id, "name": person.name, "role": role_value(person.role)} for person in people]


def _primary(db: Session, owner_id: str) -> CustomReport | None:
    return db.scalar(select(CustomReport).where(CustomReport.owner_id == owner_id, CustomReport.is_primary.is_(True)))


def _make_primary(db: Session, viewer: User, title: str, owner_id: str | None = None) -> bool:
    """Make the viewer's sheet in its own short transaction; False when it already exists (two first calls at once: the partial
    unique index lets one insert win and the other reads the winner's sheet)."""
    with transaction_session(db) as tx:
        try:
            tx.add(CustomReport(owner_id=owner_id or viewer.id, title=title, columns=[], is_primary=True))
            tx.commit()
            return True
        except IntegrityError:
            tx.rollback()
            return False


@router.get("/sheet")
def get_sheet(db: Db, viewer: Viewer, user_id: str | None = Query(None, alias="userId", max_length=36)):
    owner_id = user_id or viewer.id
    if owner_id != viewer.id and not is_admin_level(viewer):
        raise HTTPException(403, "You can only see your own Custom report.")
    if owner_id == viewer.id:
        name = viewer.name
    else:
        name = db.scalar(select(User.name).where(User.id == owner_id, not_deleted_user()))
        if name is None:
            raise HTTPException(404, "User not found.")
    sheet = _primary(db, owner_id)
    if sheet is None:  # made on first open: by its owner, or by an Admin/MD who has every access to it
        _make_primary(db, viewer, SHEET_TITLE, owner_id)
        sheet = _primary(db, owner_id)
    if sheet is None:  # (cannot happen after the insert above; kept so the response shape never breaks)
        body = {"id": None, "title": SHEET_TITLE, "ownerId": owner_id, "ownerName": name, "columns": [], "displayFields": [],
                "deletedColumns": [], "createdAt": None, "updatedAt": None, "editable": False, "isPrimary": True}
    else:
        body = _report_json(sheet, name, viewer)
    # canDesign: columns and entries can be changed: the owner, and an Admin or MD on anybody's sheet (every access).
    can_design = owner_id == viewer.id or is_admin_level(viewer)
    return {**body, "editable": can_design and body["id"] is not None, "canDesign": can_design, "people": _people(db, viewer)}


@router.get("")
def list_reports(db: Db, viewer: Viewer, owner: str | None = Query(None, max_length=36)):
    statement = select(CustomReport, User.name).join(User, User.id == CustomReport.owner_id).where(CustomReport.is_primary.is_(False))
    if not is_admin_level(viewer.role):
        if owner and owner != viewer.id:
            raise HTTPException(403, "You can only see your own reports.")
        owner = viewer.id
    if owner:
        statement = statement.where(CustomReport.owner_id == owner)
    return [_report_json(report, name, viewer) for report, name in db.execute(
        statement.order_by(CustomReport.updated_at.desc(), CustomReport.id)
    )]


@router.post("", status_code=201)
def create_report(body: ReportInput, db: Db, viewer: Viewer):
    if _primary(db, viewer.id) is not None or not _make_primary(db, viewer, body.title):
        raise HTTPException(409, "Each person has one Custom report.")
    return _report_json(_primary(db, viewer.id), viewer.name, viewer)


@router.patch("/{report_id}")
def update_report(report_id: str, body: ReportPatch, db: Db, viewer: Viewer):
    report = _report(db, viewer, report_id, edit=True)
    if body.title is not None:
        report.title = body.title
    if body.displayFields is not None:
        report.display_fields = list(dict.fromkeys(body.displayFields))
    if body.columns is not None:
        old = {column["id"]: column for column in report.columns}
        live_ids = {column["id"] for column in _columns(report)}
        ids = {str(column.id) for column in body.columns}
        names = {column.name.casefold() for column in body.columns}
        if len(ids) != len(body.columns) or len(names) != len(body.columns):
            raise HTTPException(422, "Use a different name and ID for each column.")
        if live_ids - ids != {str(key) for key in body.removedColumnIds}:
            raise HTTPException(409, "The columns changed. Refresh the page and try again.")
        columns = []
        for draft in body.columns:
            key = str(draft.id)
            existing = old.get(key)
            kind = draft.kind or (existing or {}).get("kind", "longtext")
            if existing and kind != existing.get("kind", "longtext"):
                raise HTTPException(422, "A saved column's type cannot be changed.")
            column = {"id": key, "name": draft.name}
            if draft.kind or (existing and "kind" in existing):
                try:
                    options = clean_options(kind, draft.options)
                except ValueError as failure:
                    raise HTTPException(422, str(failure)) from failure
                column.update(kind=kind, options=options or [])
            columns.append(column)
        report.columns = columns + [dict(column, deleted=True) for key, column in old.items() if key not in ids]
    db.commit()
    return _report_json(report, viewer.name, viewer)


@router.delete("/{report_id}", status_code=204)
def delete_report(report_id: str, db: Db, viewer: Viewer):
    report = _report(db, viewer, report_id, edit=True, earlier=True)
    if report.is_primary:
        raise HTTPException(409, "Your Custom report can be emptied, not deleted.")
    db.delete(report)
    db.commit()
    return Response(status_code=204)


@router.delete("/{report_id}/columns/{column_id}")
def delete_column(report_id: str, column_id: UUID, db: Db, viewer: Viewer):
    report = _report(db, viewer, report_id, edit=True)
    key = str(column_id)
    if key not in {column["id"] for column in _columns(report)}:
        raise HTTPException(404, "Column not found.")
    report.columns = [dict(column, deleted=True) if column["id"] == key else column for column in report.columns]
    db.commit()
    return _report_json(report, viewer.name, viewer)


@router.get("/{report_id}/rows")
def list_rows(
    report_id: str, db: Db, viewer: Viewer, q: str = Query("", max_length=200),
    status: Status | None = None, from_date: date | None = Query(None, alias="from"),
    to: date | None = None, page: int = Query(0, ge=0, le=100000),
    page_size: int = Query(20, alias="pageSize", ge=1, le=100),
):
    report = _report(db, viewer, report_id)
    live_ids = {column["id"] for column in _columns(report)}
    row = CustomReportRow
    rules = [row.report_id == report_id]
    if status:
        rules.append(row.status == status)
    if q.strip():
        cells = func.jsonb_each_text(row.cells).table_valued("key", "value")
        rules.append(select(1).select_from(cells).where(cells.c.key.in_(live_ids), cells.c.value.icontains(q.strip(), autoescape=True)).exists())
    if from_date and to and from_date > to:
        raise HTTPException(422, "From must be on or before To.")
    zone = ZoneInfo(get_settings().agency_timezone)
    if from_date:
        rules.append(row.updated_at >= datetime.combine(from_date, time.min, zone))
    if to and to < date.max:
        rules.append(row.updated_at < datetime.combine(to + timedelta(days=1), time.min, zone))

    statement = select(row, func.count().over().label("total")).where(*rules)
    rows = db.execute(statement.order_by(row.position, row.created_at, row.id).offset(page * page_size).limit(page_size)).all()
    total = rows[0].total if rows else (db.scalar(select(func.count()).select_from(row).where(*rules)) if page else 0)
    return {"items": [_row_json(item, live_ids) for item, _ in rows], "total": total, "page": page, "pageSize": page_size}


def _merged_cells(report: CustomReport, cells: dict[str, str], old: dict[str, str]):
    known = {column["id"]: column for column in _columns(report)}
    if cells.keys() - known.keys():
        raise HTTPException(422, "Reload the report before editing these columns.")
    merged = dict(old)
    for key, value in cells.items():
        column = known[key]
        try:
            clean = clean_cell({"kind": "longtext", "options": [], **column}, value)
        except ValueError as failure:
            raise HTTPException(422, str(failure)) from failure
        if clean:
            merged[key] = clean
        else:
            merged.pop(key, None)
    if not known.keys() & merged.keys():
        raise HTTPException(422, "Enter work details in at least one column.")
    return merged


@router.post("/{report_id}/rows", status_code=201)
def create_row(report_id: str, body: RowInput, db: Db, viewer: Viewer):
    report = _report(db, viewer, report_id, edit=True, rows=True)
    last = db.scalar(select(func.max(CustomReportRow.position)).where(CustomReportRow.report_id == report.id))
    row = CustomReportRow(report_id=report.id, cells=_merged_cells(report, body.cells, {}), status=body.status,
                          position=(-1 if last is None else last) + 1)
    report.updated_at = func.now()
    db.add(row)
    db.commit()
    return _row_json(row, {column["id"] for column in _columns(report)})


@router.patch("/{report_id}/rows/{row_id}")
def update_row(report_id: str, row_id: str, body: RowPatch, db: Db, viewer: Viewer):
    report = _report(db, viewer, report_id, edit=True, rows=True)
    row = db.scalar(select(CustomReportRow).where(CustomReportRow.id == row_id, CustomReportRow.report_id == report.id))
    if row is None:
        raise HTTPException(404, "Entry not found.")
    if body.cells is not None:
        row.cells = _merged_cells(report, body.cells, row.cells)
    if body.status is not None:
        row.status = body.status
    if body.entryAt is not None and body.entryAt != (row.entry_at or row.created_at):
        row.entry_at = body.entryAt
    if db.is_modified(row):
        report.updated_at = func.now()
    db.commit()
    return _row_json(row, {column["id"] for column in _columns(report)})


@router.post("/{report_id}/rows/{row_id}/move")
def move_row(report_id: str, row_id: str, body: RowMove, db: Db, viewer: Viewer):
    """Swap an entry with its neighbour in the report's full order (filters on the page do not change who the neighbour is)."""
    report = _report(db, viewer, report_id, edit=True, rows=True)  # the report lock serialises moves and new entries
    rows = list(db.scalars(select(CustomReportRow).where(CustomReportRow.report_id == report.id)
                           .order_by(CustomReportRow.position, CustomReportRow.created_at, CustomReportRow.id)))
    at = next((index for index, row in enumerate(rows) if row.id == row_id), None)
    if at is None:
        raise HTTPException(404, "Entry not found.")
    other = at - 1 if body.direction == "up" else at + 1
    live_ids = {column["id"] for column in _columns(report)}
    if not 0 <= other < len(rows):
        return {"items": [_row_json(rows[at], live_ids)]}
    rows[at], rows[other] = rows[other], rows[at]
    for position, row in enumerate(rows):  # also repairs any tie, so the order is always strict
        if row.position != position:
            # Setting updated_at to itself keeps the column's onupdate away: a move is not an edit of the entry's work.
            db.execute(update(CustomReportRow).where(CustomReportRow.id == row.id)
                       .values(position=position, updated_at=CustomReportRow.updated_at)
                       .execution_options(synchronize_session=False))
    report.updated_at = func.now()
    db.commit()
    for row in (rows[at], rows[other]):
        db.refresh(row)
    return {"items": [_row_json(rows[other], live_ids), _row_json(rows[at], live_ids)]}


@router.delete("/{report_id}/rows/{row_id}", status_code=204)
def delete_row(report_id: str, row_id: str, db: Db, viewer: Viewer):
    report = _report(db, viewer, report_id, edit=True, earlier=True, rows=True)
    row = db.scalar(select(CustomReportRow).where(CustomReportRow.id == row_id, CustomReportRow.report_id == report.id))
    if row is None:
        raise HTTPException(404, "Entry not found.")
    db.delete(row)
    report.updated_at = func.now()
    db.commit()
    return Response(status_code=204)
