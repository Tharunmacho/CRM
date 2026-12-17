"""Keeps every candidate's automatic job title current, and saves the title a person types.

The rules are in ``app.services.job_titles`` (pure). This module is the database side:

* ``install()`` registers a session ``before_flush`` hook, after form_sync's (so the columns a document read fills in the same
  flush are seen). It works out the title of every candidate created in the flush, and of every candidate whose title
  inputs changed: job preferred, work history, stored document output (``ocr_data``: written again when a resume is read
  late, after e-mail or WhatsApp intake, or after a reviewer's check), the job applied for, skills, resume text, the intake
  pointer, or a person clearing their own title. A save that touches none of them costs nothing; one that does costs one
  narrow read (two when the resume text is needed and was not loaded).
* A title a person set (``job_title_source = 'manual'``) is never replaced automatically. The hook leaves it alone, and for a
  candidate loaded earlier it decides on the row as it is at the save, read with ``FOR UPDATE`` (the save's UPDATE takes that
  row lock a moment later anyway): a reader that loaded the candidate before a person typed a title cannot overwrite it when
  it saves minutes later, and nobody can type one between that read and the UPDATE. ``refresh_all`` (CLI
  ``refresh-job-titles``) and migration 0072 skip manual titles in their UPDATE's WHERE.
* When every rule finds nothing, the hook and ``refresh_all`` store ``job_titles.last_resort_title`` (the trade the whole resume
  mentions most, the job applied for, the orders applied to, ...), reading the applied orders only for those rows. The
  start-up fill (``only_missing``) therefore gives it to every existing candidate still without a title.
* ``set_title`` is how an API saves a typed title ("" or None returns the candidate to the automatic title in the same save).
* ``title_options`` lists the catalogue titles and the titles in use, for the type-ahead.

No code changes these inputs with a Core UPDATE (which a flush hook cannot see). If one is ever added, run ``refresh_all``
(``python -m app.cli refresh-job-titles``) after it. Like the other flush hooks this one must never fail a save: an error is
logged and the save goes on with the title it had.
"""
from __future__ import annotations

import logging
import threading
import time
from datetime import date
from typing import Any

from sqlalchemy import event, func, literal, select, text
from sqlalchemy import inspect as sa_inspect
from sqlalchemy.orm import Session
from sqlalchemy.orm.attributes import PASSIVE_NO_INITIALIZE, get_history, set_committed_value

from app.services import change_feed, job_titles
from app.services.job_titles import MANUAL, MAX_ADDITIONAL_DOCUMENTS, MAX_HISTORY_ROWS, PREFERENCE_KEY, RESUME_CHARS, RESUME_PAGES, Evidence

log = logging.getLogger("job_title_sync")
_installed = False
DEFAULT_BATCH_SIZE = 64  # Each profile can include bounded OCR text from the primary CV and 50 retained documents.

# Columns whose change can move the automatic title; of the two JSON maps only one key each matters.
_INPUTS = ("designations", "work_history", "ocr_data", "skills", "resume_text", "source", "source_detail")
_KEYED = (("field_sources", PREFERENCE_KEY), ("source_claims", "jobApplied"))


def _experience_sql(resume: str) -> str:
    """Keep title, employer and date fields for the bounded history, in original role order."""
    history = f"{resume} -> 'experience'"
    return f"""(SELECT jsonb_agg((
                   SELECT jsonb_object_agg(field.key, field.value) FROM jsonb_each(e) AS field
                    WHERE jsonb_typeof(field.value) = 'string'
                      AND field.key IN ('designation', 'title', 'position', 'role', 'job_title', 'jobTitle',
                                        'company', 'employer', 'organization', 'organisation', 'company_name',
                                        'start', 'start_date', 'startDate', 'from', 'end', 'end_date', 'endDate', 'to',
                                        'period', 'dates', 'date_range', 'tenure', 'duration', 'years'))
                   ORDER BY role_num)
          FROM jsonb_path_query(CASE WHEN jsonb_typeof({history}) = 'array' THEN {history} END,
                                '$[0 to {MAX_HISTORY_ROWS - 1}]') WITH ORDINALITY AS jobs(e, role_num)
         WHERE jsonb_typeof(e) = 'object')"""


def _resume_sql(resume: str) -> str:
    """Carry only title evidence across the SQL boundary, including bounded OCR text for raw-only CVs."""
    pages = f"{resume} -> 'pages'"
    return f"""jsonb_build_object(
        'designation', CASE WHEN jsonb_typeof({resume} -> 'designation') = 'string' THEN left({resume} ->> 'designation', 300) END,
        'experience', {_experience_sql(resume)},
        'page_text', CASE WHEN jsonb_typeof({pages}) = 'array' THEN (
                      SELECT left(string_agg(left(p ->> 'text', {RESUME_CHARS}), chr(10) ORDER BY n), {RESUME_CHARS})
                        FROM jsonb_path_query({pages}, '$[0 to {RESUME_PAGES - 1}]') WITH ORDINALITY AS pages(p, n)
                       WHERE jsonb_typeof(p -> 'text') = 'string')
                      WHEN jsonb_typeof({resume} -> 'page_text') = 'string' THEN left({resume} ->> 'page_text', {RESUME_CHARS}) END)"""


# Read the primary and retained CVs in storage order.
# Migration 0072 keeps its original projection; the live parser also compares employers.
PROFILE_SQL = f"""
SELECT c.id, c.updated_at, c.job_title, c.job_title_source, c.designations, c.skills, c.work_history, c.source, c.source_detail, c.intake_origin,
       c.field_sources ->> '{PREFERENCE_KEY}' AS preference_mark,
       c.source_claims ->> 'jobApplied' AS job_applied,
       {_resume_sql("c.ocr_data -> 'resume'")} AS primary_resume,
       (SELECT jsonb_agg({_resume_sql("doc -> 'resume'")} ORDER BY doc_num)
          FROM jsonb_path_query(CASE WHEN jsonb_typeof(c.ocr_data -> 'additional_documents') = 'array'
                                     THEN c.ocr_data -> 'additional_documents' END,
                                '$[last - {MAX_ADDITIONAL_DOCUMENTS - 1} to last]') WITH ORDINALITY AS docs(doc, doc_num)
         WHERE jsonb_typeof(doc -> 'resume') = 'object') AS additional_resumes
  FROM crm_candidates c
"""
# The save hook's read: the rows it decides on stay locked until the save commits.
LOCKED_SQL = PROFILE_SQL + " WHERE c.id = ANY(:ids) ORDER BY c.id FOR UPDATE OF c"
RESUME_SQL = f"SELECT id, left(resume_text, {RESUME_CHARS}) AS resume_text FROM crm_candidates WHERE id = ANY(:ids)"
# The last resort's read, only for the candidates every rule left without a title: the job titles of the orders they were put
# forward for, newest first (at most 20 each).
APPLIED_SQL = """
SELECT candidate_id, title FROM (
  SELECT a.candidate_id, d.title, row_number() OVER (PARTITION BY a.candidate_id ORDER BY a.created_at DESC, a.id) AS n
    FROM crm_applications a JOIN crm_job_orders o ON o.id = a.order_id JOIN crm_job_designations d ON d.id = o.designation_id
   WHERE a.candidate_id = ANY(:ids)) AS applied
 WHERE n <= 20 ORDER BY candidate_id, n
"""
# One UPDATE per batch; a manual title is never written over, and an unchanged row is not touched.
UPDATE_SQL = """
UPDATE crm_candidates AS c SET job_title = v.title, job_title_source = v.source
  FROM unnest(CAST(:ids AS varchar[]), CAST(:titles AS varchar[]), CAST(:sources AS varchar[])) AS v(id, title, source)
 WHERE c.id = v.id AND c.job_title_source IS DISTINCT FROM 'manual'
   AND (c.job_title IS DISTINCT FROM v.title OR c.job_title_source IS DISTINCT FROM v.source)
"""
# The CLI's refresh runs while people work: a row saved since it was read (its updated_at moved) is left to that save, whose
# own flush already worked its title out from the newer profile.
REFRESH_SQL = UPDATE_SQL.replace(
    "CAST(:sources AS varchar[])) AS v(id, title, source)",
    "CAST(:sources AS varchar[]), CAST(:seen AS timestamptz[])) AS v(id, title, source, seen)",
).replace("WHERE c.id = v.id AND", "WHERE c.id = v.id AND c.updated_at = v.seen AND")


def _applied_orders(db: Session, ids: list) -> dict[str, list[str]]:
    applied: dict[str, list[str]] = {}
    if ids:
        for candidate_id, title in db.execute(text(APPLIED_SQL), {"ids": ids}).all():
            applied.setdefault(candidate_id, []).append(title)
    return applied


def _key(value: Any, key: str) -> Any:
    return value.get(key) if isinstance(value, dict) else None


def _resume_part(ocr_data: Any) -> dict:
    resume = ocr_data.get("resume") if isinstance(ocr_data, dict) else None
    return resume if isinstance(resume, dict) else {}


def row_evidence(row) -> Evidence:
    """Evidence from one row of PROFILE_SQL (the batch refresh; the hook mixes it with what is in memory)."""
    channel, _message = job_titles.channel_of(row.get("intake_origin") or row["source_detail"])
    return Evidence(
        designations=row["designations"], preference_mark=row["preference_mark"], work_history=row["work_history"],
        job_applied=row["job_applied"], channel=channel, candidate_source=row["source"], skills=row["skills"],
        **job_titles.resume_fields(row["primary_resume"], row["additional_resumes"]),
    )


# ------------------------------------------------------------------------------------------------------- the save hook

def _inputs_changed(candidate) -> bool:
    for name in _INPUTS:
        if get_history(candidate, name, passive=PASSIVE_NO_INITIALIZE).has_changes():
            return True
    for name, key in _KEYED:
        history = get_history(candidate, name, passive=PASSIVE_NO_INITIALIZE)
        if not history.has_changes():
            continue
        if not history.deleted:   # the value before was not loaded: it may have moved
            return True
        if _key(history.added[0] if history.added else None, key) != _key(history.deleted[0], key):
            return True
    return False


def _plan(candidate) -> str | None:
    """"new", "cleared" (a person cleared their title in this save), "changed" (an input changed) or None (leave the title)."""
    state = sa_inspect(candidate)
    if state.key is None:
        return None if state.dict.get("job_title_source") == MANUAL else "new"
    if get_history(candidate, "job_title_source", passive=PASSIVE_NO_INITIALIZE).has_changes():
        # A person set or cleared their own title in this save: a set title stays, a cleared one is worked out now.
        return None if state.dict.get("job_title_source") == MANUAL else "cleared"
    if state.dict.get("job_title_source") == MANUAL and "job_title_source" not in state.unloaded:
        return None
    return "changed" if _inputs_changed(candidate) else None


def _before_flush(session: Session, flush_context, instances) -> None:
    try:
        candidates = [obj for obj in (*session.new, *session.dirty) if getattr(obj, "__tablename__", None) == "crm_candidates"]
        if not candidates:
            return
        deleted = session.deleted
        plans = [(obj, plan) for obj in candidates if obj not in deleted for plan in (_plan(obj),) if plan]
        if plans:
            with session.no_autoflush:
                recompute(session, plans)
    except Exception:  # never fail the save that carried the change
        log.warning("Job title not worked out for this save", exc_info=True)


def install() -> None:
    global _installed
    if _installed:
        return
    _installed = True
    event.listen(Session, "before_flush", _before_flush)


def _value(candidate, state, name: str, row, column: str | None = None) -> Any:
    """What is in memory when it is loaded (or was set in this save), else the narrow read, else an ordinary load."""
    if state.key is None or name not in state.unloaded:
        return state.dict.get(name)
    if row is not None:
        return row[column or name]
    return getattr(candidate, name)


def _evidence(candidate, row) -> Evidence:
    state = sa_inspect(candidate)

    def held(name: str) -> tuple[bool, Any]:
        """(True, value) when the value is in memory (or, with no narrow read, after an ordinary load); (False, None) when only
        the narrow read has it."""
        if state.key is None or name not in state.unloaded:
            return True, state.dict.get(name)
        if row is None:
            return True, getattr(candidate, name)
        return False, None

    in_memory, ocr_data = held("ocr_data")
    if in_memory:
        documents = _key(ocr_data, "additional_documents")
        additional = ([_resume_part(doc) for doc in documents[-MAX_ADDITIONAL_DOCUMENTS:]]
                      if isinstance(documents, list) else [])
        resumes = job_titles.resume_fields(_resume_part(ocr_data), additional)
    else:
        resumes = job_titles.resume_fields(row["primary_resume"], row["additional_resumes"])
    in_memory, sources = held("field_sources")
    mark = _key(sources, PREFERENCE_KEY) if in_memory else row["preference_mark"]
    in_memory, claims = held("source_claims")
    applied = _key(claims, "jobApplied") if in_memory else row["job_applied"]
    return Evidence(
        channel=job_titles.channel_of(_value(candidate, state, "intake_origin", row) or _value(candidate, state, "source_detail", row))[0],
        candidate_source=_value(candidate, state, "source", row),
        designations=_value(candidate, state, "designations", row), preference_mark=mark,
        work_history=_value(candidate, state, "work_history", row), job_applied=applied,
        skills=_value(candidate, state, "skills", row), **resumes,
    )


def _ident(candidate) -> str | None:
    """The id without loading anything (a persistent candidate whose columns expired would otherwise be read again)."""
    state = sa_inspect(candidate)
    return state.identity[0] if state.key is not None else state.dict.get("id")


def _write(candidate, title: str | None, source: str | None, row) -> None:
    if row is not None:
        # What the row holds now (locked) is what counts: bring a stale copy in memory up to date without marking it changed.
        for name in ("job_title", "job_title_source"):
            if not get_history(candidate, name, passive=PASSIVE_NO_INITIALIZE).has_changes():
                set_committed_value(candidate, name, row[name])
    state = sa_inspect(candidate)
    if (state.dict.get("job_title"), state.dict.get("job_title_source")) != (title, source):
        candidate.job_title, candidate.job_title_source = title, source


def recompute(session: Session, plans: list[tuple[Any, str]], today: date | None = None) -> None:
    """Work out and write the titles of these candidates ((candidate, plan) pairs from ``_plan``)."""
    today = today or date.today()
    postgres = session.get_bind().dialect.name == "postgresql"
    ids = [_ident(candidate) for candidate, plan in plans if plan != "new"]
    rows = {row["id"]: row for row in session.execute(text(LOCKED_SQL), {"ids": ids}).mappings()} if postgres and ids else {}
    waiting = []   # finish these profiles after reading the bounded resume text
    for candidate, plan in plans:
        row = rows.get(_ident(candidate)) if plan != "new" else None
        if plan == "changed" and row is not None and row["job_title_source"] == MANUAL:
            _write(candidate, row["job_title"], MANUAL, row)   # a person typed a title since this candidate was loaded: keep it
            continue
        evidence = _evidence(candidate, row)
        found = job_titles.profile_title(evidence, today, resume_text_pending=True)
        if found:
            _write(candidate, *found, row)
        else:
            waiting.append((candidate, row, evidence))
    if not waiting:
        return
    unread_text = [_ident(candidate) for candidate, _, _ in waiting if "resume_text" in sa_inspect(candidate).unloaded
                   and sa_inspect(candidate).persistent]
    texts = dict(session.execute(text(RESUME_SQL), {"ids": unread_text}).all()) if postgres and unread_text else {}
    empty = []   # every rule found nothing: the last resort decides
    for candidate, row, evidence in waiting:
        state = sa_inspect(candidate)
        if state.key is not None and "resume_text" in state.unloaded:
            evidence.resume_text = texts.get(_ident(candidate)) if postgres else getattr(candidate, "resume_text")
        else:
            evidence.resume_text = state.dict.get("resume_text")
        if isinstance(evidence.resume_text, str):
            evidence.resume_text = evidence.resume_text[:RESUME_CHARS]
        found = job_titles.text_title(evidence, today)
        if found:
            _write(candidate, *found, row)
        else:
            empty.append((candidate, row, evidence))
    if not empty:
        return
    # A candidate created in this save has no applications yet.
    stored = [_ident(candidate) for candidate, _, _ in empty if sa_inspect(candidate).persistent]
    applied = _applied_orders(session, stored) if postgres else {}
    for candidate, row, evidence in empty:
        evidence.applied_orders = applied.get(_ident(candidate)) if sa_inspect(candidate).persistent else None
        title, source = job_titles.last_resort_title(evidence) or (None, None)
        _write(candidate, title, source, row)


# --------------------------------------------------------------------------------------------- a person's own title

def set_title(db: Session, candidate, raw: Any) -> bool:
    """Save the title a person typed. Non-empty: their title ("manual"), kept until they clear it, in the catalogue's or an
    existing title's spelling when it is the same title ignoring case. "" or None: back to the automatic title, worked out
    when this save is flushed. Returns True when anything changed. Raises 422 when the title is too long."""
    from fastapi import HTTPException
    try:
        typed = job_titles.clean_typed_title(raw)
    except ValueError as error:
        raise HTTPException(422, str(error)) from None
    if typed:
        if typed not in job_titles.TITLES:
            from app.db.models import Candidate
            existing = db.scalar(select(Candidate.job_title).where(func.lower(Candidate.job_title) == func.lower(literal(typed))).limit(1))
            typed = existing or typed
        if candidate.job_title == typed and candidate.job_title_source == MANUAL:
            return False
        candidate.job_title, candidate.job_title_source = typed, MANUAL
        return True
    if candidate.job_title_source != MANUAL:
        return False   # already automatic
    candidate.job_title, candidate.job_title_source = None, None
    return True


def title_options(db: Session, owner: str | None = None) -> list[str]:
    """The catalogue titles and every title in use, once each ignoring case (the catalogue's spelling first, then the spelling
    most candidates have), A to Z."""
    from app.db.models import Candidate
    used = select(Candidate.job_title).where(Candidate.job_title.is_not(None))
    if owner is not None:
        used = used.where(Candidate.owner_id == owner)
    titles = db.scalars(used.group_by(Candidate.job_title).order_by(func.count().desc(), Candidate.job_title)).all()
    chosen: dict[str, str] = {}
    for title in (*job_titles.TITLES, *titles):
        if isinstance(title, str) and title.strip():
            chosen.setdefault(title.strip().casefold(), title.strip())
    return sorted(chosen.values(), key=lambda title: (title.casefold(), title))


# ------------------------------------------------------------------------------------------------------- batch refresh

# The startup pass repairs older catalogue titles in bounded batches alongside the missing-title fill.
_TITLE_REPAIR = """(c.job_title_source <> 'manual' AND (
    c.job_title = ANY(CAST(:generic_titles AS varchar[]))
    OR (c.job_title_source = 'experience' AND c.job_title = ANY(CAST(:catalogue_titles AS varchar[])))
    OR (c.job_title = ANY(CAST(:intake_repair_titles AS varchar[]))
        AND (c.source IN ('email', 'whatsapp')
             OR coalesce(c.intake_origin, c.source_detail) ~ '^[[:space:]]*(email|whatsapp)_message:[[:space:]]*[^[:space:]]'))
))"""


def _repair_title(row, title: str, source: str, today: date, resume_text: str | None) -> bool:
    previous = row["job_title"]
    if title == previous or title in job_titles.GENERIC:
        return False
    if previous and source == "experience":
        if job_titles.refines_title(previous, title):
            return True
        if previous in job_titles.GENERIC:
            evidence = row_evidence(row)
            evidence.resume_text = resume_text
            if job_titles.dated_experience_title(evidence, today) == title:
                return True
    # Keep the existing intake repair for evidence recovered from older OCR.
    return (previous in job_titles.INTAKE_SPECIALTY_REPAIR_TITLES
            and (row["source"] in ("email", "whatsapp")
                 or job_titles.channel_of(row["intake_origin"] or row["source_detail"])[0] is not None))


def refresh_all(db: Session, *, batch_size: int = DEFAULT_BATCH_SIZE, today: date | None = None, only_missing: bool = False,
                repair_generic_intake: bool = False, pause: float = 0.0) -> dict[str, int]:
    """Work out the automatic title of every candidate again (manual titles are skipped), a batch per transaction: one profile
    read, one read of the resume text for the rows that need it, one UPDATE. A row whose rules fail is skipped and
    counted. Idempotent: a second run changes nothing.

    `only_missing` reads only candidates that have never had a title worked out (no source yet: rows the migration did not
    reach, or nothing to go on). The background fill also revisits catalogue titles and recovers more specific work
    designations, alongside the older intake repair. `pause` waits that many seconds between batches."""
    today = today or date.today()
    counts = {"read": 0, "updated": 0, "manual": 0, "unchanged": 0, "skipped": 0}
    after = ""
    selection = ""
    params = {"limit": batch_size}
    if only_missing:
        eligible = "c.job_title_source IS NULL"
        if repair_generic_intake:
            eligible += " OR " + _TITLE_REPAIR
            params.update(generic_titles=sorted(job_titles.GENERIC), catalogue_titles=list(job_titles.TITLES),
                          intake_repair_titles=sorted(job_titles.INTAKE_SPECIALTY_REPAIR_TITLES))
        selection = f" AND ({eligible})"
    while True:
        rows = db.execute(text(PROFILE_SQL + " WHERE c.id > :after" + selection + " ORDER BY c.id LIMIT :limit"),
                          {**params, "after": after}).mappings().all()
        if not rows:
            break
        after = rows[-1]["id"]
        results, waiting = {}, {}
        for row in rows:
            counts["read"] += 1
            if row["job_title_source"] == MANUAL:
                counts["manual"] += 1
                continue
            try:
                evidence = row_evidence(row)
                found = job_titles.profile_title(evidence, today, resume_text_pending=True)
                if found:
                    results[row["id"]] = (found, row)
                else:
                    waiting[row["id"]] = (evidence, row)
            except Exception:
                counts["skipped"] += 1
                log.warning("Job title not worked out for one candidate", exc_info=True)
        texts = {}
        if waiting:
            texts = dict(db.execute(text(RESUME_SQL), {"ids": list(waiting)}).all())
            empty = {}
            for candidate_id, (evidence, row) in waiting.items():
                try:
                    evidence.resume_text = texts.get(candidate_id)
                    found = job_titles.text_title(evidence, today)
                    if found:
                        results[candidate_id] = (found, row)
                    else:
                        empty[candidate_id] = evidence
                except Exception:
                    counts["skipped"] += 1
                    log.warning("Job title not worked out for one candidate", exc_info=True)
            # Every rule found nothing: the last resort decides (one more narrow read, for these rows only).
            applied = _applied_orders(db, list(empty)) if empty else {}
            for candidate_id, evidence in empty.items():
                try:
                    evidence.applied_orders = applied.get(candidate_id)
                    results[candidate_id] = (job_titles.last_resort_title(evidence) or (None, None), waiting[candidate_id][1])
                except Exception:
                    counts["skipped"] += 1
                    log.warning("Job title not worked out for one candidate", exc_info=True)
        changes = []
        for candidate_id, ((title, source), row) in results.items():
            if only_missing:
                if title is None:
                    continue
                if row["job_title_source"] is not None and not _repair_title(row, title, source, today, texts.get(candidate_id)):
                    continue
            if (title, source) != (row["job_title"], row["job_title_source"]):
                changes.append((candidate_id, title, source, row["updated_at"]))
        counts["unchanged"] += len(results) - len(changes)
        if changes:
            ids, titles, sources, seen = (list(column) for column in zip(*changes))
            counts["updated"] += db.execute(text(REFRESH_SQL), {"ids": ids, "titles": titles, "sources": sources, "seen": seen}).rowcount or 0
        db.commit()
        if pause:
            time.sleep(pause)
    return counts


# The migration fills what it can in its first seconds (it runs before the server starts, inside the health check's grace
# period, holding the new columns' table lock); every candidate it did not reach gets a title here, right after the API
# starts: a batch per transaction (row locks only), by one process at a time, never blocking start-up.
FILL_LOCK_KEY = 72_000_072
# Elect one current worker even if a previous deployment still holds the shared fill lock.
SPECIALTY_FILL_LOCK_KEY = 72_000_074


def fill_missing_in_background(engine=None, session_factory=None) -> threading.Thread:
    """Elect one background worker for this repair version, then wait for any older fill to finish."""
    def run() -> None:
        from app.db.session import SessionLocal, engine as app_engine
        bind = engine or app_engine
        sessions = session_factory or SessionLocal
        started = time.monotonic()
        try:
            # This transaction owns both locks until the final batch finishes or an exception rolls it back.
            with bind.begin() as holder:
                if not holder.scalar(text("SELECT pg_try_advisory_xact_lock(:key)"), {"key": SPECIALTY_FILL_LOCK_KEY}):
                    return   # another current worker will apply these rules
                # An older worker can finish its pass first during a rolling deploy. This worker still starts from the first ID.
                holder.execute(text("SELECT pg_advisory_xact_lock(:key)"), {"key": FILL_LOCK_KEY})
                # A batch per commit: announcing each one would empty every kept desk and send every open browser back to
                # re-read the whole workspace, for as long as the pass runs. One announcement at the end instead.
                with change_feed.quiet(), sessions() as db:
                    counts = refresh_all(db, only_missing=True, repair_generic_intake=True, pause=0.05)
                if counts["updated"]:
                    change_feed.announce_once(bind, ("candidates",))
                    log.info("Job titles filled in the background: %s.", refresh_progress_line(counts, started))
        except Exception:
            log.warning("Background job title repair failed. The next startup will retry.", exc_info=True)

    thread = threading.Thread(target=run, name="job-title-fill", daemon=True)
    thread.start()
    return thread


def refresh_progress_line(counts: dict[str, int], started: float) -> str:
    return (f"{counts['read']} candidates read, {counts['updated']} titles written, {counts['unchanged']} already right, "
            f"{counts['manual']} typed by staff (kept), {counts['skipped']} skipped, in {time.monotonic() - started:.1f} s")
