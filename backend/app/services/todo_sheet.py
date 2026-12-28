"""The Daily Management Organizer: seven boxes (sections), each with the columns the Admin/MD defined for it, plus Status, per person and day.

COLUMNS: An Admin/MD can customize the shared columns. Each MD has a private Priority box with its own editable default columns. A line keeps its
values in `cells`, keyed by column id. Deleting a column only hides it: the values stay on the lines. The fixed fields older lines were written with
(activity, client, purpose, contact, remarks) stay in the table and are served as `legacy` so nothing is lost; the screen lists them read-only.

THE RULES (one place, so the sheet, the team overview, the report and the Excel file always agree):
- A line belongs to the agency-time day it was first written (`work_date`). Days are `YYYY-MM-DD` in AGENCY_TIMEZONE.
- A period [from, to] (a single day is from = to = that day, so the sheet someone opens for a day is exactly the report for that day) shows:
  1. every line created inside it (any status);
  2. every line completed inside it (completed_at falls on one of its days), even when it was created earlier: it was carried and finished then.
     EXCEPT the follow-up boxes (FOLLOW_UP_SECTIONS: Recruitment and Admin follow-up): a completed follow-up belongs to its own day only, so
     finishing a carried follow-up takes it off the later sheets at once instead of showing it there as Completed;
  3. only when the period ends today or later: every line created before it that is still Pending (carried over).
  A line completed on an earlier day never shows on a later one; a Pending line shows every day from its own until somebody completes it.
  This one rule (`visible_filter`) serves the day's sheet AND the report/Excel files, so a report for one day lists and counts exactly the
  lines that day's sheet shows, and a report for a range is every line any of its sheets shows, each once.
  A past day shows what was created or completed on it (the carry-over of that day is not reconstructed). Reopening a completed line makes it
  Pending again, carried from its original work_date.
- carried: the line was written before `from`.  overdue: still Pending although it was written before `to` (it has outlived a day).
- completion rate: completed / total, whole percent (0 when there are no lines).
- Admins and MDs can open another employee's regular sheet. Only the owner can access their Priority rows and columns.
"""
from __future__ import annotations

import re
from collections import defaultdict
from datetime import date, datetime, time, timedelta
from decimal import Decimal, InvalidOperation
from typing import Iterable

from sqlalchemy import and_, case, or_, select, text
from sqlalchemy.orm import Session

from app.core.roles import is_admin_level
from app.db.models import TodoSheetColumn, TodoSheetRow, User, not_deleted_user
from app.services import lead_parsing, lead_xlsx

SECTIONS: tuple[dict, ...] = (
    {"key": "recruitment", "label": "Recruitment Follow-up"},
    {"key": "admin", "label": "Admin Follow-up"},
    {"key": "passport", "label": "Passport"},              # the agency's passport register; its columns are preset (migration 0083)
    {"key": "meetings", "label": "Meetings & Appointments"},
    {"key": "interviews", "label": "Interviews"},
    {"key": "receivables", "label": "Receivables"},
    {"key": "payables", "label": "Payables"},
)
PRIORITY = {"key": "priority", "label": "Priority"}
PRIORITY_STARTERS = (("Doc", "text"), ("Client", "text"), ("Sector", "text"), ("No’s", "number"), ("Stage", "text"))
SECTION_KEYS = tuple(s["key"] for s in SECTIONS)
STATUSES = ("pending", "completed")
MAX_DAYS = 366
LABELS: dict[str, str] = {s["key"]: s["label"] for s in (*SECTIONS, PRIORITY)}
KINDS = ("text", "longtext", "dropdown", "date", "number")
KIND_LIMITS = {"text": 300, "longtext": 4000, "number": 40}
MAX_COLUMN_NAME = 80
MAX_OPTIONS = 60
MAX_OPTION_LENGTH = 80
MAX_IMPORT_BYTES = 5 * 1024 * 1024
MAX_IMPORT_ROWS = 2000
LEGACY_FIELDS = ("activity", "client", "purpose", "contact", "remarks")
FOLLOW_UP_SECTIONS = ("recruitment", "admin")   # a completed line shows on its own day only (see rule 2)


def clean_name(value: str | None) -> str:
    name = " ".join((value or "").split())
    if not name:
        raise ValueError("Give the column a name.")
    if len(name) > MAX_COLUMN_NAME:
        raise ValueError(f"A column name is at most {MAX_COLUMN_NAME} characters.")
    return name


def clean_options(kind: str, options: Iterable[str] | None) -> list[str] | None:
    """The choices of a dropdown column (trimmed, no blanks, no repeats); other kinds have none."""
    if kind != "dropdown":
        return None
    seen: dict[str, str] = {}
    for option in options or []:
        text = " ".join(str(option).split())
        if text and text.casefold() not in seen:
            seen[text.casefold()] = text
    if not seen:
        raise ValueError("Add at least one option to the dropdown.")
    if len(seen) > MAX_OPTIONS or any(len(o) > MAX_OPTION_LENGTH for o in seen.values()):
        raise ValueError(f"A dropdown has at most {MAX_OPTIONS} options of {MAX_OPTION_LENGTH} characters.")
    return list(seen.values())


def serialise_column(column: TodoSheetColumn) -> dict:
    return {"id": column.id, "section": column.section, "name": column.name, "kind": column.kind,
            "options": list(column.options or []), "position": column.position}


def column_access(priority_owner: str | None):
    shared = TodoSheetColumn.owner_id.is_(None)
    return or_(shared, TodoSheetColumn.owner_id == priority_owner) if priority_owner else shared


def ensure_priority_columns(db: Session, owner_id: str) -> None:
    """Create editable defaults once per MD. Hidden columns still count as initialized."""
    existing = select(TodoSheetColumn.id).where(TodoSheetColumn.owner_id == owner_id).limit(1)
    if db.scalar(existing) is not None:
        return
    db.execute(select(User.id).where(User.id == owner_id).with_for_update()).scalar_one()
    if db.scalar(existing) is None:
        db.add_all(TodoSheetColumn(section="priority", owner_id=owner_id, name=name, kind=kind, position=position)
                   for position, (name, kind) in enumerate(PRIORITY_STARTERS))
    db.commit()


def ensure_passport_serial(db: Session) -> None:
    """Initialize the editable serial and the cross-date order once for existing Passport boxes."""
    inserted = db.execute(text("""
        INSERT INTO todo_sheet_columns (id, section, name, kind, position, deleted)
        SELECT '58edcc83-08fb-4290-96a9-6340604a519a', 'passport', 'S.NO.', 'number', -1, false
        WHERE EXISTS (SELECT 1 FROM todo_sheet_columns WHERE section = 'passport')
          AND NOT EXISTS (
              SELECT 1 FROM todo_sheet_columns WHERE section = 'passport'
                AND regexp_replace(lower(name), '[^a-z0-9]', '', 'g') = 'sno'
          )
        ON CONFLICT DO NOTHING
        RETURNING id
    """)).scalar()
    if inserted:
        db.execute(text("""
            WITH ranked AS (
                SELECT id, row_number() OVER (
                    PARTITION BY owner_id ORDER BY work_date, position, created_at, id
                ) - 1 AS position
                FROM todo_sheet_rows WHERE section = 'passport'
            )
            UPDATE todo_sheet_rows AS row SET position = ranked.position
            FROM ranked WHERE row.id = ranked.id AND row.position IS DISTINCT FROM ranked.position
        """))
        db.commit()


def live_columns(db: Session, section_keys: tuple[str, ...] = SECTION_KEYS, priority_owner: str | None = None) -> dict[str, list[dict]]:
    """Every section's columns that have not been deleted, in their order (every section is present, possibly empty)."""
    out: dict[str, list[dict]] = {key: [] for key in section_keys}
    for column in db.scalars(select(TodoSheetColumn).where(column_access(priority_owner), TodoSheetColumn.section.in_(section_keys), TodoSheetColumn.deleted.is_(False)).order_by(TodoSheetColumn.position, TodoSheetColumn.created_at, TodoSheetColumn.id)):
        out[column.section].append(serialise_column(column))
    return out


def deleted_columns(db: Session, section_keys: tuple[str, ...] = SECTION_KEYS, priority_owner: str | None = None) -> list[dict]:
    """Columns that were deleted (hidden), newest first: a column re-added under the same name may be offered its old values back."""
    return [{"id": c.id, "section": c.section, "name": c.name, "kind": c.kind}
            for c in db.scalars(select(TodoSheetColumn).where(column_access(priority_owner), TodoSheetColumn.section.in_(section_keys), TodoSheetColumn.deleted.is_(True)).order_by(TodoSheetColumn.updated_at.desc(), TodoSheetColumn.id))]


def catalog(db: Session, section_keys: tuple[str, ...] = SECTION_KEYS, priority_owner: str | None = None) -> list[str]:
    """Every column name ever used in any box (deleted ones too), for the 'add column' suggestions."""
    names = db.scalars(select(TodoSheetColumn.name).where(column_access(priority_owner), TodoSheetColumn.section.in_(section_keys)).order_by(TodoSheetColumn.name)).all()
    seen: dict[str, str] = {}
    for name in names:
        seen.setdefault(name.casefold(), name)
    return sorted(seen.values(), key=str.casefold)


def clean_cell(column: dict, value) -> str:
    """One cell value as stored (a string): trimmed, and valid for the column's type. Empty clears the cell."""
    if value is None:
        return ""
    text = (str(value) if not isinstance(value, str) else value).strip()
    if not text:
        return ""
    kind, name = column["kind"], column["name"]
    if kind in KIND_LIMITS and len(text) > KIND_LIMITS[kind] and kind != "number":
        raise ValueError(f"{name} is longer than {KIND_LIMITS[kind]} characters.")
    if kind == "dropdown":
        match = next((o for o in column["options"] if o.casefold() == text.casefold()), None)
        if match is None:
            raise ValueError(f"{name}: choose one of the options.")
        return match
    if kind == "date":
        try:
            return date.fromisoformat(text).isoformat()
        except ValueError:
            raise ValueError(f"{name} must be a date like 2026-12-01.") from None
    if kind == "number":
        try:
            number = Decimal(text.replace(",", ""))
        except InvalidOperation:
            raise ValueError(f"{name} must be a number.") from None
        if not number.is_finite() or len(text) > KIND_LIMITS["number"]:
            raise ValueError(f"{name} must be a number.")
        return format(number.normalize(), "f")
    return text


def merge_cells(columns: list[dict], current: dict | None, given: dict) -> dict:
    """The row's cells after applying `given` (column id -> value). Only this section's live columns may be named; an empty value clears the cell;
    values of deleted columns already on the row are kept untouched."""
    by_id = {c["id"]: c for c in columns}
    merged = dict(current or {})
    for column_id, value in given.items():
        column = by_id.get(column_id)
        if column is None:
            raise ValueError("That column does not belong to this box.")
        text = clean_cell(column, value)
        if text:
            merged[column_id] = text
        else:
            merged.pop(column_id, None)
    return merged


def legacy_of(row: TodoSheetRow) -> dict | None:
    values = {name: (getattr(row, name) or "") for name in LEGACY_FIELDS}
    return values if any(values.values()) else None


def agency_today() -> date:
    return datetime.now(lead_xlsx.agency_zone()).date()


def day_bounds(start: date, end: date) -> tuple[datetime, datetime]:
    """The instants [start 00:00, end + 1 day 00:00) in the agency's time zone."""
    zone = lead_xlsx.agency_zone()
    return datetime.combine(start, time.min, zone), datetime.combine(end + timedelta(days=1), time.min, zone)


def visible_filter(owner_ids: Iterable[str] | None, start: date, end: date):
    """The SQL condition for the lines a period shows (see the module rules); `owner_ids` None means everybody.
    The sheet, the report and every export use this same condition, so they can never disagree."""
    first, after = day_bounds(start, end)
    created = and_(TodoSheetRow.work_date >= start, TodoSheetRow.work_date <= end)
    finished = and_(TodoSheetRow.status == "completed", TodoSheetRow.completed_at >= first, TodoSheetRow.completed_at < after,
                    TodoSheetRow.section.not_in(FOLLOW_UP_SECTIONS))
    carried = and_(TodoSheetRow.work_date < start, TodoSheetRow.status == "pending") if end >= agency_today() else None
    shown = or_(created, finished) if carried is None else or_(created, finished, carried)
    return shown if owner_ids is None else and_(TodoSheetRow.owner_id.in_(list(owner_ids)), shown)


def names_of(db: Session, ids: Iterable[str | None]) -> dict[str, str]:
    wanted = {i for i in ids if i}
    if not wanted:
        return {}
    return {uid: name for uid, name in db.execute(select(User.id, User.name).where(User.id.in_(wanted)))}


def serialise(rows: list[TodoSheetRow], names: dict[str, str], start: date, end: date, columns: dict[str, list[dict]]) -> list[dict]:
    """Lines as the API serves them: `cells` holds only the values of columns that still exist; `legacy` the fixed fields older lines were written with."""
    def shown(r: TodoSheetRow) -> dict:
        live = {c["id"] for c in columns.get(r.section, [])}
        return {k: v for k, v in (r.cells or {}).items() if k in live}
    return [{
        "id": r.id, "ownerId": r.owner_id, "ownerName": names.get(r.owner_id, ""),
        "workDate": r.work_date.isoformat(), "section": r.section, "cells": shown(r), "legacy": legacy_of(r),
        "status": r.status, "position": r.position,
        "carried": r.work_date < start,
        "overdue": r.status == "pending" and r.work_date < end,
        "createdAt": r.created_at, "createdByName": names.get(r.created_by_id or "", ""),
        "updatedAt": r.updated_at, "updatedByName": names.get(r.updated_by_id or "", ""),
        "completedAt": r.completed_at, "completedByName": names.get(r.completed_by_id or "", ""),
    } for r in rows]


def load_rows(db: Session, owner_ids: Iterable[str] | None, start: date, end: date, columns: dict[str, list[dict]] | None = None) -> list[dict]:
    if columns is None:
        columns = live_columns(db)
    rows = list(db.scalars(select(TodoSheetRow).where(visible_filter(owner_ids, start, end), TodoSheetRow.section.in_(columns))
                           .order_by(case((TodoSheetRow.section == "passport", None), else_=TodoSheetRow.work_date),
                                     TodoSheetRow.position, TodoSheetRow.created_at, TodoSheetRow.id)))
    names = names_of(db, (i for r in rows for i in (r.owner_id, r.created_by_id, r.updated_by_id, r.completed_by_id)))
    return serialise(rows, names, start, end, columns)


def tally(rows: list[dict]) -> dict:
    total = len(rows)
    completed = sum(r["status"] == "completed" for r in rows)
    return {"total": total, "completed": completed, "pending": total - completed,
            "carried": sum(r["carried"] for r in rows), "overdue": sum(r["overdue"] for r in rows),
            "rate": round(100 * completed / total) if total else 0}


def summarise(rows: list[dict], people: list[dict]) -> dict:
    """Totals, one line per section and one per person (everybody listed, even with no lines)."""
    by_person: dict[str, list[dict]] = defaultdict(list)
    by_section: dict[str, list[dict]] = defaultdict(list)
    for r in rows:
        by_person[r["ownerId"]].append(r)
        by_section[r["section"]].append(r)
    employees = []
    for p in people:
        mine = by_person.get(p["id"], [])
        employees.append({**p, **tally(mine), "lastUpdate": max((r["updatedAt"] for r in mine), default=None),
                          "sections": {s["key"]: tally([r for r in mine if r["section"] == s["key"]]) for s in SECTIONS}})
    return {
        "totals": tally(rows),
        "bySection": [{"key": s["key"], "label": s["label"], **tally(by_section.get(s["key"], []))} for s in SECTIONS],
        "byEmployee": employees,
    }


def _role(value) -> str:
    return value.value if hasattr(value, "value") else str(value)


def people_for(db: Session, user: User, owner: str | None, with_lines: set[str] | None = None) -> list[dict]:
    """Who a report covers: an Admin/MD sees every active person (plus anyone with lines), or the one named; anybody else only themselves."""
    if not is_admin_level(user):
        return [{"id": user.id, "name": user.name, "role": _role(user.role)}]
    query = select(User.id, User.name, User.role).where(not_deleted_user())
    if owner not in (None, "all"):
        query = query.where(User.id == owner)
    elif with_lines:
        query = query.where(or_(User.active.is_(True), User.id.in_(with_lines)))
    else:
        query = query.where(User.active.is_(True))
    return [{"id": i, "name": n, "role": _role(ro)} for i, n, ro in db.execute(query.order_by(User.name, User.id))]


# ----------------------------------------------------------------------------------------------------------- the Excel file

def legacy_text(legacy: dict | None) -> str:
    """A line written before the columns existed, as one readable text (its fixed fields joined)."""
    return " | ".join(v for v in (legacy or {}).values() if v)


def cell_value(column: dict, text: str):
    """A cell for the workbook: numbers and dates as real Excel values, everything else as text."""
    if not text:
        return ""
    if column["kind"] == "number":
        try:
            number = Decimal(text)
            return int(number) if number == number.to_integral() else float(number)
        except InvalidOperation:
            return text
    if column["kind"] == "date":
        try:
            return date.fromisoformat(text)
        except ValueError:
            return text
    return text


def workbook(report: dict) -> bytes:
    """The management report: totals by person and by box, then one sheet per box with THAT box's own columns, who and when."""
    period = report["period"]
    label = period["from"] if period["from"] == period["to"] else f'{period["from"]} to {period["to"]}'
    summary = report["summary"]
    cols = ["Total", "Completed", "Pending", "Carried over", "Overdue", "Completion %"]
    keys = ["total", "completed", "pending", "carried", "overdue", "rate"]
    people = [[e["name"], *(e[k] for k in keys)] for e in summary["byEmployee"]]
    people.append(["Team total", *(summary["totals"][k] for k in keys)])
    sections = [[s["label"], *(s[k] for k in keys)] for s in summary["bySection"]]
    sheets = [
        {"name": "By employee", "rows": [[f"Employee ({label})", *cols], *people]},
        {"name": "By section", "rows": [["Section", *cols], *sections]},
    ]
    for number, section in enumerate(SECTIONS, 1):
        mine = report["columns"].get(section["key"], [])
        head = ["Employee", "Date", *(c["name"] for c in mine), "Status", "Earlier entry", "Carried from", "Overdue", "Last changed by", "Last changed at", "Completed by", "Completed at"]
        body = [[r["ownerName"], date.fromisoformat(r["workDate"]), *(cell_value(c, r["cells"].get(c["id"], "")) for c in mine),
                 "Completed" if r["status"] == "completed" else "Pending", legacy_text(r["legacy"]),
                 date.fromisoformat(r["workDate"]) if r["carried"] else "", "Yes" if r["overdue"] else "",
                 r["updatedByName"] or r["createdByName"], r["updatedAt"], r["completedByName"], r["completedAt"] or ""]
                for r in report["rows"] if r["section"] == section["key"]]
        sheets.append({"name": f'{number} {section["label"]}', "rows": [head, *body]})
    for sheet in sheets:
        sheet.update(widths=lead_xlsx.fit_widths(sheet["rows"]), header=True, freeze=True, filter=True)
    return lead_xlsx.build_workbook(sheets)
