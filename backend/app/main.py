import asyncio
import logging
import os
import threading
from pathlib import Path

from fastapi import FastAPI, HTTPException, Request, Response
from fastapi.middleware.cors import CORSMiddleware
from starlette.datastructures import Headers
from starlette.middleware.gzip import GZipResponder
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles
from sqlalchemy import func, select, text
from sqlalchemy.exc import DBAPIError

from app.api.routers import applications, auth, candidates, data, files, ocr, inbox, users, reports, workflow, whatsapp, document_jobs, attendance, staff_directory
from app.api.routers import application_reopen
from app.api.routers import prescreening as prescreening_router
from app.api.routers import leads as leads_router, lead_campaigns as lead_campaigns_router
from app.api.routers import lead_bulk as lead_bulk_router
from app.api.routers import candidate_import as candidate_import_router
from app.api.routers import candidate_merge as candidate_merge_router
from app.api.routers import application_form, document_diagnostics, form_options, daily_work as daily_work_router, document_bundles, events, intake_acknowledgements, settings as agency_settings_router, whatsapp_chat
from app.api.routers import reference_agencies as reference_agencies_router
from app.api.routers import travelled as travelled_router
from app.api.routers import job_requirements as job_requirements_router
from app.api.routers import daily_work_report as daily_work_report_router
from app.api.routers import custom_reports as custom_reports_router
from app.api.routers import todo_sheet as todo_sheet_router
from app.api.routers import monthly_statement as monthly_statement_router
from app.api.routers import candidate_exports
from app.api.routers import remark_templates as remark_templates_router
from app.api.routers import lead_status_templates as lead_status_templates_router
from app.api.routers import candidate_invoices, invoice_payments
from app.api.routers import table_exports
from app.core.config import get_settings
from app.core.server_errors import JsonServerErrors
from app.core.timing import ApiTimingMiddleware
from app.db.models import User
from app.db.session import SessionLocal, connect_with_retry, engine, warm_pool
from app.db.schema_readiness import UPDATE_REQUIRED, schema_status
from app.integrations.redis import close_redis, redis_health
from app.integrations.ocr.inspection import find_tesseract
from app.services import job_title_sync
from app.services.bootstrap import bootstrap_state, ensure_bootstrap
from app.services.live_hub import hub as live_hub

settings = get_settings()
log = logging.getLogger("uvicorn.error")

app = FastAPI(
    title="Recruitment CRM",
    version="0.1.0",
    docs_url="/api/docs",
    openapi_url="/api/openapi.json",
)
app.add_middleware(JsonServerErrors)  # innermost: its 500 is decorated by the CORS middleware below
app.add_middleware(ApiTimingMiddleware)


_COMPRESSIBLE = frozenset({
    "application/json", "application/problem+json", "application/javascript", "text/javascript", "text/css", "text/html",
    "text/plain", "text/csv", "image/svg+xml",
})


class _CompressibleOnly(GZipResponder):
    """Starlette's gzip responder, but only for text-like replies.

    Spreadsheets, PDFs, images and uploaded documents are already compressed (or incompressible) and `attachment`
    downloads must keep their exact bytes; a Server-Sent-Events stream must never be buffered by a compressor, or
    its events would arrive in batches. Anything else is passed through untouched.
    """

    async def send_with_gzip(self, message):
        await super().send_with_gzip(message)
        if message["type"] == "http.response.start":
            headers = Headers(raw=message["headers"])
            kind = headers.get("content-type", "").split(";")[0].strip().lower()
            if kind not in _COMPRESSIBLE or "attachment" in headers.get("content-disposition", "").lower():
                self.content_encoding_set = True  # the base class then forwards the reply unchanged


class _CompressReplies:
    """Gzip the JSON API replies and the built JS/CSS (documents and streams are left untouched).

    Every API reply of 1 KB or more is compressed: the desk snapshot, the dashboard (~500 KB for a supervisor) and
    the candidate lists shrink 5-10x, which on a mobile or office connection costs more than the database. The built
    bundle is ~1.4 MB of JavaScript (~465 kB gzipped); hashed asset files never change, so compressing them on the
    way out costs little and each browser fetches each file once (see the immutable cache header).
    """

    def __init__(self, app):
        self.app = app
        self.minimum_size = 1024

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http" or scope["path"] == "/api/events" or "gzip" not in Headers(scope=scope).get("accept-encoding", ""):
            return await self.app(scope, receive, send)
        await _CompressibleOnly(self.app, self.minimum_size, compresslevel=5)(scope, receive, send)


app.add_middleware(_CompressReplies)

# Only needed when the SPA is served from a different origin, i.e. `npm run dev`.
app.add_middleware(
    CORSMiddleware,
    allow_origins=settings.cors_origin_list,
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)


@app.on_event("startup")
def on_startup() -> None:
    """Initialize the assignment cursor without modifying user accounts."""
    # Open the resident connections NOW, side by side with the checks below: against a hosted database each new connection
    # costs ~1 s, and starting them afterwards made the first page wait for those seconds one after the other.
    threading.Thread(target=warm_pool, name="db-pool-warmup", daemon=True).start()
    try:
        with connect_with_retry() as connection:
            # One SELECT with no BEGIN and no ROLLBACK around it: two round trips fewer on every boot.
            connection.execution_options(isolation_level="AUTOCOMMIT")
            schema = schema_status(connection)
        if schema["status"] == "ok":
            with SessionLocal() as db:
                ensure_bootstrap(db)
            log.info("PostgreSQL connected; application state ready.")
            # Candidates the 0072 migration did not reach get their job title now, in the background (never during tests).
            if engine.dialect.name == "postgresql" and not os.environ.get("PYTEST_CURRENT_TEST"):
                job_title_sync.fill_missing_in_background()
        else:
            log.error("Database migration required: current=%s expected=%s. No startup data was changed.", schema["current"], schema["expected"])
    except Exception:  # reported by /api/health; account login never seeds data
        log.error("Application state initialization failed.")

    def warm_first_page() -> None:
        try:
            built = data.warm_desk()
            if built:
                log.info("Desk snapshot ready for %s recent user(s).", built)
        except Exception:
            log.debug("Desk snapshot warm-up skipped.", exc_info=True)
    threading.Thread(target=warm_first_page, name="desk-warmup", daemon=True).start()

    state = redis_health()
    if state["status"] == "ok":
        log.info("Redis connected.")
    elif state["status"] == "disabled":
        log.info("Redis disabled (REDIS_URL is not set).")
    else:
        log.warning("Redis unavailable. Check REDIS_URL and the Redis service.")

    if find_tesseract(settings.tesseract_cmd):
        log.info("Local OCR: Tesseract available; languages=%s. Documents are inspected before Veris.", settings.ocr_languages)
    else:
        log.warning("Local OCR: Tesseract unavailable. Scanned pages will need review; install it or set TESSERACT_CMD.")


app.include_router(auth.router)
app.include_router(applications.router)
app.include_router(application_reopen.router)
app.include_router(prescreening_router.router)
app.include_router(candidates.router)
app.include_router(candidate_import_router.router)
app.include_router(candidate_import_router.candidate_reading_router)
app.include_router(candidate_merge_router.router)
app.include_router(candidate_exports.router)
app.include_router(table_exports.router)
app.include_router(candidate_invoices.router)
app.include_router(invoice_payments.router)
app.include_router(application_form.router)
app.include_router(document_diagnostics.router)
app.include_router(form_options.router)
app.include_router(data.router)
app.include_router(reference_agencies_router.router)
app.include_router(files.router)
app.include_router(document_jobs.router)
app.include_router(ocr.router)
app.include_router(inbox.router)
app.include_router(users.router)
app.include_router(staff_directory.router)
app.include_router(monthly_statement_router.router)  # before reports: /api/reports/monthly-statement/export must not be read as /api/reports/{report}/export
app.include_router(daily_work_report_router.router)  # before reports: /api/reports/daily-work/export must not be read as /api/reports/{report}/export
app.include_router(reports.router)
app.include_router(reports.dashboard_router)
app.include_router(todo_sheet_router.router)
app.include_router(custom_reports_router.router)
app.include_router(travelled_router.router)
app.include_router(job_requirements_router.router)
app.include_router(workflow.router)
app.include_router(daily_work_router.router)
app.include_router(whatsapp.router)
app.include_router(whatsapp.callback_router)  # the bare /webhook of the WABA override; registered before the SPA's catch-all, which would answer it with index.html
app.include_router(whatsapp_chat.router)
app.include_router(document_bundles.router)
app.include_router(intake_acknowledgements.router)
app.include_router(attendance.router)
app.include_router(events.router)
app.include_router(lead_campaigns_router.router)  # before leads: /api/leads/campaigns must not be read as /api/leads/{lead_id}
app.include_router(leads_router.router)
app.include_router(lead_bulk_router.router)
app.include_router(lead_status_templates_router.router)
app.include_router(agency_settings_router.router)
app.include_router(remark_templates_router.router)


@app.on_event("startup")
async def start_live_updates() -> None:
    """Listen for database change notifications so open browsers are told about commits at once (see events.py)."""
    if engine.dialect.name != "postgresql" or (os.environ.get("PYTEST_CURRENT_TEST") and os.environ.get("CRM_LIVE_EVENTS") != "force"):
        return
    conninfo = engine.url.set(drivername="postgresql").render_as_string(hide_password=False)
    live_hub.start(asyncio.get_running_loop(), conninfo)


@app.on_event("shutdown")
def on_shutdown() -> None:
    live_hub.stop()  # ends open event streams so the server can exit
    close_redis()


@app.get("/api/health")
def health(response: Response = None) -> dict:
    """Readiness probe: return 503 when a required dependency is unavailable."""
    accounts = None
    schema = {"status": "unavailable", "current": [], "expected": []}
    try:
        with engine.connect() as conn:
            # No separate `select 1`: reading the revision table already proves the connection works (and a failure
            # there is reported as "database unavailable" just the same).
            schema = schema_status(conn)
            try:
                accounts = conn.execute(select(func.count()).select_from(User)).scalar()
            except Exception:
                # Connectivity is reported independently of schema readiness.
                accounts = None
        db_ok = True
        db_error = None
    except Exception:
        db_ok = False
        db_error = "Database readiness could not be checked. Check the server configuration and database connection."

    if db_ok and schema["status"] == "ok":
        # Retry after a transient database outage during process startup.
        # Initialization only ensures the assignment cursor; it never touches users.
        if not bootstrap_state()["seeded"]:
            try:
                with SessionLocal() as db:
                    ensure_bootstrap(db)
            except Exception:
                pass  # bootstrap_state exposes the failed readiness condition

    redis_state = redis_health()
    redis_ready = redis_state["status"] in {"disabled", "ok"}
    ready = db_ok and schema["status"] == "ok" and bootstrap_state()["seeded"] and redis_ready
    # FastAPI injects the response; direct internal callers can still read the
    # readiness dictionary without constructing an HTTP response.
    if response is not None:
        response.status_code = 200 if ready else 503
    return {
        "status": "ok" if ready else "degraded",
        "database": db_ok,
        "schema": schema,
        "error": db_error,
        "build": BUILD,
        "accounts": accounts,
        "redis": redis_state,
        **bootstrap_state(),
    }


@app.exception_handler(DBAPIError)
def database_failure(request: Request, error: DBAPIError):
    """Explain schema drift without leaking SQL, record values or credentials."""
    sqlstate = getattr(error.orig, "sqlstate", None)
    if sqlstate in {"42P01", "42703"}:
        try:
            with engine.connect() as connection:
                schema = schema_status(connection)
            if schema["status"] == "migration_required":
                return JSONResponse(status_code=503, content={"detail": UPDATE_REQUIRED}, headers={"Cache-Control": "no-store"})
        except Exception:
            pass
    log.error("Database request failed: %s (SQLSTATE %s).", type(error).__name__, sqlstate or "unavailable")
    return JSONResponse(status_code=500, content={"detail": "The database request could not be completed. Please contact your administrator."}, headers={"Cache-Control": "no-store"})


# ---------------------------------------------------------------- the SPA
# One image serves both the API and the built front end, so Dokploy runs a single
# service on a single domain.

BUILD = "unknown"
_stamp = Path("/app/BUILD")
if _stamp.is_file():
    BUILD = _stamp.read_text(encoding="utf-8").strip()

static_dir = Path(settings.static_dir).resolve()

# Vite names every file under /assets after its content hash, so a changed file always has a new URL and
# the old one can be cached for good: a revisit then makes no request (and no 304 round trip) per chunk.
# index.html and the un-hashed public files must be re-checked, or a deploy would never reach returning users.
_IMMUTABLE = "public, max-age=31536000, immutable"
_REVALIDATE = "no-cache"
_PUBLIC_FILE = "public, max-age=86400"


class _HashedAssets(StaticFiles):
    async def get_response(self, path, scope):
        response = await super().get_response(path, scope)
        if response.status_code == 200:
            response.headers["Cache-Control"] = _IMMUTABLE
        return response


if static_dir.is_dir():
    app.mount("/assets", _HashedAssets(directory=static_dir / "assets"), name="assets")

    @app.get("/{full_path:path}", include_in_schema=False)
    def spa(full_path: str) -> FileResponse:
        # Any path that is not an API route is handled by the client-side router,
        # so every one of them returns index.html.
        requested = Path(full_path)
        if requested.anchor or ".." in requested.parts or "\\" in full_path:
            raise HTTPException(404, "Not found")
        try:
            candidate = (static_dir / requested).resolve()
            index = (static_dir / "index.html").resolve()
        except (OSError, RuntimeError, ValueError):
            raise HTTPException(404, "Not found") from None
        # Resolve symlinks as well as dot segments before serving public files.
        # The fallback index must satisfy the same boundary as ordinary assets.
        if not candidate.is_relative_to(static_dir) or not index.is_relative_to(static_dir):
            raise HTTPException(404, "Not found")
        if full_path and candidate.is_file():
            return FileResponse(candidate, headers={"Cache-Control": _REVALIDATE if candidate == index else _PUBLIC_FILE})
        if not index.is_file():
            raise HTTPException(404, "Not found")
        return FileResponse(index, headers={"Cache-Control": _REVALIDATE})
