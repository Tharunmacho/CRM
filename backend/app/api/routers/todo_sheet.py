"""Daily Management Organizer API (rules and definitions: app/services/todo_sheet.py).

All days are agency-time `YYYY-MM-DD`. Camel-case JSON. The six regular boxes are shared across employees. Priority is private to the MD's own sheet and workbook.

GET    /api/todo-sheet?date=&userId=            one person's sheet for a day: {date, today, userId, userName, sections, columns: {box: [column]}, catalog, deletedColumns, rows, summary}
                                                 (the day's lines plus earlier Pending ones, `carried`/`overdue` flagged; `catalog` (names used in any box) for Admin/MD only)
POST   /api/todo-sheet/columns                   {section, name, kind: text|longtext|dropdown|date|number, options?} -> the column (201)      Admin/MD only
PATCH  /api/todo-sheet/columns/{id}              {name?, options?} -> the column                                                               Admin/MD only
PUT    /api/todo-sheet/columns/order             {section, ids: [every live column id of the box, in the new order]} -> the box's columns     Admin/MD only
DELETE /api/todo-sheet/columns/{id}              204; the column is hidden, its cell values stay on the lines                                  Admin/MD only
POST   /api/todo-sheet/columns/{id}/restore      brings a deleted column back, with the values it held (its name must be free again)         Admin/MD only
POST   /api/todo-sheet/rows                      {workDate, section, cells: {columnId: value}, status, userId?} -> the line (201)
PATCH  /api/todo-sheet/rows/{id}                 any of {cells (merged; an empty value clears a cell), status} -> the line
POST   /api/todo-sheet/rows/{id}/move            {direction: up|down} -> {items: [moved line, neighbour?]}: swaps it with the line next to it in its box and day
DELETE /api/todo-sheet/rows/{id}                 204
GET    /api/todo-sheet/report?from=&to=&userId=all|<id>&rows=true|false
                                                 {period, scope, sections, columns, summary: {totals, bySection, byEmployee}, rows}
GET    /api/todo-sheet/report/export?from=&to=&userId=   the same report as an .xlsx file (one sheet per box with its own columns)
GET    /api/todo-sheet/register/export?from=&to=&userId=  the lines as an .xlsx with one sheet per box: that box's own columns, then Status
POST   /api/todo-sheet/import                    multipart {file, date, userId?, dryRun, createColumns}: read a workbook whose sheets/headings match the boxes/columns;
                                                 dryRun=true (default) only previews {total, importable, skipped, unplaced, byModule, missingColumns, rows, ...},
                                                 dryRun=false adds the importable lines (createColumns=true first creates the missing columns: Admin/MD only)

Who: everybody reads and writes their own sheet. An Admin or MD (role admin / manager) reads and writes anybody's, defines the columns and sees the whole
team in the report; anybody else naming another person gets 403, and a line that is not theirs is 404 (its existence is not revealed).
"""
from __future__ import annotations

from datetime import date, datetime, timezone
from typing import Any, Callable, Literal

from fastapi import APIRouter, Depends, File, Form, HTTPException, Query, Response, UploadFile, status
from pydantic import BaseModel, ConfigDict, Field, field_validator
from sqlalchemy import func, select, text as sql_text, update
from sqlalchemy.orm import Session

from app.core.deps import current_user
from app.core.roles import is_admin_level, role_value
from app.db.models import AuditEntry, TodoSheetColumn, TodoSheetRow, User, not_deleted_user
from app.db.session import get_db
from app.services import lead_parsing, todo_register
from app.services import todo_sheet as sheet

router = APIRouter(prefix="/api/todo-sheet", tags=["todo-sheet"])
Section = Literal["recruitment", "admin", "passport", "meetings", "interviews", "receivables", "payables", "priority"]
PriorityScope = Literal["priority"]
Status = Literal["pending", "completed"]
Kind = Literal["text", "longtext", "dropdown", "date", "number"]
DAY = r"^\d{4}-\d{2}-\d{2}$"


class ColumnIn(BaseModel):
    model_config = ConfigDict(str_strip_whitespace=True, extra="forbid")
    section: Section
    name: str = Field(min_length=1, max_length=sheet.MAX_COLUMN_NAME)
    kind: Kind = "text"
    options: list[str] = Field(default_factory=list, max_length=sheet.MAX_OPTIONS)


class ColumnPatch(BaseModel):
    model_config = ConfigDict(str_strip_whitespace=True, extra="forbid")
    name: str | None = Field(default=None, min_length=1, max_length=sheet.MAX_COLUMN_NAME)
    options: list[str] | None = Field(default=None, max_length=sheet.MAX_OPTIONS)


class ColumnOrder(BaseModel):
    model_config = ConfigDict(extra="forbid")
    section: Section
    ids: list[str] = Field(max_length=200)


class RowIn(BaseModel):
    model_config = ConfigDict(str_strip_whitespace=True, extra="forbid")
    workDate: date
    section: Section
    cells: dict[str, Any] = Field(default_factory=dict, max_length=200)
    status: Status = "pending"
    userId: str | None = None

    @field_validator("workDate")
    @classmethod
    def sane_day(cls, value: date):
        if abs((value - sheet.agency_today()).days) > 400:
            raise ValueError("Choose a date within a year of today.")
        return value


class RowMove(BaseModel):
    model_config = ConfigDict(extra="forbid")
    direction: Literal["up", "down"]
    visibleDate: date | None = None


class RowPatch(BaseModel):
    model_config = ConfigDict(str_strip_whitespace=True, extra="forbid")
    cells: dict[str, Any] | None = Field(default=None, max_length=200)
    status: Status | None = None


def _day(value: str | None, name: str) -> date | None:
    if value is None:
        return None
    try:
        return date.fromisoformat(value)
    except ValueError:
        raise HTTPException(422, f"{name} must be a date like 2026-12-01.")


def _target(db: Session, user: User, user_id: str | None) -> User:
    """Whose sheet the caller means: themselves, or (Admin/MD only) somebody else."""
    if user_id in (None, "", user.id):
        return user
    if not is_admin_level(user):
        raise HTTPException(status.HTTP_403_FORBIDDEN, "You can only open your own sheet.")
    person = db.scalar(select(User).where(User.id == user_id, not_deleted_user()))
    if person is None:
        raise HTTPException(404, "Person not found.")
    return person


def _can_use_priority(user: User, owner_id: str | None = None) -> bool:
    return role_value(user) == "manager" and owner_id in (None, "", user.id)


def _require_priority(user: User, owner_id: str | None = None) -> None:
    if not _can_use_priority(user, owner_id):
        raise HTTPException(403, "Priority is available only in your own MD organizer.")


def _priority_owner(db: Session, user: User, section: Section | None, owner_id: str | None = None) -> str | None:
    if section != "priority":
        return None
    _require_priority(user, owner_id)
    sheet.ensure_priority_columns(db, user.id)
    return user.id


def _can_edit_row(user: User, row: TodoSheetRow) -> bool:
    if row.section == "priority":
        return _can_use_priority(user, row.owner_id)
    return row.owner_id == user.id or is_admin_level(user)


def _own_row(db: Session, user: User, row_id: str) -> TodoSheetRow:
    row = db.scalar(select(TodoSheetRow).where(TodoSheetRow.id == row_id).with_for_update())
    if row is None or not _can_edit_row(user, row):
        raise HTTPException(404, "Line not found.")
    return row


def _line(db: Session, row: TodoSheetRow) -> dict:
    names = sheet.names_of(db, (row.owner_id, row.created_by_id, row.updated_by_id, row.completed_by_id))
    return sheet.serialise([row], names, row.work_date, row.work_date, sheet.live_columns(db, (row.section,), row.owner_id if row.section == "priority" else None))[0]


def _complete(row: TodoSheetRow, new: str, user: User, now: datetime) -> None:
    if new == row.status:
        return
    row.status = new
    row.completed_at, row.completed_by_id = (now, user.id) if new == "completed" else (None, None)


def _admin(user: User) -> None:
    if not is_admin_level(user):
        raise HTTPException(status.HTTP_403_FORBIDDEN, "Only an Admin or MD can change the columns.")


def _checked(call: Callable[[], Any]) -> Any:
    try:
        return call()
    except ValueError as error:
        raise HTTPException(422, str(error)) from None


def _free_name(db: Session, section: str, owner_id: str | None, name: str, ignore: str | None = None) -> None:
    taken = db.scalars(select(TodoSheetColumn.name).where(TodoSheetColumn.section == section, TodoSheetColumn.owner_id == owner_id, TodoSheetColumn.deleted.is_(False),
                                                          TodoSheetColumn.id != (ignore or "")))
    if name.casefold() in {n.casefold() for n in taken}:
        raise HTTPException(422, f"This box already has a column named {name}.")


def _column_name(section: str, name: str) -> str:
    clean = _checked(lambda: sheet.clean_name(name))
    if section == "priority" and todo_register.norm(clean) in {"sl no", "slno", "status"}:
        raise HTTPException(422, "SL.No and Status are built into the Priority box.")
    return clean


def _new_column(db: Session, user: User, section: str, owner_id: str | None,
                name: str, kind: str, options: list[str] | None) -> TodoSheetColumn:
    clean = _column_name(section, name)
    _free_name(db, section, owner_id, clean)
    last = db.scalar(select(func.max(TodoSheetColumn.position)).where(TodoSheetColumn.section == section, TodoSheetColumn.owner_id == owner_id))
    column = TodoSheetColumn(section=section, owner_id=owner_id, name=clean, kind=kind, options=_checked(lambda: sheet.clean_options(kind, options)),
                             position=0 if last is None else last + 1, created_by_id=user.id, updated_by_id=user.id)
    db.add(column)
    db.flush()
    if section != "priority":
        db.add(AuditEntry(actor_id=user.id, action="Added To Do column", entity_type="todo_sheet_column", entity_id=column.id, target=clean[:300],
                          meta={"section": section, "kind": kind}))
    return column


@router.get("")
def read_sheet(date_: str | None = Query(None, alias="date", pattern=DAY), userId: str | None = None,
               user: User = Depends(current_user), db: Session = Depends(get_db)) -> dict:
    day = _day(date_, "date") or sheet.agency_today()
    person = _target(db, user, userId)
    priority_owner = _priority_owner(db, user, "priority") if _can_use_priority(user, person.id) else None
    sections = (*sheet.SECTIONS[:2], sheet.PRIORITY, *sheet.SECTIONS[2:]) if priority_owner else sheet.SECTIONS
    keys = tuple(s["key"] for s in sections)
    sheet.ensure_passport_serial(db)
    columns = sheet.live_columns(db, keys, priority_owner)
    rows = sheet.load_rows(db, [person.id], day, day, columns, daily=True)
    next_serial = db.scalar(sql_text(
        "SELECT last_value + CASE WHEN is_called THEN 1 ELSE 0 END FROM todo_passport_serial"
    ))
    return {"nextPassportSerial": next_serial, "date": day.isoformat(), "today": sheet.agency_today().isoformat(), "userId": person.id, "userName": person.name,
            "sections": list(sections), "columns": columns, "catalog": sheet.catalog(db, keys, priority_owner) if is_admin_level(user) else [],
            "deletedColumns": sheet.deleted_columns(db, keys, priority_owner) if is_admin_level(user) else [],
            "rows": rows, "summary": sheet.tally(rows)}


# ------------------------------------------------------------------------------------------------------------------- columns

@router.post("/columns", status_code=status.HTTP_201_CREATED)
def add_column(body: ColumnIn, user: User = Depends(current_user), db: Session = Depends(get_db)) -> dict:
    _admin(user)
    owner_id = _priority_owner(db, user, body.section)
    column = _new_column(db, user, body.section, owner_id, body.name, body.kind, body.options)
    db.commit()
    return sheet.serialise_column(column)


@router.patch("/columns/{column_id}")
def change_column(column_id: str, body: ColumnPatch, user: User = Depends(current_user), db: Session = Depends(get_db)) -> dict:
    _admin(user)
    column = db.scalar(select(TodoSheetColumn).where(sheet.column_access(user.id if _can_use_priority(user) else None), TodoSheetColumn.id == column_id, TodoSheetColumn.deleted.is_(False)).with_for_update())
    if column is None:
        raise HTTPException(404, "Column not found.")
    changes = body.model_dump(exclude_unset=True)
    if any(v is None for v in changes.values()):
        raise HTTPException(422, "A field cannot be null.")
    if "options" in changes and column.kind != "dropdown":
        raise HTTPException(422, "Only a dropdown column has options.")
    if "name" in changes:
        name = _column_name(column.section, changes["name"])
        _free_name(db, column.section, column.owner_id, name, column.id)
        column.name = name
    if "options" in changes:
        column.options = _checked(lambda: sheet.clean_options("dropdown", changes["options"]))
    column.updated_by_id, column.updated_at = user.id, datetime.now(timezone.utc)
    if column.section != "priority":
        db.add(AuditEntry(actor_id=user.id, action="Changed To Do column", entity_type="todo_sheet_column", entity_id=column.id, target=column.name[:300],
                          meta={"section": column.section, "changed": sorted(changes)}))
    db.commit()
    return sheet.serialise_column(column)


@router.post("/columns/{column_id}/restore")
def restore_column(column_id: str, user: User = Depends(current_user), db: Session = Depends(get_db)) -> dict:
    _admin(user)
    column = db.scalar(select(TodoSheetColumn).where(sheet.column_access(user.id if _can_use_priority(user) else None), TodoSheetColumn.id == column_id).with_for_update())
    if column is None:
        raise HTTPException(404, "Column not found.")
    if column.deleted:
        _free_name(db, column.section, column.owner_id, column.name, column.id)
        last = db.scalar(select(func.max(TodoSheetColumn.position)).where(TodoSheetColumn.section == column.section, TodoSheetColumn.owner_id == column.owner_id))
        column.deleted, column.position = False, 0 if last is None else last + 1
        column.updated_by_id, column.updated_at = user.id, datetime.now(timezone.utc)
        if column.section != "priority":
            db.add(AuditEntry(actor_id=user.id, action="Restored To Do column", entity_type="todo_sheet_column", entity_id=column.id, target=column.name[:300],
                              meta={"section": column.section}))
        db.commit()
    return sheet.serialise_column(column)


@router.put("/columns/order")
def order_columns(body: ColumnOrder, user: User = Depends(current_user), db: Session = Depends(get_db)) -> dict:
    _admin(user)
    owner_id = _priority_owner(db, user, body.section)
    live = list(db.scalars(select(TodoSheetColumn).where(
        TodoSheetColumn.section == body.section, TodoSheetColumn.owner_id == owner_id,
        TodoSheetColumn.deleted.is_(False)).with_for_update()))
    if sorted(c.id for c in live) != sorted(body.ids) or len(set(body.ids)) != len(body.ids):
        raise HTTPException(422, "List every column of the box exactly once.")
    by_id = {c.id: c for c in live}
    for position, column_id in enumerate(body.ids):
        column = by_id[column_id]
        if owner_id and column.position != position:
            column.updated_by_id = user.id
        column.position = position
    db.commit()
    return {"columns": sheet.live_columns(db, (body.section,), owner_id)[body.section]}


@router.delete("/columns/{column_id}", status_code=status.HTTP_204_NO_CONTENT, response_model=None)
def delete_column(column_id: str, user: User = Depends(current_user), db: Session = Depends(get_db)):
    _admin(user)
    column = db.scalar(select(TodoSheetColumn).where(sheet.column_access(user.id if _can_use_priority(user) else None), TodoSheetColumn.id == column_id).with_for_update())
    if column is None or column.deleted:
        return Response(status_code=204)
    column.deleted, column.updated_by_id, column.updated_at = True, user.id, datetime.now(timezone.utc)
    if column.section != "priority":
        db.add(AuditEntry(actor_id=user.id, action="Deleted To Do column", entity_type="todo_sheet_column", entity_id=column.id, target=column.name[:300],
                          meta={"section": column.section, "kind": column.kind}))
    db.commit()
    return Response(status_code=204)


# ---------------------------------------------------------------------------------------------------------------------- lines

@router.post("/rows", status_code=status.HTTP_201_CREATED)
def add_row(body: RowIn, user: User = Depends(current_user), db: Session = Depends(get_db)) -> dict:
    priority_owner = _priority_owner(db, user, body.section, body.userId)
    person = _target(db, user, body.userId)
    if body.section == "passport":
        sheet.ensure_passport_serial(db)
    columns = sheet.live_columns(db, (body.section,), priority_owner)[body.section]
    if not columns:
        raise HTTPException(422, "This box has no columns yet.")
    cells = _checked(lambda: sheet.merge_cells(columns, None, body.cells))
    serial_column = next(
        (column["id"] for column in columns if todo_register.norm(column["name"]).replace(" ", "") == "sno"), None
    ) if body.section == "passport" else None
    if serial_column:
        cells.pop(serial_column, None)
    if not cells:
        raise HTTPException(422, "Type something in the line first.")
    now = datetime.now(timezone.utc)
    positions = select(TodoSheetRow.position).where(TodoSheetRow.owner_id == person.id, TodoSheetRow.section == body.section)
    if body.section == "passport":
        if serial_column:
            cells[serial_column] = str(db.scalar(sql_text("SELECT nextval('todo_passport_serial')")))
        first = db.scalar(select(func.min(positions.subquery().c.position)))
        position = 0 if first is None else first - 1
    else:
        last = db.scalar(select(func.max(positions.where(TodoSheetRow.work_date == body.workDate).subquery().c.position)))
        position = 0 if last is None else last + 1
    row = TodoSheetRow(owner_id=person.id, work_date=body.workDate, section=body.section, cells=cells, position=position,
                       created_by_id=user.id, updated_by_id=user.id)
    _complete(row, body.status, user, now)
    db.add(row)
    db.flush()
    db.commit()
    return _line(db, row)


@router.patch("/rows/{row_id}")
def change_row(row_id: str, body: RowPatch, user: User = Depends(current_user), db: Session = Depends(get_db)) -> dict:
    row = _own_row(db, user, row_id)
    changes = body.model_dump(exclude_unset=True)
    if any(v is None for v in changes.values()):
        raise HTTPException(422, "A field cannot be null.")
    columns = sheet.live_columns(db, (row.section,), row.owner_id if row.section == "priority" else None)[row.section]
    now = datetime.now(timezone.utc)
    changed = False
    if "cells" in changes:
        merged = _checked(lambda: sheet.merge_cells(columns, row.cells, changes["cells"]))
        live = {c["id"] for c in columns}
        if not any(v for k, v in merged.items() if k in live) and sheet.legacy_of(row) is None:
            raise HTTPException(422, "A line cannot be emptied; delete it instead.")
        if merged != (row.cells or {}):
            row.cells, changed = merged, True
    new_status = changes.get("status")
    if new_status is not None and new_status != row.status:
        _complete(row, new_status, user, now)
        changed = True
    if changed:
        row.updated_by_id, row.updated_at = user.id, now
        db.commit()
    return _line(db, row)


@router.post("/rows/{row_id}/move")
def move_row(row_id: str, body: RowMove, user: User = Depends(current_user), db: Session = Depends(get_db)) -> dict:
    """Swap a line with its neighbour among the same person's lines of the same box and day (who may edit the line may move it)."""
    row = _own_row(db, user, row_id)
    scope = (sheet.visible_filter([row.owner_id], body.visibleDate, body.visibleDate)
             if row.section == "passport" and body.visibleDate else TodoSheetRow.work_date == row.work_date)
    rows = list(db.scalars(select(TodoSheetRow).where(
        TodoSheetRow.owner_id == row.owner_id, scope, TodoSheetRow.section == row.section)
        .order_by(TodoSheetRow.position, TodoSheetRow.created_at, TodoSheetRow.id).with_for_update()))
    at = next((index for index, line in enumerate(rows) if line.id == row.id), None)
    if at is None:
        raise HTTPException(409, "This entry is no longer visible for the selected date.")
    other = at - 1 if body.direction == "up" else at + 1
    if not 0 <= other < len(rows):
        return {"items": [_line(db, row)]}
    positions = [line.position for line in rows] if row.section == "passport" else range(len(rows))
    rows[at], rows[other] = rows[other], rows[at]
    for position, line in zip(positions, rows):  # also repairs any tie, so the order is always strict
        if line.position != position:
            # updated_at is kept: a move is not an edit of the line's work.
            db.execute(update(TodoSheetRow).where(TodoSheetRow.id == line.id)
                       .values(position=position, updated_at=TodoSheetRow.updated_at).execution_options(synchronize_session=False))
    db.commit()
    for line in (rows[at], rows[other]):
        db.refresh(line)
    return {"items": [_line(db, rows[other]), _line(db, rows[at])]}


@router.delete("/rows/{row_id}", status_code=status.HTTP_204_NO_CONTENT, response_model=None)
def delete_row(row_id: str, user: User = Depends(current_user), db: Session = Depends(get_db)):
    row = db.scalar(select(TodoSheetRow).where(TodoSheetRow.id == row_id).with_for_update())
    if row is None:
        return Response(status_code=204)  # already gone: deleting twice is harmless
    if not _can_edit_row(user, row):
        raise HTTPException(404, "Line not found.")
    if row.section == "passport" and row.status == "pending":
        raise HTTPException(409, "Complete the passport entry before deleting it.")
    if row.section != "priority":
        first = sheet.legacy_text(sheet.legacy_of(row)) or next((v for v in (row.cells or {}).values() if v), "")
        db.add(AuditEntry(actor_id=user.id, action="Deleted organizer line", entity_type="todo_sheet_row", entity_id=row.id,
                          target=first[:300], meta={"owner": row.owner_id, "date": row.work_date.isoformat(), "section": row.section}))
    db.delete(row)
    db.commit()
    return Response(status_code=204)


# ---------------------------------------------------------------------------------------------------------------------- report

def _period(from_: str | None, to: str | None) -> tuple[date, date]:
    today = sheet.agency_today()
    start, end = _day(from_, "from") or today, _day(to, "to") or today
    if start > end:
        raise HTTPException(422, "The start date is after the end date.")
    if (end - start).days + 1 > sheet.MAX_DAYS:
        raise HTTPException(422, f"Choose at most {sheet.MAX_DAYS} days.")
    return start, end


def build_report(db: Session, user: User, from_: str | None, to: str | None, user_id: str | None, with_rows: bool = True) -> dict:
    start, end = _period(from_, to)
    if not is_admin_level(user) and user_id not in (None, "", "all", user.id):
        raise HTTPException(status.HTTP_403_FORBIDDEN, "You can only see your own report.")
    scope_user = None if user_id in (None, "", "all") else user_id
    if is_admin_level(user) and scope_user is not None:
        _target(db, user, scope_user)  # 404 for somebody who does not exist
    if not is_admin_level(user):
        owners: list[str] | None = [user.id]
    elif scope_user is None:
        owners = None
    else:
        owners = [scope_user]
    columns = sheet.live_columns(db)
    rows = sheet.load_rows(db, owners, start, end, columns)
    people = sheet.people_for(db, user, scope_user, {r["ownerId"] for r in rows})
    out = {
        "period": {"from": start.isoformat(), "to": end.isoformat(), "days": (end - start).days + 1},
        "generatedAt": datetime.now(timezone.utc), "scope": "team" if owners is None else "person",
        "forName": None if owners is None else people[0]["name"] if people else None,
        "sections": list(sheet.SECTIONS), "columns": columns,
        "summary": sheet.summarise(rows, people),
        "rows": rows,
    }
    if not with_rows:
        out["rows"] = []
    return out


@router.get("/report")
def report(from_: str | None = Query(None, alias="from", pattern=DAY), to: str | None = Query(None, pattern=DAY), userId: str | None = None,
           rows: bool = True, user: User = Depends(current_user), db: Session = Depends(get_db)) -> dict:
    return build_report(db, user, from_, to, userId, rows)


XLSX = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"


def _file_name(prefix: str, period: dict) -> str:
    return f'{prefix}-{period["from"]}' + ("" if period["from"] == period["to"] else f'-to-{period["to"]}') + ".xlsx"


@router.get("/report/export")
def export_report(from_: str | None = Query(None, alias="from", pattern=DAY), to: str | None = Query(None, pattern=DAY),
                  userId: str | None = None, user: User = Depends(current_user), db: Session = Depends(get_db)) -> Response:
    data = build_report(db, user, from_, to, userId)
    name = _file_name("daily-organizer", data["period"])
    return Response(sheet.workbook(data), media_type=XLSX,
                    headers={"Content-Disposition": f'attachment; filename="{name}"', "Cache-Control": "private, no-store"})


@router.get("/passport/export")
def export_passport(date_: str = Query(..., alias="date", pattern=DAY), userId: str | None = None,
                    user: User = Depends(current_user), db: Session = Depends(get_db)) -> Response:
    day = _day(date_, "date")
    person = _target(db, user, userId)
    sheet.ensure_passport_serial(db)
    columns = sheet.live_columns(db, ("passport",))
    rows = sheet.load_rows(db, [person.id], day, day, columns)
    body = todo_register.passport_workbook(rows, columns["passport"])
    return Response(body, media_type=XLSX, headers={"Content-Disposition": 'attachment; filename="PASSPORT.xlsx"',
                                                   "Cache-Control": "private, no-store"})


@router.get("/register/export")
def export_register(from_: str | None = Query(None, alias="from", pattern=DAY), to: str | None = Query(None, pattern=DAY),
                    userId: str | None = None, section: PriorityScope | None = None,
                    user: User = Depends(current_user), db: Session = Depends(get_db)) -> Response:
    if section == "priority":
        start, end = _period(from_, to)
        priority_owner = _priority_owner(db, user, section, userId)
        columns = sheet.live_columns(db, (section,), priority_owner)
        rows = sheet.load_rows(db, [user.id], start, end, columns)
        name = _file_name("priority", {"from": start.isoformat(), "to": end.isoformat()})
        body = todo_register.register_workbook(rows, columns, priority=True)
        return Response(body, media_type=XLSX, headers={"Content-Disposition": f'attachment; filename="{name}"', "Cache-Control": "private, no-store"})
    data = build_report(db, user, from_, to, userId)
    period = data["period"]
    name = _file_name("daily-organizer-sheets", period)
    body = todo_register.register_workbook(data["rows"], data["columns"], with_who=data["scope"] == "team", with_date=period["from"] != period["to"])
    return Response(body, media_type=XLSX, headers={"Content-Disposition": f'attachment; filename="{name}"', "Cache-Control": "private, no-store"})


# ---------------------------------------------------------------------------------------------------------------------- import

@router.post("/import")
def import_register(file: UploadFile = File(...), date_: str = Form(..., alias="date", pattern=DAY), userId: str | None = Form(None),
                    dryRun: bool = Form(True), createColumns: bool = Form(False), section: PriorityScope | None = Form(None),
                    user: User = Depends(current_user), db: Session = Depends(get_db)) -> dict:
    day = _day(date_, "date")
    if abs((day - sheet.agency_today()).days) > 400:
        raise HTTPException(422, "Choose a date within a year of today.")
    if createColumns and not is_admin_level(user):
        raise HTTPException(status.HTTP_403_FORBIDDEN, "Only an Admin or MD can create columns.")
    priority_owner = _priority_owner(db, user, section, userId)
    person = _target(db, user, userId)
    data = file.file.read(sheet.MAX_IMPORT_BYTES + 1)
    try:
        parsed = todo_register.parse_workbook(data, priority=section == "priority")
    except lead_parsing.LeadFileError as error:
        raise HTTPException(error.status, error.message) from None
    if section is None and "passport" in parsed.headings:
        sheet.ensure_passport_serial(db)
    columns = sheet.live_columns(db, (section,) if section else sheet.SECTION_KEYS, priority_owner)
    names = {c["id"]: c["name"] for cols in columns.values() for c in cols}
    existing = db.scalars(select(TodoSheetRow).where(TodoSheetRow.owner_id == person.id, TodoSheetRow.work_date == day, TodoSheetRow.section.in_(columns))).all()
    taken = {todo_register.row_key(r.section, {names[k]: v for k, v in (r.cells or {}).items() if k in names}) for r in existing}
    remarks_restored = 0
    if any(row["section"] == "passport" for row in parsed.placed):
        if not dryRun:
            db.execute(sql_text("SELECT pg_advisory_xact_lock(hashtext('todo_passport_import'))"))
        remarks = next((col for col in columns["passport"] if todo_register.norm(col["name"]) == "remarks"), None)
        matches = {}
        passport_rows = db.execute(select(TodoSheetRow.id, TodoSheetRow.owner_id, TodoSheetRow.cells)
                                   .where(TodoSheetRow.section == "passport"))
        for row_id, owner_id, cells in passport_rows:
            identity = todo_register.passport_identity({names[key]: value for key, value in (cells or {}).items() if key in names})
            if identity:
                taken.add(identity)
                if owner_id == person.id:
                    matches.setdefault(identity, []).append(row_id)
        if remarks:
            for row in parsed.placed:
                if row["section"] != "passport":
                    continue
                ids = matches.get(todo_register.passport_identity(row["values"]), [])
                note = next((value for heading, value in row["values"].items() if todo_register.norm(heading) == "remarks"), "")
                if len(ids) != 1 or not note.strip():
                    continue
                query = select(TodoSheetRow).where(TodoSheetRow.id == ids[0])
                saved = db.scalar(query if dryRun else query.with_for_update())
                if saved is not None and not (saved.cells or {}).get(remarks["id"], "").strip():
                    if not dryRun:
                        saved.cells = {**(saved.cells or {}), remarks["id"]: sheet.clean_cell(remarks, note)}
                    remarks_restored += 1
                    matches.pop(todo_register.passport_identity(row["values"]), None)
    result = todo_register.plan(parsed, columns, taken, createColumns)
    fresh = result.pop("fresh")
    result.update(userId=person.id, userName=person.name, date=day.isoformat(), imported=0, createdColumns=0,
                  remarksRestored=remarks_restored, canCreateColumns=is_admin_level(user))
    if dryRun or not fresh:
        if remarks_restored and not dryRun:
            db.commit()
        return result
    now = datetime.now(timezone.utc)
    made: dict[tuple[str, str], dict] = {}
    if createColumns:
        for box in columns:
            known = {todo_register.norm(c["name"]) for c in columns[box]}
            for heading in parsed.headings.get(box, []):
                key = (box, todo_register.norm(heading))
                texts = [r["extra"][heading] for r in fresh if r["section"] == box and heading in r["extra"]]
                if texts and key[1] not in known and key not in made:
                    made[key] = sheet.serialise_column(_new_column(db, user, box, priority_owner, heading, todo_register.kind_for(texts), None))
    positions: dict[str, int] = {}
    for key in {r["section"] for r in fresh}:
        last = db.scalar(select(func.max(TodoSheetRow.position)).where(
            TodoSheetRow.owner_id == person.id, TodoSheetRow.section == key,
            *([] if key == "passport" else [TodoSheetRow.work_date == day])))
        positions[key] = 0 if last is None else last + 1
    for item in fresh:
        cells = dict(item["cells"])
        for heading, text in item["extra"].items():
            column = made.get((item["section"], todo_register.norm(heading)))
            if column is not None:
                cells[column["id"]] = sheet.clean_cell(column, text)
        row = TodoSheetRow(owner_id=person.id, work_date=day, section=item["section"], cells=cells, position=positions[item["section"]],
                           created_by_id=user.id, updated_by_id=user.id)
        positions[item["section"]] += 1
        _complete(row, item["status"], user, now)
        db.add(row)
    if section is None:
        db.add(AuditEntry(actor_id=user.id, action="Imported organizer lines", entity_type="todo_sheet", entity_id=None, target=person.name,
                          meta={"owner": person.id, "date": day.isoformat(), "count": len(fresh), "columns": len(made), "file": (file.filename or "")[:120]}))
    db.commit()
    result["imported"] = len(fresh)
    result["createdColumns"] = len(made)
    return result
