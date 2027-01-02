"""Reports > Monthly statement: the month-end sheet per employee the MD bases salaries on. Admin and MD only.

Beside it, the Work report (GET /work-report, POST /work-report/export.xlsx) of a From..To period (no dates = the 1st of this month to
today; agency days, at most a year), two lists:
* `current`: the candidates each employee worked on in the period (a stage completed, a remark, the candidate added) that are in the Task
  report's Current process now, one row per employee and candidate, with the Task report's cells (DOC, Client, Candidate, Passport, Job
  title, Agency, Status, Remarks) and `lastWork`, the day of the latest of that work. Declined, rejected, stopped and not interested
  candidates are never listed.
* `custom`: the Custom report entries of the period, oldest first, with their own columns (`fields`) and status.
* `daily`: Day by day, one row per employee and day up to today in date order, with what the day was (Tasks, Custom report, both, Off or
  No work) and its counts: the dates someone did not work are the "No work" rows.
Who: a recruiter only themself (another userId is refused; Current process is the Task report's, so their own candidates); the Admin / MD
everyone on the statement's roster, or the one `userId` names. The work is services/daily_work_month.build(detail=True): the same statements
and days as the Daily work figures (`people`, the cards).
"""
from datetime import date
from typing import Literal
from urllib.parse import quote

from fastapi import APIRouter, Depends, HTTPException, Query, Response
from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy.orm import Session

from app.core.config import get_settings
from app.core.deps import current_user, require_admin_level
from app.core.roles import is_admin_level
from app.db.models import User
from app.db.session import get_db
from app.services import client_status, daily_work_month, lead_xlsx, monthly_statement, monthly_statement_export, staff_stage_report

# Included before `reports.router`: `/api/reports/monthly-statement/export` must not be read as `/api/reports/{report}/export`.
router = APIRouter(prefix="/api/reports/monthly-statement", tags=["reports"])

XLSX = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"


@router.get("/daily-work")
def daily_work_month_report(response: Response, year: int, month: int, from_date: date | None = None, to_date: date | None = None, user: User = Depends(require_admin_level()), db: Session = Depends(get_db)):
    """Day by day, what each person worked on: Tasks, Custom report, both or nothing. Kept apart from the attendance and pay figures."""
    response.headers["Cache-Control"] = "private, no-store"
    return daily_work_month.build(db, user, year, month, from_date=from_date, to_date=to_date)


@router.get("/daily-work/export")
def daily_work_month_export(year: int, month: int, from_date: date | None = None, to_date: date | None = None, user: User = Depends(require_admin_level()), db: Session = Depends(get_db)):
    report = daily_work_month.build(db, user, year, month, from_date=from_date, to_date=to_date)
    filename = daily_work_month.export_name(year, month, from_date, to_date)
    return Response(daily_work_month.xlsx_bytes(report), media_type=XLSX, headers={
        "Content-Disposition": f'attachment; filename="{filename}"', "Cache-Control": "private, no-store"})


@router.get("")
def monthly_statement_report(response: Response, year: int, month: int, from_date: date | None = None, to_date: date | None = None, attendance_only: bool = False, user: User = Depends(require_admin_level()), db: Session = Depends(get_db)):
    response.headers["Cache-Control"] = "private, no-store"
    return monthly_statement.screen_view(monthly_statement.build(db, user, year, month, from_date=from_date, to_date=to_date, include_work=not attendance_only))


@router.get("/export")
def monthly_statement_export_file(year: int, month: int, from_date: date | None = None, to_date: date | None = None, attendance_only: bool = False, user: User = Depends(require_admin_level()), db: Session = Depends(get_db)):
    statement = monthly_statement.build(db, user, year, month, from_date=from_date, to_date=to_date, include_work=not attendance_only)
    filename = f"statement-{from_date}-to-{to_date}.xlsx" if from_date else monthly_statement_export.export_name(year, month)
    return Response(monthly_statement_export.xlsx_bytes(statement), media_type=XLSX, headers={
        "Content-Disposition": f'attachment; filename="{filename}"', "Cache-Control": "private, no-store"})


# ------------------------------------------------------------------ the Work report

def work_report(db: Session, user: User, from_date: date | None, to_date: date | None, user_id: str | None) -> dict:
    user_id = (user_id or "").strip() or None
    if user_id and not is_admin_level(user) and user_id != user.id:
        raise HTTPException(403, "Only an admin or MD can choose another employee.")
    first, last = client_status.report_period(from_date.isoformat() if from_date else None, to_date.isoformat() if to_date else None,
                                              get_settings().agency_timezone)
    if not is_admin_level(user):
        keep = lambda person: person["userId"] == user.id          # noqa: E731
    elif user_id:
        keep = lambda person: person["userId"] == user_id          # noqa: E731
    else:
        keep = None
    report = daily_work_month.build(db, user, first.year, first.month, from_date=first, to_date=last, keep=keep, detail=True)
    report["daily"] = daily_work_month.day_rows(report["people"], report["asOf"])
    report["people"] = [{key: person[key] for key in ("userId", "name", "role", "totals", "counts")} for person in report["people"]]
    report.pop("days", None)
    work = report.pop("rows")
    placed = client_status.read_rows(db, user, get_settings().agency_timezone, current=True)
    report["current"] = daily_work_month.current_rows(work, placed)
    report["custom"] = daily_work_month.custom_entries(work)
    return report


@router.get("/work-report")
def work_report_route(response: Response, from_date: date | None = Query(None, alias="from"), to_date: date | None = Query(None, alias="to"),
                      userId: str | None = None, user: User = Depends(current_user), db: Session = Depends(get_db)):
    response.headers["Cache-Control"] = "private, no-store"
    return work_report(db, user, from_date, to_date, userId)


class WorkReportExportIn(BaseModel):
    model_config = ConfigDict(extra="forbid", populate_by_name=True)

    from_: date | None = Field(default=None, alias="from")
    to: date | None = None
    userId: str | None = Field(default=None, max_length=64)
    # The screen's Show (all / current / custom), Status and Search.
    view: Literal["", "current", "custom", "days"] = ""
    status: str = Field(default="", max_length=60)
    q: str = Field(default="", max_length=200)
    # Each table as the screen lists it (its column filters and sort applied): the rows' ids in that order. Absent: every row the filters keep.
    currentIds: list[str] | None = Field(default=None, max_length=50_000)
    customIds: list[str] | None = Field(default=None, max_length=50_000)
    dayIds: list[str] | None = Field(default=None, max_length=50_000)


def _listed(rows: list[dict], ids: list[str] | None) -> list[dict]:
    if ids is None:
        return rows
    by_id = {row["id"]: row for row in rows}
    return [by_id[row_id] for row_id in dict.fromkeys(ids) if row_id in by_id]


@router.post("/work-report/export.xlsx")
def work_report_export(body: WorkReportExportIn, user: User = Depends(current_user), db: Session = Depends(get_db)) -> Response:
    """One workbook, the tables the screen shows: "Current process", "Custom report" and "Day by day" (each only when the screen lists it)."""
    report = work_report(db, user, body.from_, body.to, body.userId)
    sheets = []
    if daily_work_month.shows(body.view, body.status, "current"):
        rows = _listed(daily_work_month.filter_current(report["current"], body.status, body.q), body.currentIds)
        sheets.append(daily_work_month.current_sheet(rows))
    if daily_work_month.shows(body.view, body.status, "custom"):
        rows = _listed(daily_work_month.filter_custom(report["custom"], body.status, body.q), body.customIds)
        sheets.append(daily_work_month.custom_sheet(rows))
    if daily_work_month.shows(body.view, body.status, "days"):
        sheets.append(daily_work_month.day_sheet(_listed(daily_work_month.filter_days(report["daily"], body.status, body.q), body.dayIds)))
    if not sheets:      # a status of one table with Show set to the other: nothing is listed
        sheets.append(daily_work_month.current_sheet([]))
    name = daily_work_month.work_export_name(date.fromisoformat(report["from"]), date.fromisoformat(report["to"]))
    return Response(lead_xlsx.build_workbook(sheets), media_type=XLSX, headers={
        "Content-Disposition": f"attachment; filename=\"{name}\"; filename*=UTF-8''{quote(name)}", "Cache-Control": "private, no-store"})


# ------------------------------------------------------------------ the Staff report

def staff_report(db: Session, user: User, from_date: date | None, to_date: date | None, user_id: str | None) -> dict:
    """Per employee, the candidates taken through each stage (Prescreened ... Travelled) in the period, and the clients (staff_stage_report).
    Same period rules and people as the Work report: a recruiter only themself; the Admin / MD everyone, or the one `userId` names."""
    user_id = (user_id or "").strip() or None
    if user_id and not is_admin_level(user) and user_id != user.id:
        raise HTTPException(403, "Only an admin or MD can choose another employee.")
    first, last = client_status.report_period(from_date.isoformat() if from_date else None, to_date.isoformat() if to_date else None,
                                              get_settings().agency_timezone)
    if not is_admin_level(user):
        keep = lambda person: person["userId"] == user.id          # noqa: E731
    elif user_id:
        keep = lambda person: person["userId"] == user_id          # noqa: E731
    else:
        keep = None
    return staff_stage_report.build(db, user, first, last, keep=keep)


@router.get("/staff-report")
def staff_report_route(response: Response, from_date: date | None = Query(None, alias="from"), to_date: date | None = Query(None, alias="to"),
                       userId: str | None = None, user: User = Depends(current_user), db: Session = Depends(get_db)):
    response.headers["Cache-Control"] = "private, no-store"
    return staff_report(db, user, from_date, to_date, userId)


class StaffReportExportIn(BaseModel):
    model_config = ConfigDict(extra="forbid", populate_by_name=True)

    from_: date | None = Field(default=None, alias="from")
    to: date | None = None
    userId: str | None = Field(default=None, max_length=64)
    # The Candidates sheet as the screen lists it (a number clicked, its filters and sort): the rows' ids in that order. Absent: every row.
    rowIds: list[str] | None = Field(default=None, max_length=50_000)


@router.post("/staff-report/export.xlsx")
def staff_report_export(body: StaffReportExportIn, user: User = Depends(current_user), db: Session = Depends(get_db)) -> Response:
    """The Staff report as one workbook: "Staff report" (the table, with a Total row) and "Candidates" (the candidates behind the numbers)."""
    report = staff_report(db, user, body.from_, body.to, body.userId)
    rows = _listed(report["rows"], body.rowIds)
    name = staff_stage_report.export_name(date.fromisoformat(report["from"]), date.fromisoformat(report["to"]))
    return Response(lead_xlsx.build_workbook(staff_stage_report.sheets(report, rows)), media_type=XLSX, headers={
        "Content-Disposition": f"attachment; filename=\"{name}\"; filename*=UTF-8''{quote(name)}", "Cache-Control": "private, no-store"})
