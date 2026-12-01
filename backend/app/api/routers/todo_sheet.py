"""Daily Management Organizer API (rules and definitions: app/services/todo_sheet.py).

All days are agency-time `YYYY-MM-DD`. Camel-case JSON.

GET    /api/todo-sheet?date=&userId=            one person's sheet for a day: {date, today, userId, userName, sections, rows, summary}
                                                 (the day's lines plus earlier Pending ones, `carried`/`overdue` flagged)
POST   /api/todo-sheet/rows                      {workDate, section, activity?, client, purpose, contact, remarks, status, userId?} -> the line (201)
PATCH  /api/todo-sheet/rows/{id}                 any of {section, activity, client, purpose, contact, remarks, status} -> the line
DELETE /api/todo-sheet/rows/{id}                 204
GET    /api/todo-sheet/report?from=&to=&userId=all|<id>&rows=true|false
                                                 {period, scope, sections, summary: {totals, bySection, byEmployee}, rows}
GET    /api/todo-sheet/report/export?from=&to=&userId=   the same report as an .xlsx file
GET    /api/todo-sheet/register/export?from=&to=&userId=  the lines in the CLIENT'S workbook format (sheets "Daily Task Register" and "6 Modules & Activities")
POST   /api/todo-sheet/import                    multipart {file, date, userId?, dryRun}: read a workbook in that format; dryRun=true (default) only
                                                 previews {total, importable, skipped, unplaced, byModule, rows, skippedRows, unplacedRows, notes},
                                                 dryRun=false adds the importable lines to that person's sheet for that day

Who: everybody reads and writes their own sheet. An Admin or MD (role admin / manager) reads and writes anybody's and sees the whole
team in the report; anybody else naming another person gets 403, and a line that is not theirs is 404 (its existence is not revealed).
"""
from __future__ import annotations

from datetime import date, datetime, timezone
from typing import Literal

from fastapi import APIRouter, Depends, File, Form, HTTPException, Query, Response, UploadFile, status
from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator
from sqlalchemy import func, select
from sqlalchemy.orm import Session

from app.core.deps import current_user
from app.core.roles import is_admin_level
from app.db.models import AuditEntry, TodoSheetRow, User, not_deleted_user
from app.db.session import get_db
from app.services import lead_parsing, todo_register
from app.services import todo_sheet as sheet

router = APIRouter(prefix="/api/todo-sheet", tags=["todo-sheet"])
Section = Literal["recruitment", "admin", "meetings", "interviews", "receivables", "payables"]
Status = Literal["pending", "completed"]
DAY = r"^\d{4}-\d{2}-\d{2}$"


class RowIn(BaseModel):
    model_config = ConfigDict(str_strip_whitespace=True, extra="forbid")
    workDate: date
    section: Section
    activity: str = Field(default="", max_length=60)
    client: str = Field(default="", max_length=300)
    purpose: str = Field(default="", max_length=1000)
    contact: str = Field(default="", max_length=300)
    remarks: str = Field(default="", max_length=4000)
    status: Status = "pending"
    userId: str | None = None

    @model_validator(mode="after")
    def own_activity(self):
        self.activity = sheet.check_activity(self.section, self.activity)
        return self

    @field_validator("workDate")
    @classmethod
    def sane_day(cls, value: date):
        if abs((value - sheet.agency_today()).days) > 400:
            raise ValueError("Choose a date within a year of today.")
        return value


class RowPatch(BaseModel):
    model_config = ConfigDict(str_strip_whitespace=True, extra="forbid")
    section: Section | None = None
    activity: str | None = Field(default=None, max_length=60)
    client: str | None = Field(default=None, max_length=300)
    purpose: str | None = Field(default=None, max_length=1000)
    contact: str | None = Field(default=None, max_length=300)
    remarks: str | None = Field(default=None, max_length=4000)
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


def _own_row(db: Session, user: User, row_id: str) -> TodoSheetRow:
    row = db.scalar(select(TodoSheetRow).where(TodoSheetRow.id == row_id).with_for_update())
    if row is None or (row.owner_id != user.id and not is_admin_level(user)):
        raise HTTPException(404, "Line not found.")
    return row


def _line(db: Session, row: TodoSheetRow) -> dict:
    names = sheet.names_of(db, (row.owner_id, row.created_by_id, row.updated_by_id, row.completed_by_id))
    return sheet.serialise([row], names, row.work_date, row.work_date)[0]


def _complete(row: TodoSheetRow, new: str, user: User, now: datetime) -> None:
    if new == row.status:
        return
    row.status = new
    row.completed_at, row.completed_by_id = (now, user.id) if new == "completed" else (None, None)


@router.get("")
def read_sheet(date_: str | None = Query(None, alias="date", pattern=DAY), userId: str | None = None,
               user: User = Depends(current_user), db: Session = Depends(get_db)) -> dict:
    day = _day(date_, "date") or sheet.agency_today()
    person = _target(db, user, userId)
    rows = sheet.load_rows(db, [person.id], day, day)
    return {"date": day.isoformat(), "today": sheet.agency_today().isoformat(), "userId": person.id, "userName": person.name,
            "sections": list(sheet.SECTIONS), "rows": rows, "summary": sheet.tally(rows)}


@router.post("/rows", status_code=status.HTTP_201_CREATED)
def add_row(body: RowIn, user: User = Depends(current_user), db: Session = Depends(get_db)) -> dict:
    person = _target(db, user, body.userId)
    if not any((body.client, body.purpose, body.contact, body.remarks)):
        raise HTTPException(422, "Type something in the line first.")
    now = datetime.now(timezone.utc)
    last = db.scalar(select(func.max(TodoSheetRow.position)).where(
        TodoSheetRow.owner_id == person.id, TodoSheetRow.work_date == body.workDate, TodoSheetRow.section == body.section))
    row = TodoSheetRow(owner_id=person.id, work_date=body.workDate, section=body.section, activity=body.activity or None, client=body.client, purpose=body.purpose,
                       contact=body.contact, remarks=body.remarks, position=0 if last is None else last + 1,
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
    if not any(changes.get(f, getattr(row, f)) for f in ("client", "purpose", "contact", "remarks")):
        raise HTTPException(422, "A line cannot be emptied; delete it instead.")
    now = datetime.now(timezone.utc)
    new_status = changes.pop("status", None)
    changed = False
    new_section = changes.pop("section", None) or row.section
    asked = changes.pop("activity", None) if "activity" in changes else None
    try:
        # the activity must belong to the (new) module; moving a line to another module drops an activity that module does not have
        activity = sheet.check_activity(new_section, asked) if asked is not None else (
            row.activity if row.activity in sheet.ACTIVITIES[new_section] else "")
    except ValueError as error:
        raise HTTPException(422, str(error)) from None
    if new_section != row.section:
        last = db.scalar(select(func.max(TodoSheetRow.position)).where(
            TodoSheetRow.owner_id == row.owner_id, TodoSheetRow.work_date == row.work_date, TodoSheetRow.section == new_section))
        row.section, row.position, changed = new_section, 0 if last is None else last + 1, True
    if (activity or None) != row.activity:
        row.activity, changed = activity or None, True
    for field, value in changes.items():
        if getattr(row, field) != value:
            setattr(row, field, value)
            changed = True
    if new_status is not None and new_status != row.status:
        _complete(row, new_status, user, now)
        changed = True
    if changed:
        row.updated_by_id, row.updated_at = user.id, now
        db.commit()
    return _line(db, row)


@router.delete("/rows/{row_id}", status_code=status.HTTP_204_NO_CONTENT, response_model=None)
def delete_row(row_id: str, user: User = Depends(current_user), db: Session = Depends(get_db)):
    row = db.scalar(select(TodoSheetRow).where(TodoSheetRow.id == row_id).with_for_update())
    if row is None:
        return Response(status_code=204)  # already gone: deleting twice is harmless
    if row.owner_id != user.id and not is_admin_level(user):
        raise HTTPException(404, "Line not found.")
    db.add(AuditEntry(actor_id=user.id, action="Deleted organizer line", entity_type="todo_sheet_row", entity_id=row.id,
                      target=(row.client or row.purpose)[:300], meta={"owner": row.owner_id, "date": row.work_date.isoformat(), "section": row.section}))
    db.delete(row)
    db.commit()
    return Response(status_code=204)


def build_report(db: Session, user: User, from_: str | None, to: str | None, user_id: str | None, with_rows: bool = True) -> dict:
    today = sheet.agency_today()
    start, end = _day(from_, "from") or today, _day(to, "to") or today
    if start > end:
        raise HTTPException(422, "The start date is after the end date.")
    if (end - start).days + 1 > sheet.MAX_DAYS:
        raise HTTPException(422, f"Choose at most {sheet.MAX_DAYS} days.")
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
    rows = sheet.load_rows(db, owners, start, end)
    people = sheet.people_for(db, user, scope_user, {r["ownerId"] for r in rows})
    out = {
        "period": {"from": start.isoformat(), "to": end.isoformat(), "days": (end - start).days + 1},
        "generatedAt": datetime.now(timezone.utc), "scope": "team" if owners is None else "person",
        "forName": None if owners is None else people[0]["name"] if people else None,
        "sections": list(sheet.SECTIONS),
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


@router.get("/report/export")
def export_report(from_: str | None = Query(None, alias="from", pattern=DAY), to: str | None = Query(None, pattern=DAY),
                  userId: str | None = None, user: User = Depends(current_user), db: Session = Depends(get_db)) -> Response:
    data = build_report(db, user, from_, to, userId)
    period = data["period"]
    name = f'daily-organizer-{period["from"]}' + ("" if period["from"] == period["to"] else f'-to-{period["to"]}') + ".xlsx"
    return Response(sheet.workbook(data), media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
                    headers={"Content-Disposition": f'attachment; filename="{name}"', "Cache-Control": "private, no-store"})


@router.get("/register/export")
def export_register(from_: str | None = Query(None, alias="from", pattern=DAY), to: str | None = Query(None, pattern=DAY),
                    userId: str | None = None, user: User = Depends(current_user), db: Session = Depends(get_db)) -> Response:
    data = build_report(db, user, from_, to, userId)
    period = data["period"]
    name = f'daily-task-register-{period["from"]}' + ("" if period["from"] == period["to"] else f'-to-{period["to"]}') + ".xlsx"
    return Response(todo_register.register_workbook(data["rows"]), media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
                    headers={"Content-Disposition": f'attachment; filename="{name}"', "Cache-Control": "private, no-store"})


@router.post("/import")
def import_register(file: UploadFile = File(...), date_: str = Form(..., alias="date", pattern=DAY), userId: str | None = Form(None),
                    dryRun: bool = Form(True), user: User = Depends(current_user), db: Session = Depends(get_db)) -> dict:
    day = _day(date_, "date")
    if abs((day - sheet.agency_today()).days) > 400:
        raise HTTPException(422, "Choose a date within a year of today.")
    person = _target(db, user, userId)
    data = file.file.read(sheet.MAX_IMPORT_BYTES + 1)
    try:
        parsed = todo_register.parse_register(data)
    except lead_parsing.LeadFileError as error:
        raise HTTPException(error.status, error.message) from None
    existing = db.scalars(select(TodoSheetRow).where(TodoSheetRow.owner_id == person.id, TodoSheetRow.work_date == day)).all()
    taken = {(r.section, todo_register.norm(r.client), todo_register.norm(r.purpose), todo_register.norm(r.contact)) for r in existing}
    result = todo_register.preview(parsed, taken)
    fresh = result.pop("fresh")
    result.update(userId=person.id, userName=person.name, date=day.isoformat(), imported=0)
    if dryRun or not fresh:
        return result
    now = datetime.now(timezone.utc)
    positions: dict[str, int] = {}
    for key in {r["section"] for r in fresh}:
        last = db.scalar(select(func.max(TodoSheetRow.position)).where(
            TodoSheetRow.owner_id == person.id, TodoSheetRow.work_date == day, TodoSheetRow.section == key))
        positions[key] = 0 if last is None else last + 1
    for item in fresh:
        row = TodoSheetRow(owner_id=person.id, work_date=day, section=item["section"], activity=item["activity"] or None, client=item["client"],
                           purpose=item["purpose"], contact=item["contact"], remarks=item["remarks"], position=positions[item["section"]],
                           created_by_id=user.id, updated_by_id=user.id)
        positions[item["section"]] += 1
        _complete(row, item["status"], user, now)
        db.add(row)
    db.add(AuditEntry(actor_id=user.id, action="Imported organizer lines", entity_type="todo_sheet", entity_id=None, target=person.name,
                      meta={"owner": person.id, "date": day.isoformat(), "count": len(fresh), "file": (file.filename or "")[:120]}))
    db.commit()
    result["imported"] = len(fresh)
    return result
