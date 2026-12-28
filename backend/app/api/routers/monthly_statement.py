"""Reports > Monthly statement: the month-end sheet per employee the MD bases salaries on. Admin and MD only."""
from datetime import date

from fastapi import APIRouter, Depends, Response
from sqlalchemy.orm import Session

from app.core.deps import require_admin_level
from app.db.models import User
from app.db.session import get_db
from app.services import daily_work_month, monthly_statement, monthly_statement_export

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
