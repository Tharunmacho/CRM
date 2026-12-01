"""Reports > Monthly statement: the month-end sheet per employee the MD bases salaries on. Admin and MD only."""
from fastapi import APIRouter, Depends, Response
from sqlalchemy.orm import Session

from app.core.deps import require_admin_level
from app.db.models import User
from app.db.session import get_db
from app.services import monthly_statement, monthly_statement_export

# Included before `reports.router`: `/api/reports/monthly-statement/export` must not be read as `/api/reports/{report}/export`.
router = APIRouter(prefix="/api/reports/monthly-statement", tags=["reports"])

XLSX = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"


@router.get("")
def monthly_statement_report(response: Response, year: int, month: int, user: User = Depends(require_admin_level()), db: Session = Depends(get_db)):
    response.headers["Cache-Control"] = "private, no-store"
    return monthly_statement.screen_view(monthly_statement.build(db, user, year, month))


@router.get("/export")
def monthly_statement_export_file(year: int, month: int, user: User = Depends(require_admin_level()), db: Session = Depends(get_db)):
    statement = monthly_statement.build(db, user, year, month)
    return Response(monthly_statement_export.xlsx_bytes(statement), media_type=XLSX, headers={
        "Content-Disposition": f'attachment; filename="{monthly_statement_export.export_name(year, month)}"', "Cache-Control": "private, no-store"})
