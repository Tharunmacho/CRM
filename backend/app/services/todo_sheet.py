"""The Daily Management Organizer: six sections of Client / Vendor, Purpose / Task, To Whom to Contact, Remarks and Status per person and day.

THE RULES (one place, so the sheet, the team overview, the report and the Excel file always agree):
- A line belongs to the agency-time day it was first written (`work_date`). Days are `YYYY-MM-DD` in AGENCY_TIMEZONE.
- A period [from, to] shows every line written inside it, PLUS the lines of earlier days that are still Pending (carried over) and the
  earlier lines that were completed inside the period. A single day is the period from = to = that day, so the sheet someone opens for a
  day is exactly the report for that day. A Pending line therefore never disappears until somebody marks it Completed.
- carried: the line was written before `from`.  overdue: still Pending although it was written before `to` (it has outlived a day).
- completion rate: completed / total, whole percent (0 when there are no lines).
- Everybody works their own sheet; an Admin or MD may open and edit anybody's, and every change is stamped with who and when.
"""
from __future__ import annotations

import re
from collections import defaultdict
from datetime import date, datetime, time, timedelta
from typing import Iterable

from sqlalchemy import and_, or_, select
from sqlalchemy.orm import Session

from app.core.roles import is_admin_level
from app.db.models import TodoSheetRow, User, not_deleted_user
from app.services import lead_parsing, lead_xlsx

SECTIONS: tuple[dict, ...] = (
    {"key": "recruitment", "label": "Recruitment Follow-up", "activities": ["Client requirements", "Candidates", "Offers", "Visa", "Travel"]},
    {"key": "admin", "label": "Admin Follow-up", "activities": ["Staff", "Documents", "Office", "Compliance", "CRM"]},
    {"key": "meetings", "label": "Meetings & Appointments", "activities": ["Clients", "Associates", "Government", "Internal"]},
    {"key": "interviews", "label": "Interviews", "activities": ["Client interviews", "Candidates", "Results", "Re-interviews"]},
    {"key": "receivables", "label": "Receivables", "activities": ["Invoices", "Client payments", "Overdue", "Collection"]},
    {"key": "payables", "label": "Payables", "activities": ["Suppliers", "Associates", "Medical", "Expenses", "Due dates"]},
)
SECTION_KEYS = tuple(s["key"] for s in SECTIONS)
STATUSES = ("pending", "completed")
MAX_DAYS = 366
HEADINGS = ["Client / Vendor", "Purpose / Task", "To Whom to Contact", "Remarks", "Status"]
ACTIVITIES: dict[str, tuple[str, ...]] = {s["key"]: tuple(s["activities"]) for s in SECTIONS}
LABELS: dict[str, str] = {s["key"]: s["label"] for s in SECTIONS}
# The client's own workbook (Care_India_Daily_Organizer): sheet names, headings and column widths, written and read exactly like this.
REGISTER_SHEET = "Daily Task Register"
MODULES_SHEET = "6 Modules & Activities"
REGISTER_HEADINGS = ["Module", "Client / Vendor", "Purpose / Task", "To Whom to Contact", "Remarks", "Status (Pending / Completed)"]
REGISTER_WIDTHS = [25, 30, 43, 27, 48, 26]
MODULE_HEADINGS = ["S.No", "Module", "Specific Activities"]
MODULE_WIDTHS = [10, 32, 85]
MAX_IMPORT_BYTES = 5 * 1024 * 1024
MAX_IMPORT_ROWS = 2000


def check_activity(section: str, activity: str | None) -> str:
    """The activity as stored: empty, or one of this module's own specific activities (anything else is refused)."""
    value = " ".join((activity or "").split())
    if value and value not in ACTIVITIES[section]:
        raise ValueError(f"{value} is not one of the {LABELS[section]} activities.")
    return value


def agency_today() -> date:
    return datetime.now(lead_xlsx.agency_zone()).date()


def day_bounds(start: date, end: date) -> tuple[datetime, datetime]:
    """The instants [start 00:00, end + 1 day 00:00) in the agency's time zone."""
    zone = lead_xlsx.agency_zone()
    return datetime.combine(start, time.min, zone), datetime.combine(end + timedelta(days=1), time.min, zone)


def visible_filter(owner_ids: Iterable[str] | None, start: date, end: date):
    """The SQL condition for the lines a period shows (see the module rules); `owner_ids` None means everybody."""
    first, after = day_bounds(start, end)
    shown = or_(
        and_(TodoSheetRow.work_date >= start, TodoSheetRow.work_date <= end),
        and_(TodoSheetRow.work_date < start,
             or_(TodoSheetRow.status == "pending",
                 and_(TodoSheetRow.completed_at >= first, TodoSheetRow.completed_at < after))),
    )
    return shown if owner_ids is None else and_(TodoSheetRow.owner_id.in_(list(owner_ids)), shown)


def names_of(db: Session, ids: Iterable[str | None]) -> dict[str, str]:
    wanted = {i for i in ids if i}
    if not wanted:
        return {}
    return {uid: name for uid, name in db.execute(select(User.id, User.name).where(User.id.in_(wanted)))}


def serialise(rows: list[TodoSheetRow], names: dict[str, str], start: date, end: date) -> list[dict]:
    return [{
        "id": r.id, "ownerId": r.owner_id, "ownerName": names.get(r.owner_id, ""),
        "workDate": r.work_date.isoformat(), "section": r.section, "activity": r.activity or "",
        "client": r.client, "purpose": r.purpose, "contact": r.contact, "remarks": r.remarks,
        "status": r.status, "position": r.position,
        "carried": r.work_date < start,
        "overdue": r.status == "pending" and r.work_date < end,
        "createdAt": r.created_at, "createdByName": names.get(r.created_by_id or "", ""),
        "updatedAt": r.updated_at, "updatedByName": names.get(r.updated_by_id or "", ""),
        "completedAt": r.completed_at, "completedByName": names.get(r.completed_by_id or "", ""),
    } for r in rows]


def load_rows(db: Session, owner_ids: Iterable[str] | None, start: date, end: date) -> list[dict]:
    rows = list(db.scalars(select(TodoSheetRow).where(visible_filter(owner_ids, start, end))
                           .order_by(TodoSheetRow.work_date, TodoSheetRow.position, TodoSheetRow.created_at, TodoSheetRow.id)))
    names = names_of(db, (i for r in rows for i in (r.owner_id, r.created_by_id, r.updated_by_id, r.completed_by_id)))
    return serialise(rows, names, start, end)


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

def workbook(report: dict) -> bytes:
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
    head = ["Employee", "Date", "Activity", *HEADINGS, "Carried from", "Overdue", "Last changed by", "Last changed at", "Completed by", "Completed at"]
    for number, section in enumerate(SECTIONS, 1):
        body = [[r["ownerName"], date.fromisoformat(r["workDate"]), r["activity"], r["client"], r["purpose"], r["contact"], r["remarks"],
                 "Completed" if r["status"] == "completed" else "Pending",
                 date.fromisoformat(r["workDate"]) if r["carried"] else "", "Yes" if r["overdue"] else "",
                 r["updatedByName"] or r["createdByName"], r["updatedAt"], r["completedByName"], r["completedAt"] or ""]
                for r in report["rows"] if r["section"] == section["key"]]
        sheets.append({"name": f'{number} {section["label"]}', "rows": [head, *body]})
    for sheet in sheets:
        sheet.update(widths=lead_xlsx.fit_widths(sheet["rows"]), header=True, freeze=True, filter=True)
    return lead_xlsx.build_workbook(sheets)
