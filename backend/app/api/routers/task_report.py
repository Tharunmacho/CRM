"""Reports > Task report: beside the candidate sheet (GET /api/reports/client-status), the people's own work day by day, and one Excel file.

GET  /api/reports/task-report/work?from=&to=[&ownerId=]
     The Monthly statement's Daily work (services/daily_work_month.py, same response shape) for the Task report's period: From..To as
     chosen, a missing end filled in, no dates = this month up to today (agency days, at most a year). Who is listed:
     * a recruiter: only themself (ownerId, if given, must be their own id);
     * Admin / MD: the recruiters of the attendance roster (not the Admin or MD accounts), or the one person `ownerId` names.
     So a month of 20 days on Tasks and 10 days on the Custom report (work the MD gave outside Tasks) reads as one list.

POST /api/reports/task-report/export.xlsx {fileName, columns, rows, from?, to?, ownerId?}
     ONE workbook: "Candidates" = the sheet exactly as the screen shows it (the screen sends its rows, like POST /api/exports/table:
     nothing in it the person did not already have on screen), followed on the same sheet, after one empty row, by "Custom report, <from>
     to <to>": every Custom report entry of the period (S.No, Date, Employee, Work, Status), oldest first, or "No Custom report entries in
     this period." Whose: a recruiter's own; for the Admin / MD everyone's (any page owner, on the attendance roster or not), or the chosen
     recruiter's. (No separate Work report sheet: the candidates are already the sheet, the Custom report entries under it; the Monthly
     statement's Work report has its own file.)

Included before `reports.router`: `/api/reports/{report}/export.xlsx` would otherwise read "task-report" as a report name.
"""
from __future__ import annotations

from datetime import date
from urllib.parse import quote

from fastapi import APIRouter, Depends, HTTPException, Query, Response
from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.core.config import get_settings
from app.core.deps import current_user
from app.core.roles import is_admin_level
from app.db import models as m
from app.db.models import User
from app.db.session import get_db
from app.services import client_status, daily_work_month, lead_xlsx
from app.api.routers import table_exports

router = APIRouter(prefix="/api/reports/task-report", tags=["reports"])

XLSX = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
RECRUITER = "Recruiter"


def period(user: User, from_date: date | None, to_date: date | None, owner_id: str | None) -> tuple[date, date]:
    """The period (From..To, a missing end filled in); a recruiter may only name themself."""
    owner_id = (owner_id or "").strip() or None
    if owner_id and not is_admin_level(user) and owner_id != user.id:
        raise HTTPException(403, "Only an admin or MD can choose another recruiter.")
    return client_status.report_period(from_date.isoformat() if from_date else None, to_date.isoformat() if to_date else None,
                                       get_settings().agency_timezone)


def work_report(db: Session, user: User, from_date: date | None, to_date: date | None, owner_id: str | None) -> dict:
    owner_id = (owner_id or "").strip() or None
    first, last = period(user, from_date, to_date, owner_id)
    if not is_admin_level(user):
        keep = lambda person: person["userId"] == user.id          # noqa: E731  (the roster of a recruiter is already only themself)
    elif owner_id:
        keep = lambda person: person["userId"] == owner_id         # noqa: E731
    else:
        keep = lambda person: daily_work_month.ms.ROLE_WORDS.get(str(person["role"])) == RECRUITER   # noqa: E731
    return daily_work_month.build(db, user, first.year, first.month, from_date=first, to_date=last, keep=keep)


@router.get("/work")
def task_report_work(response: Response, from_date: date | None = Query(None, alias="from"), to_date: date | None = Query(None, alias="to"),
                     ownerId: str | None = None, user: User = Depends(current_user), db: Session = Depends(get_db)):
    response.headers["Cache-Control"] = "private, no-store"
    return work_report(db, user, from_date, to_date, ownerId)


class TaskReportExportIn(BaseModel):
    model_config = ConfigDict(extra="forbid", populate_by_name=True)

    fileName: str = Field(min_length=1, max_length=150)
    columns: list[str] = Field(min_length=1, max_length=table_exports.MAX_COLUMNS)
    rows: list[list[table_exports.Cell]] = Field(default_factory=list, max_length=table_exports.MAX_ROWS)
    from_: date | None = Field(default=None, alias="from")
    to: date | None = None
    ownerId: str | None = Field(default=None, max_length=64)


CUSTOM_REPORT_HEADERS = ("S.No", "Date", "Employee", "Work", "Status")
STATUS_WORDS = {"pending": "Pending", "completed": "Completed"}


def custom_report_rows(db: Session, user: User, first: date, last: date, owner_id: str | None) -> list[list]:
    """Every Custom report entry of the agency days first..last (the work other than sourcing), oldest first: S.No, Date, Employee, Work,
    Status. A recruiter: their own; the Admin / MD: the chosen recruiter's, or every page owner's."""
    owner_id = (owner_id or "").strip() or None
    if not is_admin_level(user):
        ids = [user.id]
    elif owner_id:
        ids = [owner_id]
    else:
        ids = list(db.scalars(select(m.CustomReport.owner_id).distinct()))
    if not ids:
        return []
    zone = daily_work_month.hr.policy().timezone_name
    tz = daily_work_month.ZoneInfo(zone)
    period = daily_work_month.ms._period(first, last, zone)
    rows = daily_work_month._read_custom(db, period, ids)
    columns = dict(daily_work_month._read_pages(db, ids))
    names = dict(db.execute(select(User.id, User.name).where(User.id.in_(ids))).all())
    entries = sorted(((at, daily_work_month._text(names.get(owner) or "Unknown"), daily_work_month.custom_text(cells, columns.get(report_id)),
                       STATUS_WORDS.get(status, status)) for owner, report_id, at, cells, status in rows),
                     key=lambda item: (item[0], item[1].lower()))
    return [[number, at.astimezone(tz).date(), name, daily_work_month._text(text), status]
            for number, (at, name, text, status) in enumerate(entries, 1)]


def candidates_with_custom_report(candidates: list[list], report: dict, entries: list[list]) -> tuple[list[list], dict]:
    """The candidate sheet as on screen, then one empty row, a bold heading "Custom report, <from> to <to>" and the
    Custom report entries of the period (or one line saying there were none)."""
    first, last = date.fromisoformat(report["from"]), date.fromisoformat(report["to"])
    heading = f"Custom report, {first.strftime('%d.%m.%Y')} to {last.strftime('%d.%m.%Y')}"
    rows = [*candidates, [], [heading]]
    styles = {(len(rows) - 1, 0): lead_xlsx.SECTION}
    if not entries:
        rows.append(["No Custom report entries in this period."])
        return rows, styles
    rows.append(list(CUSTOM_REPORT_HEADERS))
    styles.update({(len(rows) - 1, column): lead_xlsx.HEADER for column in range(len(CUSTOM_REPORT_HEADERS))})
    for entry in entries:
        rows.append(entry)
        styles[(len(rows) - 1, 3)] = lead_xlsx.WRAP
    return rows, styles


@router.post("/export.xlsx")
def task_report_export(body: TaskReportExportIn, user: User = Depends(current_user), db: Session = Depends(get_db)) -> Response:
    candidates = table_exports.table(table_exports.TableExportIn(fileName=body.fileName, columns=body.columns, rows=body.rows))
    first, last = period(user, body.from_, body.to, body.ownerId)
    entries = custom_report_rows(db, user, first, last, body.ownerId)
    rows, styles = candidates_with_custom_report(candidates, {"from": first.isoformat(), "to": last.isoformat()}, entries)
    workbook = lead_xlsx.build_workbook([
        # No auto-filter: the sheet holds a second table under the candidates, which a filter over the whole sheet would mix in.
        {"name": "Candidates", "rows": rows, "widths": lead_xlsx.fit_widths(rows), "header": True, "freeze": True, "filter": False,
         "cell_styles": styles},
    ])
    name = table_exports.file_name(body.fileName)
    ascii_name = name.encode("ascii", "ignore").decode() or "Task report.xlsx"
    return Response(workbook, media_type=XLSX, headers={
        "Content-Disposition": f"attachment; filename=\"{ascii_name}\"; filename*=UTF-8''{quote(name)}", "Cache-Control": "no-store"})
