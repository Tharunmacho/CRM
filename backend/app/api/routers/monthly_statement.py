"""Reports > Monthly statement: the month-end sheet per employee the MD bases salaries on. Admin and MD only.

Beside it, the Work report (GET /work-report, POST /work-report/export.xlsx): every item of work of a From..To period, Tasks (stages completed,
remarks, candidates added) and Custom report entries merged, one row each, uncapped. No dates = the 1st of this month to today (agency days,
at most a year). Who: a recruiter only themself (another userId is refused); the Admin / MD everyone on the statement's roster, or the one
`userId` names. The rows come from services/daily_work_month.build(detail=True): the same statements and days as the Daily work figures.
"""
from datetime import date
from urllib.parse import quote

from fastapi import APIRouter, Depends, HTTPException, Query, Response
from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy.orm import Session

from app.core.config import get_settings
from app.core.deps import current_user, require_admin_level
from app.core.roles import is_admin_level
from app.db.models import User
from app.db.session import get_db
from app.services import client_status, daily_work_month, lead_xlsx, monthly_statement, monthly_statement_export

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
    report["people"] = [{key: person[key] for key in ("userId", "name", "role", "totals", "counts")} for person in report["people"]]
    report.pop("days", None)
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
    kind: str = Field(default="", max_length=20)
    status: str = Field(default="", max_length=20)
    q: str = Field(default="", max_length=200)
    # The rows as the screen lists them (its column filters and sort applied): their ids in that order. Absent: every row the filters keep.
    ids: list[str] | None = Field(default=None, max_length=50_000)


@router.post("/work-report/export.xlsx")
def work_report_export(body: WorkReportExportIn, user: User = Depends(current_user), db: Session = Depends(get_db)) -> Response:
    report = work_report(db, user, body.from_, body.to, body.userId)
    rows = daily_work_month.filter_rows(report["rows"], body.kind, body.status, body.q)
    if body.ids is not None:
        by_id = {row["id"]: row for row in rows}
        rows = [by_id[row_id] for row_id in dict.fromkeys(body.ids) if row_id in by_id]
    name = daily_work_month.work_export_name(date.fromisoformat(report["from"]), date.fromisoformat(report["to"]))
    return Response(lead_xlsx.build_workbook([daily_work_month.work_sheet(rows)]), media_type=XLSX, headers={
        "Content-Disposition": f"attachment; filename=\"{name}\"; filename*=UTF-8''{quote(name)}", "Cache-Control": "private, no-store"})
