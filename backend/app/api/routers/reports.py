"""Report/export authorization is independent of the shared candidate Data Bank."""
from datetime import date, datetime, timedelta
from typing import Literal
from zoneinfo import ZoneInfo

from fastapi import APIRouter, Depends, HTTPException, Request, Response
from sqlalchemy.orm import Session

from app.core.config import get_settings
from app.core.deps import current_user, require_role, require_admin_level
from app.core.roles import is_admin_level
from app.db.models import Role, User
from app.db.session import get_db
from app.services.encoded_response import Encoded
from app.services.response_cache import cached, scope_of
from app.services.reporting import Filters, dashboard_data, read_dashboard_data, read_reporting_data, report_data
from app.services.report_exports import REPORTS, ReportOrderChanged, ReportWorkbookLimit, pdf, xlsx
from app.services import client_status, client_tracker, client_tracker_clients, lead_metrics, staff_weekly, staff_weekly_export
from app.services.parallel_reads import parallel_reads

# Report and dashboard numbers are derived from nearly every business table; the change feed adds the "reports" topic to
# any commit that touches one, so a single topic covers them all. The time limit covers what depends on the clock
# (today, overdue) and what the feed cannot see.
REPORT_TOPICS = ("reports",)
# The dashboard and the weekly staff report also carry lead sheet numbers (crm_leads / crm_lead_activities feed the
# `leads` topic), so a lead call or assignment drops their cached copies at once.
LEAD_REPORT_TOPICS = ("reports", "leads")
REPORT_SECONDS = 30
DASHBOARD_SECONDS = 20

router = APIRouter(prefix="/api/reports", tags=["reports"])
dashboard_router = APIRouter(prefix="/api/dashboard", tags=["dashboard"])


def report_filters(from_date: date | None = None, to_date: date | None = None,
                   client_id: str | None = None, order_id: str | None = None,
                   designation_id: str | None = None, staff_id: str | None = None):
    today = datetime.now(ZoneInfo(get_settings().agency_timezone)).date()
    return Filters(from_date or today - timedelta(days=89), to_date or today,
                   client_id or None, order_id or None, designation_id or None, staff_id or None)


def authorized_report(db, user, filters):
    authorized = filters.authorize(user)  # Reject scope tampering before any data reads.
    zone = get_settings().agency_timezone
    return report_data(read_reporting_data(db, authorized, zone), user, authorized, zone)


# The weekly staff report is for the admin only. These routes come before `/{report}/export` so that path never
# captures "staff-weekly".
@router.get("/staff-weekly")
def staff_weekly_report(request: Request, from_date: date | None = None, to_date: date | None = None,
                        user: User = Depends(require_admin_level()), db: Session = Depends(get_db)):
    zone = get_settings().agency_timezone
    return cached(("staff-weekly", scope_of(db), from_date, to_date, zone), LEAD_REPORT_TOPICS, REPORT_SECONDS,
                  lambda: Encoded.of(staff_weekly.build_report(db, from_date, to_date, zone))).response(request)


@router.get("/staff-weekly/export")
def staff_weekly_export_file(format: Literal["xlsx", "csv"], from_date: date | None = None, to_date: date | None = None,
                             user: User = Depends(require_admin_level()), db: Session = Depends(get_db)):
    data = staff_weekly.build_report(db, from_date, to_date, get_settings().agency_timezone)
    payload = staff_weekly_export.xlsx(data) if format == "xlsx" else staff_weekly_export.csv_bytes(data)
    mime = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" if format == "xlsx" else "text/csv; charset=utf-8"
    return Response(payload, media_type=mime, headers={
        "Content-Disposition": f'attachment; filename="recruiter-weekly-{data["range"]["from"]}-{data["range"]["to"]}.{format}"',
        "Cache-Control": "private, no-store",
    })


@router.get("/staff-weekly/{staff_id}")
def staff_weekly_detail(staff_id: str, from_date: date | None = None, to_date: date | None = None,
                        user: User = Depends(require_admin_level()), db: Session = Depends(get_db)):
    data = staff_weekly.build_report(db, from_date, to_date, get_settings().agency_timezone, staff_id=staff_id, with_candidates=True)
    if not data["staff"]:
        raise HTTPException(404, "Recruiter not found.")
    return data


# The client tracker: every placement in progress (and the travelled ones) grouped by client, in the sheet the clients ask for.
# Without `format` it answers the rows as JSON for the Reports screen's preview; with xlsx or csv it is the download. Admin and MD
# see every placement, a recruiter the ones they own; the fee and receipts behind the Advance column are the admin's alone.
@router.get("/client-tracker")
def client_tracker_report(format: Literal["xlsx", "csv"] | None = None, wanted: client_tracker.Filters = Depends(client_tracker.query_filters),
                          user: User = Depends(current_user), db: Session = Depends(get_db)):
    body = client_tracker.build(client_tracker.read_rows(db, user), wanted)
    if format is None:
        return body
    payload = client_tracker.xlsx_bytes(body["rows"]) if format == "xlsx" else client_tracker.csv_bytes(body["rows"])
    mime = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" if format == "xlsx" else "text/csv; charset=utf-8"
    today = datetime.now(ZoneInfo(get_settings().agency_timezone)).date()
    return Response(payload, media_type=mime, headers={
        "Content-Disposition": f'attachment; filename="client-tracker-{today}.{format}"', "Cache-Control": "private, no-store"})


# The same tracker for management: one line per client (openings, in process, placed, fill rate, last activity) with its orders and the
# candidates in each. With format=xlsx it is the file of the clients the screen shows (status tab and search).
@router.get("/client-tracker/clients")
def client_tracker_clients_report(format: Literal["xlsx"] | None = None, status: Literal["all", "active", "stalled"] = "all", q: str = "",
                                  user: User = Depends(current_user), db: Session = Depends(get_db)):
    body = client_tracker_clients.read_clients(db, user)
    if format is None:
        return body
    payload = client_tracker_clients.xlsx_bytes(client_tracker_clients.wanted_clients(body, status, q))
    today = datetime.now(ZoneInfo(get_settings().agency_timezone)).date()
    return Response(payload, media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", headers={
        "Content-Disposition": f'attachment; filename="client-tracker-clients-{today}.xlsx"', "Cache-Control": "private, no-store"})


# Client status: per client (and job) the candidates the client approved and where each one is with their papers (passport, offer,
# signed offer, visa), in the recruiter's own sheet. Admin and MD see every placement (and may pick a recruiter); a recruiter their own.
@router.get("/client-status")
def client_status_report(wanted: client_status.Filters = Depends(client_status.query_filters),
                         user: User = Depends(current_user), db: Session = Depends(get_db)):
    if wanted.process == "history" and not is_admin_level(user):
        raise HTTPException(403, "Only an admin or MD can view client status history.")
    if wanted.owner_id and not is_admin_level(user) and wanted.owner_id != user.id:
        raise HTTPException(403, "Only an admin or MD can choose another recruiter.")
    zone = get_settings().agency_timezone
    rows = client_status.read_rows(db, user, zone,
                                  include_early=wanted.stage is not None, current=wanted.process == "current",
                                  history=wanted.process == "history")
    if not (wanted.with_stages and wanted.process == "current"):
        return client_status.build(rows, wanted, user)
    # The Task report's stage figures: per stage, completed / stopped in From..To (this month without dates) even if moved on, and in it now.
    first, last = client_status.report_period(wanted.from_day, wanted.to_day, zone)
    completed = client_status.read_completed(db, user, zone, first, last)
    return client_status.build(rows, wanted, user, client_status.stage_block(rows, completed, wanted, first, last), completed)


@router.get("")
def reports(request: Request, filters: Filters = Depends(report_filters), user: User = Depends(current_user), db: Session = Depends(get_db)):
    # What a person may see depends on their role and id, so both are in the key; the scope check runs inside the build.
    key = ("reports", scope_of(db), user.id, user.role.value, repr(filters))
    return cached(key, REPORT_TOPICS, REPORT_SECONDS, lambda: Encoded.of(authorized_report(db, user, filters))).response(request)


@router.get("/{report}/export")
def export_report(report: str, format: Literal["xlsx", "pdf"], filters: Filters = Depends(report_filters),
                  user: User = Depends(current_user), db: Session = Depends(get_db)):
    if report not in REPORTS:
        raise HTTPException(404, "Report not found.")
    data = authorized_report(db, user, filters)
    payload = report_workbook(report, data) if format == "xlsx" else pdf(report, data)
    return report_attachment(report, format, filters, payload)


@router.post("/{report}/export.xlsx")
def export_ordered_report(report: str, order: dict[str, list[str]], filters: Filters = Depends(report_filters),
                          user: User = Depends(current_user), db: Session = Depends(get_db)):
    if report not in REPORTS:
        raise HTTPException(404, "Report not found.")
    data = authorized_report(db, user, filters)
    return report_attachment(report, "xlsx", filters, report_workbook(report, data, order))


def report_workbook(report, data, order=None):
    try:
        return xlsx(report, data, order)
    except ReportOrderChanged as exc:
        raise HTTPException(409, str(exc)) from exc
    except ReportWorkbookLimit as exc:
        raise HTTPException(413, str(exc)) from exc


def report_attachment(report, format, filters, payload):
    mime = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" if format == "xlsx" else "application/pdf"
    return Response(payload, media_type=mime, headers={
        "Content-Disposition": f'attachment; filename="{report}-{filters.from_date}-{filters.to_date}.{format}"',
        "Cache-Control": "private, no-store",
    })


@dashboard_router.get("")
def dashboard(request: Request, staff_id: str | None = None, user: User = Depends(current_user), db: Session = Depends(get_db)):
    if not is_admin_level(user) and staff_id not in (None, "", user.id):
        raise HTTPException(403, "Only an admin or MD can change which recruiter the dashboard shows.")
    zone = get_settings().agency_timezone

    def build() -> Encoded:
        now = datetime.now(ZoneInfo(zone))
        # The pipeline read and the lead sheet numbers are independent: they run side by side (one statement each).
        data, leads = parallel_reads(db, lambda session: read_dashboard_data(session, user, staff_id or None, zone, now),
                                     lambda session: lead_metrics.dashboard_leads(session, user, staff_id or None, zone, now))
        result = dashboard_data(data, user, staff_id or None, zone, now)
        if leads is not None:
            result["leads"] = leads  # additive key: older clients ignore it
        return Encoded.of(result)

    # One entry per person and chosen staff member: the dashboard shows "my" tasks and role-scoped numbers.
    return cached(("dashboard", scope_of(db), user.id, user.role.value, staff_id or None, zone), LEAD_REPORT_TOPICS,
                  DASHBOARD_SECONDS, build).response(request)


@dashboard_router.get("/leads")
def dashboard_lead_list(card: Literal["newToday", "notContacted", "followUpsDue", "resumesReceived", "converted", "unassigned"],
                        period: Literal["week", "month", "quarter", "year", "all"] = "month", staff_id: str | None = None,
                        user: User = Depends(current_user), db: Session = Depends(get_db)):
    """The few leads behind one dashboard lead card. Same scope rule as the dashboard itself: staff see their own leads."""
    if not is_admin_level(user) and staff_id not in (None, "", user.id):
        raise HTTPException(403, "Only an admin or MD can change which recruiter the dashboard shows.")
    zone = get_settings().agency_timezone
    now = datetime.now(ZoneInfo(zone))
    key = ("dashboard-leads", scope_of(db), user.id, user.role.value, staff_id or None, card, period, zone)
    return cached(key, ("leads",), 10, lambda: lead_metrics.dashboard_lead_items(db, user, staff_id or None, card, period, zone, now))
