"""Custom report pages and entries owned by each CRM employee."""
from __future__ import annotations

from datetime import date, datetime, time, timedelta
from typing import Annotated, Literal
from uuid import UUID
from zoneinfo import ZoneInfo

from fastapi import APIRouter, Depends, HTTPException, Query
from pydantic import BaseModel, ConfigDict, Field, StringConstraints
from sqlalchemy import func, select
from sqlalchemy.orm import Session

from app.core.config import get_settings
from app.core.deps import current_user
from app.core.roles import is_admin_level
from app.db.models import CustomReport, CustomReportRow, User
from app.db.session import get_db

router = APIRouter(prefix="/api/custom-reports", tags=["custom-reports"])
Db = Annotated[Session, Depends(get_db)]
Viewer = Annotated[User, Depends(current_user)]
Title = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=120)]
Cell = Annotated[str, StringConstraints(max_length=4000)]
Status = Literal["pending", "completed"]


class ReportInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    title: Title


class Column(BaseModel):
    model_config = ConfigDict(extra="forbid")
    id: UUID
    name: Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=80)]


class ReportPatch(BaseModel):
    model_config = ConfigDict(extra="forbid")
    title: Title | None = None
    columns: list[Column] | None = Field(default=None, max_length=30)


class RowInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    cells: dict[str, Cell] = Field(default_factory=dict, max_length=30)
    status: Status = "pending"


class RowPatch(BaseModel):
    model_config = ConfigDict(extra="forbid")
    cells: dict[str, Cell] | None = Field(default=None, max_length=30)
    status: Status | None = None


def _report_json(report: CustomReport, name: str, viewer: User):
    return {
        "id": report.id, "title": report.title, "ownerId": report.owner_id, "ownerName": name,
        "columns": report.columns, "createdAt": report.created_at, "updatedAt": report.updated_at,
        "editable": report.owner_id == viewer.id,
    }


def _row_json(row: CustomReportRow):
    return {
        "id": row.id, "cells": row.cells, "status": row.status,
        "createdAt": row.created_at, "updatedAt": row.updated_at,
    }


def _report(db: Session, viewer: User, report_id: str, *, edit: bool = False):
    statement = select(CustomReport).where(CustomReport.id == report_id)
    if not is_admin_level(viewer.role):
        statement = statement.where(CustomReport.owner_id == viewer.id)
    # A column edit and a row write must agree on the set of column IDs.
    report = db.scalar(statement.with_for_update() if edit else statement)
    if report is None:
        raise HTTPException(404, "Report not found.")
    if edit and report.owner_id != viewer.id:
        raise HTTPException(403, "Only the owner can edit this report.")
    return report


@router.get("")
def list_reports(db: Db, viewer: Viewer, owner: str | None = Query(None, max_length=36)):
    statement = select(CustomReport, User.name).join(User, User.id == CustomReport.owner_id)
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
    report = CustomReport(owner_id=viewer.id, title=body.title, columns=[])
    db.add(report)
    db.commit()
    return _report_json(report, viewer.name, viewer)


@router.patch("/{report_id}")
def update_report(report_id: str, body: ReportPatch, db: Db, viewer: Viewer):
    report = _report(db, viewer, report_id, edit=True)
    if body.title is not None:
        report.title = body.title
    if body.columns is not None:
        columns = [column.model_dump(mode="json") for column in body.columns]
        ids = {column["id"] for column in columns}
        names = {column["name"].casefold() for column in columns}
        if len(ids) != len(columns) or len(names) != len(columns):
            raise HTTPException(422, "Use a different name and ID for each column.")
        if any(column["id"] not in ids for column in report.columns):
            raise HTTPException(422, "Existing columns must stay in the report.")
        report.columns = columns
    db.commit()
    return _report_json(report, viewer.name, viewer)


@router.get("/{report_id}/rows")
def list_rows(
    report_id: str, db: Db, viewer: Viewer, q: str = Query("", max_length=200),
    status: Status | None = None, from_date: date | None = Query(None, alias="from"),
    to: date | None = None, page: int = Query(0, ge=0, le=100000),
    page_size: int = Query(20, alias="pageSize", ge=1, le=100),
):
    _report(db, viewer, report_id)
    row = CustomReportRow
    rules = [row.report_id == report_id]
    if status:
        rules.append(row.status == status)
    if q.strip():
        cells = func.jsonb_each_text(row.cells).table_valued("key", "value")
        rules.append(select(1).select_from(cells).where(cells.c.value.icontains(q.strip(), autoescape=True)).exists())
    if from_date and to and from_date > to:
        raise HTTPException(422, "From must be on or before To.")
    zone = ZoneInfo(get_settings().agency_timezone)
    if from_date:
        rules.append(row.updated_at >= datetime.combine(from_date, time.min, zone))
    if to and to < date.max:
        rules.append(row.updated_at < datetime.combine(to + timedelta(days=1), time.min, zone))

    statement = select(row, func.count().over().label("total")).where(*rules)
    rows = db.execute(statement.order_by(row.updated_at.desc(), row.id.desc()).offset(page * page_size).limit(page_size)).all()
    total = rows[0].total if rows else (db.scalar(select(func.count()).select_from(row).where(*rules)) if page else 0)
    return {"items": [_row_json(item) for item, _ in rows], "total": total, "page": page, "pageSize": page_size}


def _merged_cells(report: CustomReport, cells: dict[str, str], old: dict[str, str]):
    known = {column["id"] for column in report.columns}
    if cells.keys() - known:
        raise HTTPException(422, "Reload the report before editing these columns.")
    merged = {key: value for key, value in {**old, **cells}.items() if value.strip()}
    if not merged:
        raise HTTPException(422, "Enter work details in at least one column.")
    return merged


@router.post("/{report_id}/rows", status_code=201)
def create_row(report_id: str, body: RowInput, db: Db, viewer: Viewer):
    report = _report(db, viewer, report_id, edit=True)
    row = CustomReportRow(report_id=report.id, cells=_merged_cells(report, body.cells, {}), status=body.status)
    report.updated_at = func.now()
    db.add(row)
    db.commit()
    return _row_json(row)


@router.patch("/{report_id}/rows/{row_id}")
def update_row(report_id: str, row_id: str, body: RowPatch, db: Db, viewer: Viewer):
    report = _report(db, viewer, report_id, edit=True)
    row = db.scalar(select(CustomReportRow).where(CustomReportRow.id == row_id, CustomReportRow.report_id == report.id))
    if row is None:
        raise HTTPException(404, "Entry not found.")
    if body.cells is not None:
        row.cells = _merged_cells(report, body.cells, row.cells)
    if body.status is not None:
        row.status = body.status
    if db.is_modified(row):
        report.updated_at = func.now()
    db.commit()
    return _row_json(row)
