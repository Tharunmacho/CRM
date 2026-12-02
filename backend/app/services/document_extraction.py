"""Resumable document extraction with caller-owned durable checkpoints.

A provider job is polled for at most ocr_provider_wait_seconds (60 s) per invocation. A worker can
release its slot on ExtractionPending and revisit the same provider job later.

Order: the kinds of one document (résumé, passport, Aadhaar, the late part of a kind, the chunks of a long document) are
sent to Veris side by side, at most veris_parallel_jobs (default 4) at once, so a file takes about as long as its slowest
job. Only the pages of one passport go one after the other (veris_passport_pages_parallel), so that a second scan of the
data page can be found not needed. With veris_parallel_jobs = 1 a job that is still running holds the later ones back,
and a job that failed does not: the later kinds are still sent.

Logging: one logger, "crm.reading", one format. ``Reading [file abc12345] resume: sent pages 1-5 (502 KB)``, then one done
or failed line for that kind, then one summary line for the file. Never page text. Technical detail (the notes, the
prepared-file sizes, job acceptance) is at DEBUG. The state is saved at checkpoints only: the keys before any paid work,
the job ids once accepted, and the results as they settle. Nothing is saved on a poll.

Payload: before a job is sent its file is prepared locally (integrations/ocr/payload.py: rebuilt minimal, upright, bounded
pictures; blank and exactly repeated pages are left out and named in the coverage), and one logged line says what was sent. A
passport of several pages goes one page per job, the strongest first; once a page gave the number, birth date and name, a
further scan of the data page is not paid for. A job of several pages that is above the byte limit is split before it is sent,
and one the reader refuses as too heavy (a resource, limit or size code that cannot be retried) is sent again page by page
in the same pass; a job of one page that fails like that is terminal.

Degrading: when some kinds were read and another kind ended in a terminal failure (the reader said it cannot be
retried, the last automatic attempt was used, or its answer was unusable), the result carries what was read, is marked
needs_review and says which kind could not be read; the failed kind stays in the saved state so an explicit retry
reads only that kind again. When nothing usable was read the failure is raised as before.

Completeness: every chunk result is kept under its own idempotency key until all chunks are in, so one failed
chunk is retried alone; chunk results are merged without dropping or overwriting anything (integrations/ocr/merge.py);
and a coverage record states which pages were sent, which were not and why, and which Veris fields reached the
candidate and the form and which did not.
"""

from __future__ import annotations

from collections import deque
from collections.abc import Callable
import contextvars
from copy import deepcopy
from dataclasses import dataclass, field
import functools
import hashlib
import json
import logging
import queue
import re
import threading
import time

from pydantic import ValidationError
from veriis import FileDescriptor, VerisOCR, VerisOCRError
from veriis.models import AadhaarResponse, PassportResponse, ResumeResponse

from app.integrations.ocr import client as ocr_client, reader_failures
from app.integrations.ocr.field_coverage import field_report, row_report
from app.integrations.ocr.classification import SUSPECT_REASON, PageClassification, identity_hint, passport_plan, suspected_identity_pages
from app.integrations.ocr.inspection import READING_FILE, InspectionError, inspect_document, restore_inspection
from app.integrations.ocr.inspection import _real_words as _real_word_count
from app.integrations.ocr.mapping import aadhaar_fields, passport_fields, resume_fields
from app.integrations.ocr.merge import merge_results
from app.integrations.ocr.payload import flatten, prepare_job, rotations_from, unsendable
from app.integrations.ocr.person_split import page_identity, incompatible
from app.integrations.ocr.identity_version import PERSON_DETECTION_VERSION


# Only a page that is itself the candidate's résumé, passport or Aadhaar says who the candidate is. A contract, a reference letter,
# a work permit or a certificate names employers, signatories and officials ("Name: ..." of the establishment), and a passport-like
# number that is not the candidate's; counting those stopped a real 24-page file as "different candidate identities".
_IDENTITY_KINDS = ("resume", "passport", "aadhaar")


def _identity_evidence(pages) -> list[dict]:
    return [page_identity(page.text) for page in pages if page.status == "read" and page.document_type in _IDENTITY_KINDS]
from app.integrations.ocr.page_coverage import physical_passport_payload, source_page_positions


log = logging.getLogger("crm.reading")
# The short id of the file being read (first characters of its hash), for the log lines of this reading.
_FILE = READING_FILE
PIPELINE_VERSION = "local-pages-v2"  # v2: jobs are sent as prepared files, so v1 keys (other bytes) must not be reused
INSPECTION_VERSION = "candidate-bundle-page-evidence-v3"
_MODELS = {"resume": ResumeResponse, "passport": PassportResponse, "aadhaar": AadhaarResponse}
_PENDING = {"queued", "running"}
# The wall clock a job's age is measured with (stored, so it survives a worker restart); replaceable in tests.
_wall: Callable[[], float] = time.time
# Local page text kept for pages Veris never sees, per page, so nothing a person might need is thrown away.
_HELD_TEXT_LIMIT = 50_000


class ExtractionPending(Exception):
    def __init__(self, job_id: str, kind: str):
        self.job_id = job_id
        self.kind = kind
        super().__init__(f"The {kind} extraction is still processing.")


class ExtractionDeferred(ExtractionPending):
    """Provider capacity is temporarily full; this is not a document failure."""

    def __init__(self, kind: str, retry_seconds: float, job_id: str | None = None):
        super().__init__(job_id or "", kind)
        self.retry_seconds = max(2.0, min(3600.0, retry_seconds))
        self.reason = reader_failures.custom("reader_busy", "the reader's queue is full or asked us to wait")
        self.args = ("The reader is busy (too many requests): retrying. Your file is saved and will be tried automatically when capacity is available.",)


class ExtractionOverdue(ExtractionPending):
    """An accepted provider job is slow, so poll it later without a new upload."""

    def __init__(self, job_id: str, kind: str):
        super().__init__(job_id, kind)
        self.retry_seconds = 30.0
        self.reason = reader_failures.custom("reader_slow", "the accepted job has not finished within the usual time")
        self.args = ("The reader is taking longer than usual. Its accepted job is saved and will be checked again.",)


class ExtractionFailure(Exception):
    """An actionable failure without provider URLs, credentials or document text.

    ``reason`` (see integrations/ocr/reader_failures.py) says precisely what went wrong when the reader was the cause;
    ``permanent`` says that trying again cannot help (the worker then stops its automatic attempts)."""

    reason: dict | None = None
    permanent: bool = False

    def __init__(self, *args, reason: dict | None = None):
        super().__init__(*args)
        self.reason = reason
        self.permanent = reader_failures.is_permanent(reason)


class UnreadableDocument(ExtractionFailure):
    """This file itself cannot be read (damaged, protected, unsupported): retrying the
    same bytes cannot help, unlike a provider outage or a missing server tool."""


def _unreadable(exc: InspectionError) -> ExtractionFailure:
    return ExtractionFailure(str(exc)) if exc.retryable else UnreadableDocument(str(exc))


_CACHED_SPLIT_WARNING = "Different candidate identities were found. Open Review people and pages before saving."
_UPLOAD_SPLIT_WARNING = "This document contains different candidate identities. Open Review people and pages before saving any candidate."


def checked_person_output(data, output, state, settings):
    """Recheck legacy/cached results locally without discarding paid checkpoints."""
    if state.get("person_detection_version") != PERSON_DETECTION_VERSION:
        try:
            inspected = inspect_document(data, tesseract_cmd=getattr(settings, "tesseract_cmd", None), languages=getattr(settings, "ocr_languages", "eng"),
                max_pages=getattr(settings, "ocr_max_pages", 300), page_timeout=getattr(settings, "ocr_page_timeout_seconds", 20),
                document_timeout=getattr(settings, "ocr_document_timeout_seconds", 600))
        except InspectionError as exc:
            raise _unreadable(exc) from None
        evidence = _identity_evidence(inspected.pages)
        state["person_detection_version"] = PERSON_DETECTION_VERSION
        state["person_identities"] = evidence
        state["splitSuggested"] = any(item["mixed"] for item in evidence) or any(
            incompatible(left, right) for index, left in enumerate(evidence) for right in evidence[index + 1:])
    if state.get("splitSuggested"):
        return {**output, "status": "needs_review", "splitSuggested": True, "extractions": {},
            "warnings": list(dict.fromkeys([*output.get("warnings", []), _CACHED_SPLIT_WARNING]))}
    if output.get("splitSuggested") and state.get("splitSuggested") is False:
        obsolete = (_UPLOAD_SPLIT_WARNING, _CACHED_SPLIT_WARNING)
        if "warnings" in state:
            state["warnings"] = [warning for warning in state["warnings"] if warning not in obsolete]
        return {**output, "splitSuggested": False,
                "warnings": [warning for warning in output.get("warnings", []) if warning not in obsolete]}
    return output


def _persist(state: dict, save: Callable[[dict], None]) -> None:
    try:
        save(deepcopy(state))
    except Exception:
        raise ExtractionFailure("We could not save the progress of reading this document. Try again in a few minutes.") from None


def _request_key(source_hash: str, kind: str, selected: list[int], generation: int = 0) -> str:
    value = f"{PIPELINE_VERSION}:{kind}:{source_hash}:{','.join(map(str, selected))}"
    if generation:
        value += f":retry:{generation}"
    return "crm-" + hashlib.sha256(value.encode()).hexdigest()


def request_extraction_retry(state: dict, *, automatic: bool = False) -> list[str]:
    """Retain terminal failures before another budgeted or explicit attempt.

    The worker may call with ``automatic=True`` only when its durable retry
    budget has attempts remaining. A paid but incomplete/invalid result needs
    an explicit operator retry; pending or unknown jobs always retain their ID.
    A local deadline cannot establish that an accepted job failed: legacy
    ``timed_out`` records with an ID resume polling that same job.
    A document read as several chunks restarts only the chunks that failed: the others keep their paid results.
    """
    restarted = []
    for kind, record in list(state.get("provider_jobs", {}).items()):
        if kind not in state["provider_jobs"]:
            continue  # its late part was cleared together with the kind
        if record.get("chunks"):
            if _restart_chunks(state, kind, record, automatic):
                restarted.append(kind)
            continue
        if _resume_accepted_timeout(record):
            restarted.append(kind)
            continue
        failed = record.get("status") in {"failed", "timed_out"}
        invalid = record.get("status") == "succeeded" and (
            record.get("coverage_status") == "needs_review" or record.get("validation_status") == "failed"
        )
        # An answer we could not use gets ONE automatic new reading (a fresh key, so one more job is paid for); a second
        # unusable answer for the same kind waits for a person.
        earlier = state.get("provider_job_history", {}).get(kind, [])
        once_more = (invalid and automatic and record.get("validation_status") == "failed"
                     and not any(old.get("validation_status") == "failed" for old in earlier))
        if not (failed or (invalid and not automatic) or once_more):
            continue
        state.setdefault("provider_job_history", {}).setdefault(kind, []).append(deepcopy(record))
        generations = state.setdefault("provider_generations", {})
        generations[kind] = generations.get(kind, 0) + 1
        del state["provider_jobs"][kind]
        # Other parts have their own durable identity/results. Retrying this part
        # never discards accepted late work; _split_parts rejoins every saved part.
        if kind == "passport" and record.get("status") == "failed":
            # Which pages the reader failed on (numbers only): the next attempt reads fewer of them (see _narrowed).
            tried = sorted(record["selected_pages"])
            state.setdefault("passport_plan", {}).setdefault("tried", []).append(tried)
        restarted.append(kind)
    return restarted


def _narrowed(plan: dict) -> list[int] | None:
    """The single passport page the next attempt is narrowed to after failed ones: the strongest page not yet read alone
    (valid machine-readable zone first, then the best remaining candidate, a duplicate scan last). None when nothing
    failed, or no page is left to narrow to (the whole selection is then sent again under a new key)."""
    ranked = plan.get("ranked") or []
    tried = plan.get("tried") or []
    if not tried or len(ranked) < 2:
        return None
    alone = {pages[0] for pages in tried if len(pages) == 1}
    return next(([page] for page in ranked if page not in alone), None)


def _plan_passport(state: dict, inspected, fresh: bool) -> tuple[list[int], bool]:
    """(pages of the passport job, narrowed after a failure). Empty pages: no page has passport evidence of its own, so
    the caller keeps every passport page. The plan is saved in the state (page numbers only) so that a restored
    inspection, which holds no text, and the failed attempts stay the same on every visit."""
    stored = state.get("passport_plan") or {}
    if fresh or "ranked" not in stored:
        numbers = set(inspected.passport_pages)
        rows = [(p.page_number, p.text, p.inherited, p.confidence) for p in inspected.pages if p.page_number in numbers]
        found = passport_plan(rows)
        gone = {item["page"] for item in state.get("passport_skipped") or []}  # pages already found not needed stay out
        stored = {"pages": [page for page in found.pages if page not in gone] if found else [],
                  "ranked": found.ranked if found else [],
                  "duplicates": found.duplicates if found else [], "tried": list(stored.get("tried") or []),
                  # The pages that are a data page (a second scan of one need not be paid for once the first was read).
                  "data_pages": [number for number, text, _inherited, _confidence in rows if _is_data_page(text)]}
        state["passport_plan"] = stored
    narrowed = _narrowed(stored)
    return (narrowed or list(stored["pages"])), narrowed is not None


def _is_data_page(text: str | None) -> bool:
    """Whether a passport page is the personal-details page (machine-readable zone, or the printed surname and date of
    birth), as opposed to the address or observations page. Evidence only; the text itself is never kept."""
    if not text:
        return False
    try:
        from app.integrations.ocr import validators
        if validators.find_mrz(text):
            return True
    except Exception:
        pass
    low = text.lower()
    return "date of birth" in low and ("surname" in low or "given name" in low)


def _passport_data_pages(state: dict, inspected) -> set[int]:
    plan = state.get("passport_plan") or {}
    if "data_pages" in plan:
        return set(plan["data_pages"])
    pages = getattr(_for("passport", inspected), "pages", None) or []  # a restored or chosen inspection holds no text
    return {page.page_number for page in pages if _is_data_page(getattr(page, "text", ""))}


def _usable_passport(payload) -> bool:
    """A passport result that already holds the number, the birth date and a name."""
    mrz = payload.get("mrz") if isinstance(payload, dict) and isinstance(payload.get("mrz"), dict) else {}
    return bool(mrz.get("passport_number") and mrz.get("date_of_birth") and (mrz.get("surname") or mrz.get("given_names")))


def _usable_passport_page(state: dict) -> int | None:
    """The page whose job already gave the number, birth date and name (the first such page), if any."""
    for kind, record in (state.get("provider_jobs") or {}).items():
        if _mode(kind) != "passport":
            continue
        first = lambda rec: (rec.get("selected_pages") or [0])[0]
        found = [(first(rec), rec.get("result")) for rec in record.get("chunks") or []]
        if "result" in record:  # the chunks were merged: the first page of the part stands for them
            found.append((first(record), record["result"]))
        for page, payload in found:
            if payload is not None and _usable_passport(payload):
                return page
    return None


def _skip_passport_page(state: dict, unit: _Unit, inspected) -> bool:
    """Do not pay for a further scan of the passport data page once another page gave the number, birth date and name.
    Only a page not yet sent is dropped: it leaves its job (and the kind's pages) and is recorded as not needed."""
    if _mode(unit.kind) != "passport" or len(unit.pages) != 1 or unit.record.get("job_id"):
        return False
    record = state["provider_jobs"].get(unit.kind) or {}
    chunks = record.get("chunks") or []
    page = unit.pages[0]
    if len(chunks) < 2 or not any(chunk is unit.record for chunk in chunks) or page not in _passport_data_pages(state, inspected):
        return False
    source = _usable_passport_page(state)
    if source is None or source == page:
        return False
    chunks[:] = [chunk for chunk in chunks if chunk is not unit.record]
    record["selected_pages"] = sorted(number for chunk in chunks for number in chunk["selected_pages"])
    place = {number: index for index, number in enumerate(record["selected_pages"], 1)}
    for index, chunk in enumerate(chunks):
        chunk["index"], chunk["positions"] = index, [place[number] for number in chunk["selected_pages"]]
    state.setdefault("passport_skipped", []).append({"page": page, "of": source})
    plan = state.get("passport_plan")
    if plan:
        plan["pages"] = [number for number in plan.get("pages") or [] if number != page]
    log.info("%s: page %d not needed, the details were already read from page %d", _step(unit), page, source)
    return True


def _without_skipped(state: dict, *selections: dict) -> None:
    """Take the passport pages found not needed out of the page lists (kind -> pages) that were planned before."""
    gone = {item["page"] for item in state.get("passport_skipped") or []}
    if not gone:
        return
    for selection in selections:
        for kind in list(selection):
            if _mode(kind) == "passport":
                selection[kind] = [page for page in selection[kind] if page not in gone]


def _resource_limited(rec: dict) -> bool:
    """The reader refused the job as too heavy (a resource or size limit) and said that trying it again cannot help."""
    reason = rec.get("provider_error") or {}
    code = str(reason.get("code") or "").lower()
    return reason.get("retryable", True) is False and any(word in code for word in ("resource", "limit", "too_large"))


def _split_unit(state: dict, unit: _Unit, source_hash) -> None:
    """Replace a job of several pages by one job per page (each page its own key; the results merge per kind as the chunks of
    a long document do, and a page already read is kept)."""
    record = state["provider_jobs"][unit.kind]
    digest = _for(_mode(unit.kind), source_hash)
    state.setdefault("provider_job_history", {}).setdefault(unit.kind, []).append(deepcopy(unit.record))
    positions = unit.record.get("positions") or list(range(1, len(unit.pages) + 1))
    singles = [{
        "index": 0, "selected_pages": [page], "positions": [position],
        "idempotency_key": _request_key(digest, unit.kind, [page], 0), "retry_generation": 0, "status": "submitting",
    } for page, position in zip(unit.pages, positions)]
    if record is unit.record:
        keep = {name: record[name] for name in ("idempotency_key", "selected_pages", "retry_generation") if name in record}
        record.clear()
        record.update(keep, status="submitting", chunks=singles)
    else:  # one chunk of a long document
        chunks = record["chunks"]
        where = next(index for index, chunk in enumerate(chunks) if chunk is unit.record)
        chunks[where:where + 1] = singles
        for name in ("result", "merge", "coverage_status", "validation_status", "error"):
            record.pop(name, None)
        record["status"] = "submitting"
    for index, chunk in enumerate(record["chunks"]):
        chunk["index"] = index


def _split_heavy(state: dict, units: list[_Unit], source_hash) -> bool:
    """A job of several pages that the reader refused as too heavy is sent again page by page. A job of one page cannot be
    made smaller: its failure stays terminal. Called once per pass; a split job cannot split again."""
    redone = False
    for unit in units:
        if not (unit.outcome == "failed" and len(unit.pages) > 1 and _resource_limited(unit.record)):
            continue
        log.warning("%s: the reader refused %d pages as too heavy (code=%s); sending them one page at a time",
                    _step(unit), len(unit.pages), _short((unit.record.get("provider_error") or {}).get("code")) or "none")
        _split_unit(state, unit, source_hash)
        redone = True
    return redone


def _split_oversize(state: dict, units: list[_Unit], source_hash, cap: int, passport_cap: int = 2_500_000) -> bool:
    """Preflight: a prepared job of several pages above the byte limit is split BEFORE it is sent, not after a failure."""
    redone = False
    for unit in units:
        limit = min(cap, passport_cap) if _mode(unit.kind) == "passport" else cap
        if unit.document is not None and len(unit.pages) > 1 and unit.size > limit:
            log.info("%s: %d pages are %d KB, above the %d KB limit of one job; sending them one page at a time",
                        _step(unit), len(unit.pages), unit.size // 1024, limit // 1024)
            _split_unit(state, unit, source_hash)
            redone = True
    return redone


def _gave_no_text(rec: dict) -> bool:
    """The reader's language model came back with nothing for the file ("resume_llm_unavailable: requires non-empty LLM
    transcription") and said that trying again cannot help: a picture of the same pages is read by another route."""
    reason = rec.get("provider_error") or {}
    text = f"{reason.get('code') or ''} {reason.get('message') or ''}".lower()
    return reason.get("retryable", True) is False and ("llm" in text or "transcription" in text)


def _flat_key(pages: list[int]) -> str:
    return "-".join(str(page) for page in pages)


def _flatten_heavy(state: dict, units: list[_Unit]) -> bool:
    """A job the reader refused as too heavy even on one page, or answered with no text at all, and that it says trying again cannot
    help, is sent once more with its pages drawn as pictures. Once per set of pages: a job already drawn that fails again stays a
    terminal failure (and then asks for the details by hand)."""
    done = state.setdefault("flattened", [])
    redone = False
    for unit in units:
        key = _flat_key(unit.pages)
        if unit.outcome != "failed" or key in done:
            continue
        if not ((len(unit.pages) == 1 and _resource_limited(unit.record)) or _gave_no_text(unit.record)):
            continue
        log.warning("%s: the reader could not read page%s %s as sent; sending %s once more drawn as a picture", _step(unit),
                    "" if len(unit.pages) == 1 else "s", key, "it" if len(unit.pages) == 1 else "them")
        done.append(key)
        record = state["provider_jobs"][unit.kind]
        state.setdefault("provider_job_history", {}).setdefault(unit.kind, []).append(deepcopy(unit.record))
        if record is unit.record:
            generations = state.setdefault("provider_generations", {})
            generations[unit.kind] = generations.get(unit.kind, 0) + 1
            del state["provider_jobs"][unit.kind]
        else:  # one chunk of a long document
            keep = {name: unit.record[name] for name in ("index", "selected_pages", "positions") if name in unit.record}
            generation = unit.record.get("retry_generation", 0) + 1
            unit.record.clear()
            unit.record.update(keep, retry_generation=generation, status="submitting")
            for name in ("result", "merge", "coverage_status", "validation_status", "error"):
                record.pop(name, None)
            record["status"] = "submitting"
        redone = True
    return redone


def _prepared_job(unit: _Unit, content: bytes, rotations: dict, *, settings, flat: bool = False) -> bytes:
    """The file of one job as sent (see integrations/ocr/payload.py), with the one log line of safe numbers."""
    pages = sorted(set(unit.pages))
    turns = [int(rotations.get(str(page), rotations.get(page, 0)) or 0) for page in pages]
    if flat:
        drawn = flatten(content, turns)
        if drawn is not None:
            return drawn
    prepared = prepare_job(content, turns, max_bytes=int(_setting(settings, "veris_prepare_target_bytes", 3_000_000)))
    if prepared.fallback:
        return content
    log.debug("%s: prepared %d page%s, %d KB (was %d KB), rotation fixed on %d page%s",
             _step(unit), prepared.pages, "" if prepared.pages == 1 else "s", max(1, (len(prepared.content) + 1023) // 1024),
             max(1, (prepared.original_bytes + 1023) // 1024), prepared.rotated, "" if prepared.rotated == 1 else "s")
    return prepared.content


def _payload_drops(state: dict, inspected, selected_by_kind: dict, fresh: bool) -> dict[int, str]:
    """Pages that carry nothing to send (blank) or repeat an earlier page exactly: decided once from the original (and
    kept in the state so every visit plans the same pages), left out of the page lists, and named in the coverage."""
    stored = state.get("payload_drops")
    if stored is None or fresh:
        roles: dict[int, list[str]] = {}
        for kind, pages in selected_by_kind.items():
            for page in pages:
                roles.setdefault(page, []).append(kind)
        source = getattr(inspected, "_pdf", None)
        pages = getattr(inspected, "pages", None)
        found: dict[int, str] = {}
        if source and pages and roles:
            unread = {page.page_number for page in pages if page.status == "unread" and page.page_number in roles}
            found = unsendable(source, {page: tuple(kinds) for page, kinds in roles.items()}, unread, getattr(inspected, "_lock", None))
        stored = {str(page): reason for page, reason in found.items()}
        state["payload_drops"] = stored
    drops = {int(page): reason for page, reason in stored.items()}
    for kind in list(selected_by_kind):
        selected_by_kind[kind] = [page for page in selected_by_kind[kind] if page not in drops]
    return drops


def _resubmit_duplicates(state: dict, units: list[_Unit]) -> bool:
    """A job the reader reported as a duplicate of an earlier one (same key) that is already failed would only fail the
    same way again: restart it under a new key (next retry generation). Called once per pass, so it never loops."""
    redone = False
    for unit in units:
        if not ((unit.outcome == "failed" and unit.record.get("duplicate"))
                or (unit.outcome == "error" and unit.record.get("key_conflict"))):
            continue
        record = state["provider_jobs"][unit.kind]
        state.setdefault("provider_job_history", {}).setdefault(unit.kind, []).append(deepcopy(unit.record))
        log.info("%s: the reader already had this upload key (%s); sending it again under a new key", _step(unit),
                 "that job had failed" if unit.outcome == "failed" else "its result expired or it was used for other file contents")
        if record is unit.record:
            generations = state.setdefault("provider_generations", {})
            generations[unit.kind] = generations.get(unit.kind, 0) + 1
            del state["provider_jobs"][unit.kind]
        else:  # one chunk of a long document
            keep = {name: unit.record[name] for name in ("index", "selected_pages", "positions") if name in unit.record}
            generation = unit.record.get("retry_generation", 0) + 1
            unit.record.clear()
            unit.record.update(keep, retry_generation=generation, status="submitting")
            for name in ("result", "merge", "coverage_status", "validation_status", "error"):
                record.pop(name, None)
            record["status"] = "submitting"
        redone = True
    return redone


def _chunk_bad(chunk: dict, automatic: bool) -> bool:
    if chunk.get("status") in {"failed", "timed_out"}:
        return True
    return not automatic and (chunk.get("coverage_status") == "needs_review" or chunk.get("validation_status") == "failed")


def _resume_accepted_timeout(record: dict) -> bool:
    if record.get("status") != "timed_out" or not record.get("job_id") or "result" in record:
        return False
    record["status"] = record.get("last_provider_status") if record.get("last_provider_status") in _PENDING else "queued"
    record.setdefault("overdue_since", _wall())
    record["timeout_recovery_pending"] = True
    record.pop("error", None)
    return True


def _restart_chunks(state: dict, kind: str, record: dict, automatic: bool) -> bool:
    chunks = record["chunks"]
    resumed = [_resume_accepted_timeout(chunk) for chunk in chunks]
    bad = [chunk for chunk in chunks if _chunk_bad(chunk, automatic)]
    merged_invalid = (
        record.get("status") == "succeeded" and not automatic
        and (record.get("coverage_status") == "needs_review" or record.get("validation_status") == "failed")
    )
    if not bad and merged_invalid:
        bad = list(chunks)  # a merged result that cannot be used: every part is read again
    if not bad:
        return any(resumed)
    history = state.setdefault("provider_job_history", {}).setdefault(kind, [])
    for chunk in bad:
        history.append(deepcopy(chunk))
        generation = chunk.get("retry_generation", 0) + 1
        keep = {name: chunk[name] for name in ("index", "selected_pages", "positions") if name in chunk}
        chunk.clear()
        chunk.update(keep, retry_generation=generation, status="submitting")
    for name in ("result", "merge", "coverage_status", "validation_status", "error"):
        record.pop(name, None)
    record["status"] = "submitting"
    return True


# ---------------------------------------------------------------------------- provider jobs


def _mode(kind: str) -> str:
    """The Veris mode of a job key: "resume" for both "resume" and "resume+" (pages found after the first dispatch)."""
    return kind.rstrip("+")


def _setting(settings, name: str, default):
    value = getattr(settings, name, default)
    return default if value is None else value


def _new_record(kind: str, selected: list[int], source_hash: str, generation: int, settings,
                order: list[int] | None = None) -> dict:
    """The durable intent for one kind: one provider job, or one per chunk of a long document.

    A passport of up to ``veris_passport_together_pages`` pages (the data page and the back page) is ONE job: each page alone gives
    only part of the fields, and the reader sees how they belong together. A longer passport is one job per page, the strongest
    page first (``order``: the plan's ranking), because the reader's passport mode fails on heavy multi-page PDFs and because a
    second scan of the data page may not be needed. A pair that is too heavy to send together is split page by page before it is
    sent (see ``_split_oversize``) or when the reader refuses it (``_split_heavy``)."""
    overlap = _setting(settings, "veris_chunk_overlap_pages", 1) if _mode(kind) == "resume" else 0
    if (_mode(kind) == "passport" and 1 < len(selected) <= int(_setting(settings, "veris_passport_together_pages", 2))
            and _setting(settings, "veris_passport_one_page", True)):
        plan = [list(selected)]
    elif _mode(kind) == "passport" and len(selected) > 1 and _setting(settings, "veris_passport_one_page", True):
        ranked = [page for page in order or [] if page in selected]
        plan = [[page] for page in [*ranked, *(page for page in selected if page not in ranked)]]
    else:
        plan = ocr_client.plan_chunks(selected, _setting(settings, "veris_chunk_pages", 20), overlap)
    record = {
        "idempotency_key": _request_key(source_hash, kind, selected, generation), "selected_pages": list(selected),
        "status": "submitting", "retry_generation": generation,
    }
    if len(plan) > 1:
        position = {page: index for index, page in enumerate(selected, 1)}
        record["chunks"] = [{
            "index": index, "selected_pages": list(pages), "positions": [position[p] for p in pages],
            "idempotency_key": _request_key(source_hash, kind, pages, 0), "retry_generation": 0, "status": "submitting",
        } for index, pages in enumerate(plan)]
    return record


@dataclass(eq=False)
class _Unit:
    """One provider job: a whole kind, or one chunk of it."""
    kind: str
    record: dict           # the dict in `state` that holds this job's fields
    pages: list[int]
    key: str
    document: FileDescriptor | None = None
    outcome: str = ""      # "", "ok", "pending", "failed", "timed_out", "unusable", "error"
    label: str = ""
    size: int = 0          # bytes of the document sent (for the log)
    tag: str = field(default_factory=_FILE.get)  # the file's short id, for the log lines (also read in pool threads)


def _units_of(kind: str, record: dict, source_hash: str) -> list[_Unit]:
    chunks = record.get("chunks")
    if not chunks:
        return [_Unit(kind, record, record["selected_pages"], record["idempotency_key"])]
    units = []
    for chunk in chunks:
        if not chunk.get("idempotency_key"):
            chunk["idempotency_key"] = _request_key(source_hash, kind, chunk["selected_pages"], chunk.get("retry_generation", 0))
        units.append(_Unit(kind, chunk, chunk["selected_pages"], chunk["idempotency_key"],
                           label=f" (part {chunk['index'] + 1} of {len(chunks)})"))
    return units


def _failure_text(unit: _Unit) -> str:
    reason = unit.record.get("provider_error") or {}
    code = f" (reader code: {reason['code']})" if reason.get("code") else ""
    wait = "Try again in a minute" if reason.get("retryable") else "Try again later"
    said = reader_failures.safe_text(reason.get("message"), 120).rstrip(". ")
    why = f", the reader said: {said}" if said else ""   # the reader's own sentence, so the real reason is on the screen
    return f"We could not read the {_mode(unit.kind)} pages{unit.label}{code}{why}. {wait}, or enter the details by hand."


_ORDER = ("resume", "passport", "aadhaar")


def _order(kind: str) -> tuple[int, bool]:
    """Send order: résumé, passport, Aadhaar; a kind's late part ("passport+") right after it."""
    mode = _mode(kind)
    return (_ORDER.index(mode) if mode in _ORDER else len(_ORDER), kind.endswith("+"))


def _who(tag: str | None = None) -> str:
    """The start of every reading log line: "Reading [file abc12345]"."""
    tag = _FILE.get() if tag is None else tag
    return f"Reading [file {tag}]" if tag else "Reading"


def _step(unit: _Unit) -> str:
    """The line prefix of one job: "Reading [file abc12345] passport (later pages)"."""
    return f"{_who(unit.tag)} {_mode(unit.kind)}{' (later pages)' if unit.kind.endswith('+') else ''}{unit.label}"


def _retry_note(unit: _Unit) -> Callable[[Exception, float], None]:
    def note(exc: Exception, pause: float) -> None:
        why = {"VerisOCRRateLimitError": "the reader asked us to slow down", "VerisOCRServerError": "the reader had a temporary fault",
               "VerisOCRConnectionError": "the connection dropped", "VerisOCRTimeoutError": "the reader was slow to answer"}
        log.info("%s: %s; will retry in %.0fs", _step(unit), why.get(type(exc).__name__, "a temporary problem"), pause)
    return note


def _short(value) -> str:
    return re.sub(r"[^A-Za-z0-9_.:-]", "", str(value or ""))[:40]


def _job_label(job_id) -> str:
    """The short form of a job id for a log line ("job_01HZX4K9..." -> "01HZX4K9")."""
    return re.sub(r"^job[_-]", "", _short(job_id))[:8]


def provider_codes(state: dict) -> str:
    """The reader's own short failure codes in a saved state ("passport=code"), for a log line. Never any message or text."""
    found = []
    for kind, record in (state.get("provider_jobs") or {}).items():
        for rec in record.get("chunks") or [record]:
            code = _short((rec.get("provider_error") or {}).get("code"))
            if code and rec.get("status") == "failed":
                found.append(f"{kind}={code}")
    return ", ".join(found) or "none"


def _terminal(rec: dict, status: str, final: bool) -> bool:
    """A failure that trying the same job again will not fix: the reader said it cannot be retried, or the last
    automatic attempt has been used."""
    return final or (status in ("failed", "error") and (rec.get("provider_error") or {}).get("retryable", True) is False)


def _reason_for(state: dict, kind: str) -> dict | None:
    """The reader failure recorded on a kind's job (or on its first failed chunk)."""
    record = (state.get("provider_jobs") or {}).get(kind) or {}
    for part in [record, *(record.get("chunks") or [])]:
        if part.get("reader_failure"):
            return part["reader_failure"]
    return None


def _first_failure(state: dict, failures: dict) -> ExtractionFailure:
    """Nothing usable was read: the first failure is raised with its precise reason (and stops automatic attempts when permanent)."""
    kind, message = next(iter(failures.items()))
    return ExtractionFailure(message, reason=_reason_for(state, kind))


def _passport_gaps(state: dict, fields) -> list[str]:
    """Notices for what the local reading verified in the passport's coded lines (its own check digits agreed) but the
    reader's answer left out. The form already holds the local value (see apply_local_patterns); the notice makes a
    person look at it instead of it passing silently."""
    local = (state.get("local_patterns") or {}).get("passport") or {}
    gaps = []
    for flag, attribute, label in (("number_ok", "passport_no", "passport number"),):   # the number is what identifies; dates differ too often to flag
        if local.get(flag) and not getattr(fields, attribute, None):
            gaps.append(reader_failures.message(reader_failures.missing_field(label))
                        + " The value read from the passport's coded lines on this computer was used (source: local passport zone). Check it.")
    return gaps


def _failed_notice(kind: str, reason: dict | None = None) -> str:
    name = _KIND_NAMES.get(_mode(kind), _mode(kind))
    notice = f"The {name} pages could not be read. Enter the {name} details by hand, or ask for the document to be read again."
    if reason:  # the real reason, so nobody has to guess (never any document text)
        notice += " Why: " + reader_failures.message(reason)
    return notice


def _check_cached(kind: str, selected: list[int], record: dict, source_hash: str, generation: int,
                  failures: dict | None = None, final: bool = False) -> list[_Unit]:
    """The units of a kind that already has a record; raises for a record that cannot be continued
    (with ``failures``, a terminal failure is recorded there instead and the kind has no work)."""
    if record.get("selected_pages") != selected:
        raise ExtractionFailure("The pages chosen for this document have changed. Check the saved results before trying again.")
    expected = _request_key(source_hash, kind, selected, generation)
    if not record.get("chunks") and record.get("idempotency_key") != expected:
        if record.get("job_id") or "result" in record:
            raise ExtractionFailure("The pages chosen for this document have changed. Check the saved results before trying again.")
        record["idempotency_key"] = expected  # never accepted by the reader (an older key format): nothing to conflict with
        record.pop("key_conflict", None)
    units = _units_of(kind, record, source_hash)
    if "result" in record:
        return []  # the whole kind (merged, for chunks) is already paid for
    for unit in units:
        rec = unit.record
        _resume_accepted_timeout(rec)
        if rec.get("status") in {"failed", "timed_out"}:
            message = _failure_text(unit) if rec["status"] == "failed" else (
                f"Reading the {_mode(unit.kind)} pages{unit.label} took too long. It can be tried again.")
            if failures is not None and _terminal(rec, rec["status"], final):
                failures[kind] = message
                return []
            raise ExtractionFailure(message, reason=rec.get("reader_failure"))
        if rec.get("status") == "succeeded" and "result" not in rec:
            raise ExtractionFailure("The saved result for this document has gone missing. Check the document, then try again.")
    return [unit for unit in units if "result" not in unit.record]


def _drive(unit: _Unit, settings, events: queue.Queue, abort: threading.Event) -> None:
    """Runs in a pool thread and only talks to Veris: submit (same key on every retry), then poll with the adaptive
    schedule. Everything that touches the saved state is done by the coordinating thread."""
    try:
        with VerisOCR(
            base_url=settings.veris_ocr_base_url, api_key=settings.veris_ocr_api_key,
            timeout=30.0, max_retries=0,
        ) as provider:
            job_id = unit.record.get("job_id")
            if not job_id:
                accepted = ocr_client.retrying(lambda: provider.jobs.submit(
                    unit.document, mode=_mode(unit.kind), idempotency_key=unit.key), on_retry=_retry_note(unit), defer_capacity=True)
                ack = threading.Event()
                events.put(("submitted", unit, accepted, ack))
                ack.wait()
                if abort.is_set():
                    return
                job_id = accepted.job_id
            # Most files finish within seconds. Waiting here avoids a full release, a retry delay
            # and a worker wake-up for every status check; a slower job is still handed back.
            job = ocr_client.settle(
                lambda: ocr_client.retrying(lambda: provider.jobs.get(job_id), extra=ocr_client.READ_ERRORS,
                                            on_retry=_retry_note(unit), defer_capacity=True),
                budget=max(0.0, _setting(settings, "ocr_provider_wait_seconds", 0.0)),
            )
        events.put(("job", unit, job, None))
    except (VerisOCRError, ValidationError) as exc:
        events.put(("error", unit, exc, None))
    except BaseException as exc:  # an unexpected fault must reach the caller, not die in a thread
        events.put(("crash", unit, exc, None))


def _apply_job(unit: _Unit, job) -> bool:
    """Record what a polled job reported. Returns True when the saved state changed."""
    rec = unit.record
    recovered_timeout = rec.pop("timeout_recovery_pending", False)
    before = (rec.get("status"), rec.get("error"), rec.get("validation_status"), "result" in rec, rec.get("provider_error"), rec.get("overdue_since"))
    rec.pop("capacity_retry_at", None)
    if any((rec.get("provider_error") or {}).get(flag) for flag in ("capacity", "transport")):
        rec.pop("provider_error", None)
        rec.pop("reader_failure", None)
    rec["status"] = job.status
    if job.status in _PENDING:
        unit.outcome = "pending"
        rec["last_provider_status"] = job.status
        age = _wall() - rec.setdefault("submitted_at", _wall())
        if age > ocr_client.provider_deadline(len(unit.pages)):
            # This is a local waiting budget, not a terminal provider outcome.
            # Losing the accepted ID here would duplicate paid work on retry.
            rec.setdefault("overdue_since", _wall())
    elif job.status == "failed":
        rec["error"] = "The document reader could not read this file."
        # The reader's own reason (a short code and sentence it wrote, never page content) is kept so a failure can be named.
        reason = getattr(job, "error", None)
        if reason is not None:
            rec["provider_error"] = {
                "code": str(getattr(reason, "code", ""))[:80],
                "message": " ".join(str(getattr(reason, "message", "")).split())[:200],
                "retryable": bool(getattr(reason, "retryable", False)),
            }
        rec["reader_failure"] = reader_failures.from_job(
            status="failed", code=getattr(reason, "code", None), message=getattr(reason, "message", None),
            retryable=bool(getattr(reason, "retryable", False)) if reason is not None else None)
        unit.outcome = "failed"
    elif job.status == "succeeded" and isinstance(job.result, dict):
        rec["result"] = deepcopy(job.result)
        rec.pop("reader_failure", None)
        unit.outcome = "ok"
    else:
        if job.status == "succeeded":
            rec["validation_status"] = "failed"
        rec["reader_failure"] = reader_failures.from_job(status=job.status, result_is_dict=isinstance(job.result, dict))
        unit.outcome = "unusable"
    return recovered_timeout or before != (rec.get("status"), rec.get("error"), rec.get("validation_status"), "result" in rec, rec.get("provider_error"), rec.get("overdue_since"))


def _log_outcome(unit: _Unit) -> None:
    """The one done / failed line of a job (a job still running says so once per visit; the next visit says done)."""
    rec, name = unit.record, _step(unit)
    took = max(0.0, _wall() - rec.get("submitted_at", _wall()))
    job = _job_label(rec.get("job_id"))
    where = f" (job {job}{', the reader already had it' if rec.get('duplicate') else ''})" if job else ""
    if unit.outcome == "ok":
        log.info("%s: done in %.1fs%s", name, took, where)
    elif unit.outcome == "failed":
        reason = rec.get("provider_error") or {}
        code = _short(reason.get("code"))
        retry = "it can be tried again" if reason.get("retryable") else "it will not be retried automatically"
        log.warning("%s: failed after %.1fs%s: the reader said %s; %s", name, took, where, f"'{code}'" if code else "it could not read the file", retry)
    elif unit.outcome == "pending":
        log.info("%s: still running after %.1fs%s; will check again shortly", name, took, where)
    elif unit.outcome == "timed_out":
        log.warning("%s: no answer after %.1fs%s; gave up waiting, it can be tried again", name, took, where)
    else:
        log.warning("%s: the reader's answer could not be used; check the document and try again", name)


def _run_jobs(units: list[_Unit], *, state: dict, save, settings, on_kind_done=None, skip=None) -> bool:
    """Drive every unit that still needs the provider, at most veris_parallel_jobs at once. The job ids are saved once
    all submissions in flight are accepted; the caller saves the results (the returned flag says they changed).
    ``on_kind_done(kind)`` is called as soon as every job of a kind has its result, while other kinds are still being
    read; when it reports a change and other jobs are still running, that kind's result is saved at once, so a
    partial result is visible as each kind completes.
    ``skip(unit)`` may call a job off before it is sent (a passport page that is not needed any more). The pages of one
    passport go one at a time even when several jobs run side by side, so that a page can be found not needed
    (veris_passport_pages_parallel sends them together); a passport page does not hold back the other kinds, nor the
    late part of the passport (pages found after the first dispatch)."""
    if not units:
        return False
    left: dict[str, int] = {}
    for unit in units:
        left[unit.kind] = left.get(unit.kind, 0) + 1
    parallel = max(1, int(_setting(settings, "veris_parallel_jobs", 4)))
    passport_together = bool(_setting(settings, "veris_passport_pages_parallel", False))
    events: queue.Queue = queue.Queue()
    abort = threading.Event()
    waiting: list[threading.Event] = []
    presubmit: set[int] = set()
    queued, active = deque(units), {}
    crash: BaseException | None = None
    dirty = False
    finished: list[str] = []
    # One at a time, a job still running holds the later ones back (they follow when it is done); a failed one does not.
    held = False
    held_passport: set[str] = set()  # kinds whose passport page is still running: that kind's later pages wait for it

    def may_start(unit: _Unit) -> bool:
        if _mode(unit.kind) != "passport" or passport_together:
            return True
        return unit.kind not in held_passport and not any(a.kind == unit.kind for a in active.values())

    def start() -> None:
        nonlocal dirty, held
        while queued and not held and len(active) < parallel:
            unit = next((item for item in queued if may_start(item)), None)
            if unit is None:
                break
            queued.remove(unit)
            if unit.record.get("capacity_retry_at", 0) > _wall():
                # Early dispatch and the final page pass may revisit the same
                # record during one invocation. Respect the saved provider wait.
                unit.outcome, held = "deferred", True
                continue
            if skip is not None and skip(unit):
                unit.outcome, dirty = "skipped", True
                left[unit.kind] -= 1
                if left[unit.kind] == 0:
                    finished.append(unit.kind)
                continue
            active[id(unit)] = unit
            if not unit.record.get("job_id"):
                presubmit.add(id(unit))
                log.info("%s: sent pages %s (%d KB)", _step(unit), _ranges(unit.pages), max(1, (unit.size + 1023) // 1024))
            else:
                log.info("%s: checking the job sent earlier (%s)", _step(unit), _job_label(unit.record["job_id"]))
            threading.Thread(target=_drive, args=(unit, settings, events, abort), daemon=True).start()

    try:
        start()
        while active:
            batch = [events.get()]
            while True:
                try:
                    batch.append(events.get_nowait())
                except queue.Empty:
                    break
            for name, unit, payload, ack in batch:
                if name == "submitted":
                    presubmit.discard(id(unit))
                    duplicate = bool(getattr(payload, "duplicate", False))  # the reader already had a job under this key
                    unit.record.update(job_id=payload.job_id, status=payload.status, submitted_at=_wall(), duplicate=duplicate)
                    unit.record.pop("capacity_retry_at", None)
                    if any((unit.record.get("provider_error") or {}).get(flag) for flag in ("capacity", "transport")):
                        unit.record.pop("provider_error", None)
                        unit.record.pop("reader_failure", None)
                    log.debug("%s: job accepted %s duplicate=%s", _step(unit), _job_label(payload.job_id), duplicate)
                    waiting.append(ack)
                    dirty = True
                    continue
                presubmit.discard(id(unit))
                active.pop(id(unit), None)
                if name == "job":
                    dirty = _apply_job(unit, payload) or dirty
                    _log_outcome(unit)
                    held = held or (unit.outcome == "pending" and parallel == 1)
                    if unit.outcome == "pending" and _mode(unit.kind) == "passport":
                        held_passport.add(unit.kind)
                    if unit.outcome == "ok":
                        left[unit.kind] -= 1
                        if left[unit.kind] == 0:
                            finished.append(unit.kind)
                elif name == "error":
                    unit.outcome = "error"
                    status = getattr(payload, "status", None)
                    delay = ocr_client.capacity_retry_after(payload)
                    if delay is not None:
                        unit.outcome = "deferred"
                        unit.record["capacity_retry_at"] = _wall() + delay
                        unit.record["provider_error"] = {
                            "code": str(getattr(payload, "code", None) or "provider_busy")[:80],
                            "http_status": status, "retryable": True, "capacity": True,
                        }
                        unit.record["reader_failure"] = reader_failures.classify(payload)
                        dirty, held = True, True
                        log.info("%s: reader capacity is full; saved work will resume in %.0fs", _step(unit), delay)
                        continue
                    reason = reader_failures.classify(payload)
                    unit.record["provider_error"] = {
                        "code": _short(getattr(payload, "code", None) or type(payload).__name__),
                        "http_status": status, "transport": True,
                        "retryable": reason["retriable"],
                    }
                    unit.record["reader_failure"] = reason
                    dirty = True
                    expired = status == 410 or reason.get("errorClass") == "reader_result_expired"
                    if status == 409 or expired:  # the key was used before with other contents, or its earlier job's result is gone
                        unit.record["key_conflict"] = True
                    if expired:
                        # The reader answers a re-sent upload key with the earlier job, whose stored result has expired: sending the
                        # same pages under the same key can never succeed. They go again under a new key (see _resubmit_duplicates).
                        log.info("%s: the reader no longer holds the result of the earlier job for this upload key (it expired); will send the pages again under a new key", _step(unit))
                    elif status == 409:
                        log.info("%s: the reader already had this upload key with other contents; will send it again under a new key", _step(unit))
                    else:
                        log.warning("%s: the reader could not be reached or sent an answer we could not use (%s%s); will retry later",
                                    _step(unit), f"http {status}" if status else type(payload).__name__,
                                    f", code {str(getattr(payload, 'code', None))[:60]}" if getattr(payload, "code", None) else "")
                else:
                    unit.outcome, crash = "error", crash or payload
            if waiting and not presubmit:
                # The remote jobs are now recoverable even if the worker exits before its first status request.
                _persist(state, save)
                dirty = False
                for ack in waiting:
                    ack.set()
                waiting.clear()
            while finished:
                done = finished.pop(0)
                if on_kind_done is not None and on_kind_done(done):
                    dirty = True
                    if active or queued:
                        _persist(state, save)
                        dirty = False
            start()
    except BaseException:
        abort.set()
        for ack in waiting:
            ack.set()
        raise
    for unit in queued:
        log.info("%s: not sent yet; it follows when the earlier job is done", _step(unit))
    if crash is not None:
        raise crash
    return dirty


def _chunk_covered(response, expected: int) -> bool:
    kind = "passport" if isinstance(response, PassportResponse) else "other"
    return source_page_positions(kind, response, expected) is not None


def _merge_kind(kind: str, record: dict, state: dict, save) -> dict | None:
    """Merge a chunked kind once every chunk has its result. None when a chunk did not cover its pages."""
    chunks = record["chunks"]
    parts: list[tuple[list[int], dict]] = []
    covered = True
    for chunk in chunks:
        payload = chunk["result"]
        try:
            response = _MODELS[_mode(kind)].model_validate(payload)
        except ValidationError as invalid:
            reason = reader_failures.unusable(invalid)
            chunk["validation_status"], chunk["reader_failure"] = "failed", reason
            record["status"] = "succeeded"
            _persist(state, save)
            raise ExtractionFailure(
                f"The saved {kind} result could not be used. " + reader_failures.message(reason), reason=reason,
            ) from None
        if _chunk_covered(response, len(chunk["selected_pages"])):
            chunk["coverage_status"] = "complete"
        else:
            chunk["coverage_status"] = "needs_review"
            covered = False
        # A passport provider can split one physical sheet into two logical
        # views. Group those views only for the cross-chunk page numbering;
        # the accepted job's exact raw payload remains in its checkpoint.
        merge_payload = physical_passport_payload(payload, response, len(chunk["selected_pages"])) if _mode(kind) == "passport" else payload
        if merge_payload is not payload:
            chunk["provider_page_sources"] = [chunk["selected_pages"][0]] * len(response.pages)
        parts.append((chunk["positions"], merge_payload))
    record["status"] = "succeeded"
    if not covered:
        record["coverage_status"] = "needs_review"
        # An answer that is missing a page (a passport back page that came back without text, a résumé page the reader left
        # empty) still holds what the other pages gave: it is merged and used, flagged for review, never thrown away.
        # Only an answer in which nothing at all was found is given up.
        if not any(_found(_mode(kind), chunk["result"]) for chunk in chunks):
            return None
    merged, conflicts, notes = merge_results(_mode(kind), parts)
    record["result"] = merged
    record["merge"] = {
        "chunks": len(chunks), "chunk_pages": [c["selected_pages"] for c in chunks],
        "request_ids": [p.get("request_id") for _, p in parts if p.get("request_id")],
        "conflicts": conflicts, "notes": notes,
    }
    for chunk in chunks:
        # Split-view chunks retain their exact provider payload as well; so does every chunk of an answer that did not cover its
        # pages, so that an explicit retry reads the chunk that came back short again and keeps the paid work of the others.
        if covered and not chunk.get("provider_page_sources"):
            chunk.pop("result", None)
    return merged


def other_pages(inspection: dict, extractions: dict | None = None) -> list[int]:
    """The pages of a read file that belong to none of the three kinds: pages the local reading found text on but could not
    recognise (unknown), pages it recognised as some other document (other), and pages it could not read at all (so that a person
    can open them from Other documents). Blank pages are not documents and are left out. A page a kind was read from is never in it."""
    taken = {number for kind in ("resume", "passport", "aadhaar") for number in (inspection or {}).get(kind + "_pages") or []}
    taken.update(number for extraction in (extractions or {}).values() for number in (extraction or {}).get("selected_pages") or [])
    found: list[int] = []
    for page in (inspection or {}).get("pages") or []:
        number = page.get("page_number") if isinstance(page, dict) else None
        if type(number) is not int or number in taken:
            continue
        status, kind = page.get("status"), page.get("document_type")
        if (status == "read" and kind in ("other", "unknown")) or status == "unread":
            found.append(number)
    return sorted(set(found))


_UNSET = object()


def _fetch_all(
    selected_by_kind: dict[str, list[int]], inspected, *, state: dict, save, settings, source_hash,
    unsaved: bool = False, ready=None, failures: dict | None = None, final: bool = False,
) -> dict[str, dict | None]:
    """Provider result of every kind, with the kinds (and the chunks of a long document) sent side by side.

    ``inspected``/``source_hash`` may be per kind (``_Each``). A kind whose chunks did not cover their pages comes back
    as None. Raises ExtractionFailure for a failed job and ExtractionPending when a job is still running.

    With ``failures`` (a dict the caller owns) a kind whose job ended in a terminal failure (see _terminal; ``final`` is
    the last automatic attempt) is left out of the result and named there with its message instead of raising; a
    failure that a new attempt may still fix raises as before."""
    saved = not unsaved

    def checkpoint() -> None:
        nonlocal saved
        _persist(state, save)
        saved = True

    try:
        return _fetch(selected_by_kind, inspected, state=state, save=save, settings=settings,
                      source_hash=source_hash, checkpoint=checkpoint, ready=ready, failures=failures, final=final)
    finally:
        if not saved:
            try:
                checkpoint()  # the local inspection must outlive a failure that happens before the first save
            except ExtractionFailure:
                pass


def _fetch(selected_by_kind, inspected, *, state, save, settings, source_hash, checkpoint, ready=None,
           failures: dict | None = None, final: bool = False, resubmitted: bool = False) -> dict:
    jobs = state.setdefault("provider_jobs", {})
    generations = state.get("provider_generations", {})
    kinds = sorted((kind for kind, selected in selected_by_kind.items() if selected), key=_order)
    units: dict[str, list[_Unit]] = {}
    work: list[_Unit] = []
    fresh: dict[str, dict] = {}
    for kind in kinds:
        selected, digest = selected_by_kind[kind], _for(_mode(kind), source_hash)
        generation = generations.get(kind, 0)
        if kind in jobs:
            work.extend(_check_cached(kind, selected, jobs[kind], digest, generation, failures, final))
        else:
            fresh[kind] = _new_record(kind, selected, digest, generation, settings,
                                      order=(state.get("passport_plan") or {}).get("ranked"))
            work.extend(_units_of(kind, fresh[kind], digest))
    if work and not (settings.veris_ocr_base_url and settings.veris_ocr_api_key):
        raise ExtractionFailure("Document reading is not set up on this server yet. Ask your system administrator to finish the setup.")
    kinds = [kind for kind in kinds if kind not in (failures or {})]  # an earlier terminal failure is not read again here
    if fresh:
        # Persist the keys before any paid work. Lost acceptance responses can
        # safely retry the same payload/key rather than create another job.
        jobs.update(fresh)
        checkpoint()
    for kind in kinds:
        digest = _for(_mode(kind), source_hash)
        units[kind] = _units_of(kind, jobs[kind], digest)
    work = [unit for kind in kinds for unit in units[kind] if "result" not in unit.record and "result" not in jobs[kind]]
    rotations = state.get("page_rotations") or {}
    for unit in work:
        if not unit.record.get("job_id"):
            content = _for(_mode(unit.kind), inspected).pdf_for_pages(unit.pages, allow_unresolved=True)
            content = _prepared_job(unit, content, rotations, settings=settings,
                                    flat=_flat_key(unit.pages) in (state.get("flattened") or ()))
            unit.document = FileDescriptor(content, filename=f"{_mode(unit.kind)}.pdf", content_type="application/pdf")
            unit.size = len(content)
    if _split_oversize(state, work, source_hash, int(_setting(settings, "veris_job_max_bytes", 8_000_000)),
                       int(_setting(settings, "veris_passport_job_max_bytes", 2_500_000))):
        checkpoint()
        return _fetch(selected_by_kind, inspected, state=state, save=save, settings=settings, source_hash=source_hash,
                      checkpoint=checkpoint, ready=ready, failures=failures, final=final,
                      resubmitted=resubmitted)
    def kind_done(kind: str) -> bool:
        record = jobs[kind]
        if ready is None:
            return False
        if record.get("chunks") and "result" not in record:
            if not all("result" in chunk for chunk in record["chunks"]):
                return False
            try:
                payload = _merge_kind(kind, record, state, save)
            except ExtractionFailure:
                return False
        else:
            payload = record.get("result")
        return payload is not None and bool(ready(kind, deepcopy(payload)))

    # A kind whose jobs were all finished on an earlier pass (or earlier in this one) is shown at once too.
    in_work = {unit.kind for unit in work}
    early_done = [kind for kind in kinds if kind not in in_work and kind_done(kind)]
    dirty = _run_jobs(work, state=state, save=save, settings=settings, on_kind_done=kind_done,
                      skip=lambda unit: _skip_passport_page(state, unit, inspected)) or bool(early_done)
    if _split_heavy(state, work, source_hash):
        # A job of several pages was refused as too heavy: its pages go again one by one in this same pass, before any
        # degrading. The paid results of this pass are kept; a page that fails alone is terminal as before.
        checkpoint()
        return _fetch(selected_by_kind, inspected, state=state, save=save, settings=settings, source_hash=source_hash,
                      checkpoint=checkpoint, ready=ready, failures=failures, final=final, resubmitted=resubmitted)
    if _flatten_heavy(state, work):
        checkpoint()   # the paid results of this pass are kept; the page goes again, drawn as a picture
        return _fetch(selected_by_kind, inspected, state=state, save=save, settings=settings, source_hash=source_hash,
                      checkpoint=checkpoint, ready=ready, failures=failures, final=final, resubmitted=resubmitted)
    if not resubmitted and _resubmit_duplicates(state, work):
        checkpoint()  # the paid results of this pass are kept; the restarted jobs are met again with their new keys
        return _fetch(selected_by_kind, inspected, state=state, save=save, settings=settings, source_hash=source_hash,
                      checkpoint=checkpoint, ready=ready, failures=failures, final=final, resubmitted=True)

    failure: str | None = None
    failure_reason: dict | None = None
    pending: ExtractionPending | None = None
    deferred: ExtractionDeferred | None = None
    for kind in kinds:
        for unit in units[kind]:
            message = {
                "failed": lambda: _failure_text(unit),
                "timed_out": lambda: f"Reading the {_mode(unit.kind)} pages{unit.label} took too long. It can be tried again.",
                "error": lambda: reader_failures.message(unit.record.get("reader_failure") or reader_failures.custom("internal_error")),
                "unusable": lambda: reader_failures.message(unit.record.get("reader_failure") or reader_failures.from_job(status=None)),
            }.get(unit.outcome)
            if message is not None:
                if failures is not None and (unit.outcome == "unusable" or _terminal(unit.record, unit.outcome, final)):
                    failures.setdefault(kind, message())
                elif failure is None:
                    failure = message()
                    failure_reason = unit.record.get("reader_failure")
            elif unit.outcome == "pending":
                waiting = (ExtractionOverdue(unit.record["job_id"], kind) if unit.record.get("overdue_since")
                           else ExtractionPending(unit.record["job_id"], kind))
                if pending is None or getattr(waiting, "retry_seconds", 2) < getattr(pending, "retry_seconds", 2):
                    pending = waiting
            elif unit.outcome == "deferred":
                delay = max(2.0, unit.record.get("capacity_retry_at", _wall() + 30) - _wall())
                if deferred is None or delay > deferred.retry_seconds:
                    deferred = ExtractionDeferred(kind, delay, unit.record.get("job_id"))
    if failure or pending or deferred:
        if dirty:
            checkpoint()  # the paid responses of the jobs that did finish are kept
        if failure:
            raise ExtractionFailure(failure, reason=failure_reason)
        raise deferred or pending
    results: dict[str, dict | None] = {}
    for kind in kinds:
        if kind in (failures or {}):
            continue
        record = jobs[kind]
        if record.get("chunks") and "result" not in record:
            results[kind] = _merge_kind(kind, record, state, save)
            dirty = True
        else:
            results[kind] = deepcopy(record["result"]) if "result" in record else None
    if dirty:
        # The paid responses (merged, for a long document) are saved before any mapping or candidate write.
        checkpoint()
    return results


class _Each(dict):
    """A value per kind (the pages a reviewer chose are separate files with their own hash and report)."""


def _for(kind: str, value):
    return value[_mode(kind)] if isinstance(value, _Each) else value


def _provider_result(
    kind: str, selected: list[int], inspected, *, state: dict,
    save: Callable[[dict], None], settings, source_hash: str,
) -> dict | None:
    """The provider result of one kind (see _fetch_all)."""
    return _fetch_all({kind: selected}, inspected, state=state, save=save, settings=settings, source_hash=source_hash)[kind]


# ---------------------------------------------------------------------------- coverage


def _page_notes(report: dict, sent: set[int], reasons: dict[int, str] | None = None, hinted: frozenset | set = frozenset()) -> list[dict]:
    """The pages of the file that no job was sent, with the reason (``reasons``: a given reason for a page that was
    identified as a document page but deliberately held back)."""
    out = []
    for page in report.get("pages") or []:
        number = page.get("page_number")
        if number in sent:
            continue
        status, kind = page.get("status"), page.get("document_type")
        if (reasons or {}).get(number):
            reason, blocking = reasons[number], False  # deliberately held back (not needed, blank, duplicate)
        elif status == "unread":
            reason, blocking = page.get("reason") or "The page could not be read.", True
        elif status == "read" and kind == "unknown" and number in hinted:
            # It reads like an identity document (and was not shown to the reader): a person must look at it.
            reason, blocking = "The page was read but could not be identified as a résumé, passport or Aadhaar page.", True
        elif status == "read" and kind == "unknown":
            # Read (text was found) but not recognised: nothing to be alarmed about, it goes to Other documents.
            reason, blocking = "The page was read but not recognised as a résumé, passport or Aadhaar page; it is filed under Other documents.", False
        elif status == "blank":
            reason, blocking = "The page is blank.", False
        else:
            reason, blocking = "Not a résumé, passport or Aadhaar page; it stays in the stored original.", False
        out.append({"page": number, "reason": reason, "blocking": blocking})
    return out


def _ranges(pages: list[int]) -> str:
    """[1, 2, 3, 5] -> "1-3, 5"."""
    out, pages = [], sorted(set(pages))
    index = 0
    while index < len(pages):
        end = index
        while end + 1 < len(pages) and pages[end + 1] == pages[end] + 1:
            end += 1
        out.append(str(pages[index]) if end == index else f"{pages[index]}-{pages[end]}")
        index = end + 1
    return ", ".join(out)


_KIND_NAMES = {"resume": "resume", "passport": "passport", "aadhaar": "Aadhaar"}


def _local_patterns(kind: str, text: str) -> dict:
    """What the local reading of a kind's pages says (identifiers only, never the text), for cross-checking Veris.
    Provided by integrations/ocr/validators.py when it is installed; without it nothing is cross-checked."""
    try:
        from app.integrations.ocr import validators
        reader = getattr(validators, "local_patterns", None)
        return dict(reader(kind, text) or {}) if reader else {}
    except Exception:
        return {}


def _cross_check(kind: str, patterns: dict, payload: dict) -> dict:
    """{"verified": [field names the two readings agree on], "conflicts": [field names they disagree on]}.
    Values are never returned, so they cannot reach a log or a message."""
    if not patterns:
        return {}
    try:
        from app.integrations.ocr import validators
        found = validators.cross_check(patterns, payload)
    except Exception:
        return {}
    found = found if isinstance(found, dict) else {}
    names = lambda key: [str(item if not isinstance(item, dict) else item.get("field", "")) for item in found.get(key) or found.get(key.rstrip("s")) or []]
    return {"verified": names("agreements"), "conflicts": names("conflicts")}


def _coverage(report: dict, selected_by_kind: dict, extractions: dict, *, settings, chosen: bool = False,
              probes: dict | None = None, review: list[str] | None = None,
              page_reasons: dict[int, str] | None = None, hinted: set[int] | frozenset = frozenset(),
              best_effort: list[int] | None = None) -> tuple[dict, list[str], list[str]]:
    """The account of what was sent and what became of every Veris field, and the reasons (if any) to review."""
    sent = sorted({page for pages in selected_by_kind.values() for page in pages})
    not_sent = [] if chosen else _page_notes(report, set(sent), page_reasons, hinted)
    issues: list[str] = list(review or [])  # a kind that could not be read is a reason to review
    notes: list[str] = []  # recorded with the coverage; they do not hold the extraction back
    shown: list[str] = []  # the notes worth a line in the result's warnings
    unmapped: list[dict] = []
    kinds: dict[str, dict] = {}
    unknown = 0
    for kind, extraction in extractions.items():
        part = extraction["coverage"]
        kinds[kind] = {"pages_sent": part["pages_sent"], "chunks": part["chunks"], "provider_pages": part["provider_pages"],
                       "fields": {name: part["fields"][name] for name in ("received", "mapped", "technical", "unknown")},
                       "left_out": part["rows"], "conflicts": len(part["conflicts"])}
        unmapped.extend({"kind": kind, **group} for group in part["fields"]["unmapped"])
        unknown += part["fields"]["unknown"]
        check = part.get("crossCheck") or {}
        if check:
            kinds[kind]["crossCheck"] = check
        if check.get("conflicts"):
            issues.append(
                f"The {_KIND_NAMES.get(kind, kind)} read locally and by the document reader disagree on "
                f"{', '.join(check['conflicts'])}. Compare them with the original before relying on either."
            )
        if part["conflicts"]:
            names = ", ".join(dict.fromkeys(c["field"] for c in part["conflicts"]))
            issues.append(f"Different parts of the {kind} gave different values for {names}. The first was kept; check them against the original.")
        for row in part["rows"]:
            issues.append(f"{row['left_out']} of {row['received']} {row['what']} in the {kind} do not fit the form. They are saved with the document; read them there.")
    strict = bool(_setting(settings, "veris_unmapped_needs_review", False))
    if unknown:
        text = ("The document reader returned details this app has not seen before. They are saved with the document "
                "and listed under Not on the form.")
        (issues if strict else notes).append(text)
        if not strict:
            shown.append(text)
    elif unmapped and strict:
        issues.append(f"{sum(g['count'] for g in unmapped)} details the document reader found have no place on the form. They are listed under Not on the form.")
    elif unmapped:
        notes.append("Some details the document reader found have no place on the form. They are listed under Not on the form.")
    probed = {kind: list(pages) for kind, pages in (probes or {}).items() if pages}
    ignored = [p["page"] for p in not_sent if not p["blocking"]]
    unresolved = [p["page"] for p in not_sent if p["blocking"]]
    read = [f"{_KIND_NAMES.get(kind, kind)} page{'s' if len(pages) > 1 else ''} {_ranges(pages)}"
            for kind, pages in selected_by_kind.items() if pages and kind in extractions]
    summary = "Read: " + (", ".join(read) if read else "nothing")
    if ignored:
        summary += f"; {len(ignored)} page{'s' if len(ignored) > 1 else ''} ignored ({_ranges(ignored)})"
    if unresolved:
        summary += f"; {len(unresolved)} page{'s' if len(unresolved) > 1 else ''} could not be identified ({_ranges(unresolved)})"
    summary += "."
    record = {
        "summary": summary,
        "pages": {"total": report.get("page_count"), "sent": sent, "not_sent": not_sent,
                  "ignored": ignored, "unresolved": unresolved,
                  # Pages the local check could not identify, sent to a mode as candidates; the reader decides.
                  "probed": probed,
                  # Pages that are none of the three kinds (application form, letters, cards, unidentified pages), read along
                  # with the résumé so that nothing on them is lost; what they gave never replaces a value of the identified pages.
                  "best_effort": sorted(set(best_effort or []))},
        "kinds": kinds, "unmapped": unmapped, "issues": issues, "notes": notes, "failed": list(review or []),
        "complete": not issues and not any(p["blocking"] for p in not_sent),
    }
    return record, issues, shown


# ---------------------------------------------------------------------------- run


def _finish(state: dict, save: Callable[[dict], None], report: dict, extractions: dict,
            status: str, warnings: list[str], reason: str | None = None, coverage: dict | None = None) -> dict:
    result = {
        "inspection": report, "extractions": extractions,
        "status": status, "warnings": list(dict.fromkeys(warnings)),
        "splitSuggested": bool(state.get("splitSuggested")),
    }
    if reason:
        result["reason"] = reason
    if coverage is not None:
        result["coverage"] = coverage
        state["coverage"] = deepcopy(coverage)
    state.update(
        extractions=deepcopy(extractions), extraction_status=status,
        warnings=list(result["warnings"]),
    )
    _persist(state, save)
    return result


def _run_kinds(selected_by_kind, inspected, report, source_hash, *, state, save, settings, designations,
               unsaved: bool = False, finalize: bool = True, classified: dict | None = None,
               degrade: bool = False, final_attempt: bool = False, keep_local_files: bool = False,
               extra_pages: dict[str, list[int]] | None = None):
    """Send each kind's pages to Veris (resuming checkpointed jobs), validate coverage and map
    the fields. Returns (extractions, warnings, every_kind_covered, reasons_to_review).

    With ``degrade``, a kind that ended in a terminal provider failure does not fail the file while another kind was
    read: it is named in the reasons to review (and the warnings) and the others are mapped. Nothing read at all
    still raises unless the caller can file the locally identified pages for review. ``final_attempt`` says no automatic attempt is left.

    ``extra_pages`` (kind -> pages that are not the kind's own, read best effort along with it; see ``_extra_read_pages``) are
    sent as their own part: the dict is updated to the pages that were read.

    With ``finalize`` the state is saved once at the end; a caller that saves right after (``_finish``) passes False."""
    extractions: dict = {}
    warnings: list[str] = []
    review: list[str] = []
    covered = True
    # Pages found after a kind was first sent (the reading went on while its first pages were already with Veris) are
    # sent as a late part ("resume+") and merged with the first part; pages already sent stay sent.
    _without_skipped(state, selected_by_kind, classified or {})
    extras = extra_pages if extra_pages is not None else {}
    parts, final = _split_parts(selected_by_kind, state, extras)
    selected_by_kind.update(final)
    kinds = [kind for kind, selected in final.items() if selected]
    # The parts that only hold pages read best effort (see _extra_read_pages): a part of those never takes the identified
    # pages' result down with it, and where the two disagree the identified pages' value is the one kept.
    extra_keys = {key for key, pages in parts.items() if extras.get(_mode(key)) and set(pages) <= set(extras[_mode(key)])}

    def ready(kind, payload) -> bool:
        """A kind whose jobs are all in: its fields are put in the saved state now, before the other kinds finish."""
        if kind.endswith("+") or any(key != kind and _mode(key) == kind and key not in extra_keys for key in parts):
            return False
        try:
            response = _MODELS[kind].model_validate(payload)
        except ValidationError:
            return False
        if not _chunk_covered(response, len(parts.get(kind) or selected_by_kind[kind])):
            return False
        try:
            fields, _notices = _map_fields(kind, response, designations)
        except Exception:
            return False  # the final pass maps it again, after the paid result is saved, and reports the fault
        state.setdefault("partial_extractions", {})[kind] = {
            "selected_pages": list((classified or {}).get(kind, selected_by_kind[kind])),
            "fields": fields.model_dump(by_alias=False, exclude_none=True, mode="json"),
        }
        return True

    failures: dict[str, str] | None = {} if degrade else None
    payloads = _fetch_all(
        parts, inspected, state=state, save=save, settings=settings,
        source_hash=source_hash, unsaved=unsaved, ready=ready, failures=failures, final=final_attempt,
    )
    # A passport page found not needed during this pass (see _skip_passport_page) is no longer a page of the kind.
    _without_skipped(state, selected_by_kind, final, parts, classified or {})
    gone_extra = {key for key in failures or {} if key in extra_keys}
    lost = {_mode(key) for key in failures or {} if key not in gone_extra}
    for kind in {_mode(key) for key in gone_extra}:
        pages = sorted(page for key in gone_extra if _mode(key) == kind for page in parts[key])
        left = [key for key in parts if _mode(key) == kind and key not in gone_extra]
        for key in gone_extra:
            parts.pop(key, None)
        extras[kind] = [page for page in extras.get(kind, []) if page not in pages]
        selected_by_kind[kind] = [page for page in selected_by_kind[kind] if page not in pages]
        final[kind] = selected_by_kind[kind]
        note = (f"Pages {_ranges(pages)} are not {_KIND_NAMES.get(kind, kind)} pages; the document reader could not read them, so "
                "nothing from them was used. Check them in the stored original.")
        warnings.append(note)
        review.append(note)
        covered = False
        if not left:
            lost.add(kind)
    if lost:
        if not keep_local_files and not any(payload is not None for key, payload in payloads.items() if _mode(key) not in lost):
            raise _first_failure(state, failures)  # nothing usable was read: the failure is not hidden
        for kind in sorted(lost, key=_order):
            review.append(_failed_notice(kind, next((_reason_for(state, key) for key in failures if _mode(key) == kind), None)))
        warnings.extend(review)
        covered = False
        log.warning("%s: could not read the %s (reader codes: %s); what was read is kept and the file goes to review",
                    _who(), ", ".join(sorted(lost, key=_order)), provider_codes(state))
    late_merge: dict[str, dict] = {}
    first_parts = {kind: min((key for key in parts if _mode(key) == kind), key=len) for kind in kinds if kind not in lost}
    source_order: dict[str, list[int]] = {}  # kind -> the pages in the order the merged result numbers them (when it differs)
    for kind in kinds:
        keys = sorted((key for key in parts if _mode(key) == kind), key=len)
        if kind in lost:
            continue
        if len(keys) == 1:
            payloads[kind] = payloads.get(keys[0])
            continue
        if any(payloads.get(key) is None for key in keys):
            payloads[kind] = None
            continue
        # The identified pages come first, so that their values are the ones kept where a page read best effort disagrees.
        order = [page for page in final[kind] if page not in extras.get(kind, ())] + [page for page in final[kind] if page in extras.get(kind, ())]
        source_order[kind] = order
        place = {page: index for index, page in enumerate(order, 1)}
        pieces = []
        for key in keys:
            payload = payloads[key]
            if kind == "passport":
                payload = physical_passport_payload(payload, PassportResponse.model_validate(payload), len(parts[key]))
            pieces.append(([place[page] for page in parts[key]], payload))
        merged, conflicts, notes = merge_results(kind, pieces)
        late_merge[kind] = {"conflicts": conflicts, "notes": notes,
                            "chunk_pages": [parts[key] for key in keys[1:]],
                            "request_ids": [payloads[key].get("request_id") for key in keys if payloads[key].get("request_id")]}
        payloads[kind] = merged
    for kind in kinds:
        if kind in lost:
            continue
        selected = selected_by_kind[kind]
        record = state["provider_jobs"][first_parts[kind]]
        payload = payloads[kind]
        if payload is None:
            covered = False
            note = (f"The document reader returned nothing usable for the {_KIND_NAMES.get(kind, kind)} pages {_ranges(selected)}. "
                    "Check them in the stored original or enter the details by hand.")
            warnings.append(note)
            review.append(note)
            continue
        try:
            response = _MODELS[kind].model_validate(payload)
        except ValidationError as invalid:
            reason = reader_failures.unusable(invalid)
            record["validation_status"], record["reader_failure"] = "failed", reason
            _persist(state, save)
            raise ExtractionFailure(
                f"The saved {kind} result could not be used. " + reader_failures.message(reason), reason=reason,
            ) from None
        positions = source_page_positions(kind, response, len(selected))
        if positions is None:
            record["coverage_status"] = "needs_review"
            covered = False
            if kind == "passport" and _found("passport", payload):
                # What the reader did find is kept and filled in; the page it gave nothing for is named for a person to check.
                note = ("The passport reader sent back nothing for some passport pages, so only part of the passport was read. "
                        "The details it found were kept; check the rest against the original passport.")
                warnings.append(note)
                review.append(note)
                positions = [min(index, len(selected)) for index in range(1, len(response.pages) + 1)]
            elif _found(kind, payload):
                # The reader answered, but not for every page it was sent (a page came back empty or the page numbers do not
                # match). What it did find is kept and applied, never thrown away; the pages are named for a person to check.
                note = (f"The document reader answered for only part of the {_KIND_NAMES.get(kind, kind)} pages {_ranges(selected)} "
                        "(some pages came back empty). The details it found were kept; check the rest against those pages of the original.")
                warnings.append(note)
                review.append(note)
                positions = [number if type(number) is int and 1 <= number <= len(selected) else min(index, len(selected))
                             for index, number in enumerate((page.page_number for page in response.pages), 1)]
            else:
                note = (f"The document reader returned nothing usable for the {_KIND_NAMES.get(kind, kind)} pages {_ranges(selected)}. "
                        "Check them in the stored original or enter the details by hand.")
                warnings.append(note)
                review.append(note)
                continue
        else:
            record["coverage_status"] = "complete"
        fields, notices = _map_fields(kind, response, designations)
        warnings.extend(notices)
        if kind == "passport":
            for gap in _passport_gaps(state, fields):
                warnings.append(gap)
                review.append(gap)
        merge = deepcopy(record.get("merge")) if record.get("merge") else None
        if kind in late_merge:
            extra = late_merge[kind]
            merge = merge or {"chunks": 1, "chunk_pages": [parts[first_parts[kind]]], "request_ids": [], "conflicts": [], "notes": []}
            merge["chunks"] += len(extra["chunk_pages"])
            merge["chunk_pages"] = [*merge["chunk_pages"], *extra["chunk_pages"]]
            merge["request_ids"] = [*merge["request_ids"], *extra["request_ids"]]
            merge["conflicts"] = [*merge["conflicts"], *extra["conflicts"]]
            merge["notes"] = [*merge["notes"], *extra["notes"]]
        if merge:
            warnings.extend(merge["notes"])
        # The stored document is exactly what Veris returned: the checkpointed job
        # result (merged, for a long document), never the validated model. Provenance travels beside it, and
        # selected_pages[page_number - 1] maps a provider page to the original file.
        source_report = _for(kind, report)
        extractions[kind] = {
            "fields": fields.model_dump(by_alias=False, exclude_none=True, mode="json"),
            "raw": deepcopy(payload),
            "source": {
                "local_inspection": {**source_report, "selected_pages": list(selected)},
                "source_sha256": _for(kind, source_hash), "selected_pages": list(selected),
                "provider_page_sources": [source_order.get(kind, selected)[position - 1] for position in positions],
            },
            # The pages the local check identified; ``source`` names every page sent (candidates included).
            "selected_pages": list((classified or {}).get(kind, selected)),
            "coverage": {
                "pages_sent": list(selected), "provider_pages": len(response.pages),
                "chunks": (merge["chunks"] if merge else 1),
                "fields": field_report(kind, payload), "rows": row_report(kind, payload),
                "conflicts": list(merge["conflicts"]) if merge else [],
            },
        }
        if merge:
            extractions[kind]["merge"] = {k: merge[k] for k in ("chunks", "chunk_pages", "request_ids", "notes")}
    state.pop("partial_extractions", None)
    state["extractions"] = deepcopy(extractions)
    if finalize:
        _persist(state, save)
    return extractions, warnings, covered, review


def _split_parts(selected_by_kind: dict, state: dict, extras: dict | None = None) -> tuple[dict, dict]:
    """Keep every saved provider intent unchanged; newly found pages get a new late part.

    ``extras`` (kind -> pages read best effort, see ``_extra_read_pages``): on the first dispatch of a kind they are not sent in
    the kind's own job but in a late part of their own, so that a failure or a poor answer for them cannot take the identified
    pages' result down, and the identified pages' answer comes first when the two are merged.

    Reinspection may add or remove a classification. Neither changes the bytes/pages of an
    already submitted primary or late job. All saved parts remain in the final page account.
    """
    jobs = state.get("provider_jobs", {})
    parts: dict[str, list[int]] = {}
    final: dict[str, list[int]] = {}
    for kind, selected in selected_by_kind.items():
        keys = sorted((key for key in jobs if _mode(key) == kind and jobs[key].get("selected_pages")), key=len)
        sent = set()
        for key in keys:
            pages = list(jobs[key]["selected_pages"])
            if sent.intersection(pages):
                raise ExtractionFailure("Saved document page groups overlap. Check the saved results before trying again.")
            parts[key] = pages
            sent.update(pages)
        extra = sorted(set(selected) - sent)
        own = [page for page in extra if page not in (extras or {}).get(kind, ())]
        if not sent and own and len(own) < len(extra):
            parts[kind] = own
            sent.update(own)
            extra = [page for page in extra if page not in own]
        if extra:
            key = kind
            while key in parts:
                key += "+"
            parts[key] = extra
            sent.update(extra)
        if sent:
            final[kind] = sorted(sent)
    return parts, final



def _map_fields(kind: str, response, designations):
    if kind == "resume":
        return resume_fields(response, designations=designations or [])
    if kind == "passport":
        return passport_fields(response)
    return aadhaar_fields(response)


class _Chosen:
    """The pages a person already chose, as one PDF; a chunk of them is cut out of it."""

    def __init__(self, content: bytes):
        self.content = content

    def pdf_for_pages(self, selected, *, allow_unresolved=False):
        import pymupdf as fitz
        with fitz.open(stream=self.content, filetype="pdf") as source:
            if list(selected) == list(range(1, source.page_count + 1)):
                return self.content
            with fitz.open() as part:
                for number in sorted(set(selected)):
                    part.insert_pdf(source, from_page=number - 1, to_page=number - 1)
                return part.tobytes(garbage=4, deflate=True, no_new_id=True)


def _reading_scope(identity: str):
    """Names the file in every log line of the reading that follows (and ends it): see ``_who``."""
    token = _FILE.set(identity[:8])
    return lambda: _FILE.reset(token)


def _summary(state: dict, result: dict, started: float) -> None:
    """The one summary line of a file, e.g. ``Reading [file abc12345]: finished in 29s - resume ok, passport ok, 2 notes``.
    The notes themselves (MRZ, check-digit and page remarks) are at DEBUG."""
    jobs = state.get("provider_jobs") or {}
    extractions = result.get("extractions") or {}
    parts = []
    for mode in _ORDER:
        records = [rec for kind, rec in jobs.items() if _mode(kind) == mode]
        if not records:
            continue
        failed = any(rec.get("status") in {"failed", "timed_out"} for rec in records)
        parts.append(f"{mode} {'ok' if mode in extractions else 'failed' if failed else 'not read'}")
    notes = len(result.get("warnings") or [])
    status = result.get("status")
    text = ", ".join(parts) or "nothing to send to the reader"
    text += f", {notes} note{'' if notes == 1 else 's'}" if notes else ""
    text += "" if status in {"complete", None} else f" ({str(status).replace('_', ' ')})"
    log.info("%s: finished in %.0fs - %s", _who(), time.monotonic() - started, text)
    if notes:
        log.debug("%s: notes: %s", _who(), " | ".join(result["warnings"]))


def extract_selected_pages(
    page_pdfs: dict[str, bytes], *, state: dict, save: Callable[[dict], None], settings,
    designations: list[str] | None = None,
) -> dict:
    """Extract pages a person already chose (kind -> PDF of exactly those pages), with the
    same provider jobs, idempotency keys, checkpoints and field mapping as a whole file.
    The kinds are sent side by side.
    """
    started = time.monotonic()
    end = _reading_scope(hashlib.sha256(b"".join(page_pdfs[kind] for kind in sorted(page_pdfs))).hexdigest())
    try:
        result = _extract_selected_pages(page_pdfs, state=state, save=save, settings=settings, designations=designations)
        _summary(state, result, started)
        return result
    except (ExtractionPending, ExtractionFailure) as exc:
        _stopped(exc, started)
        raise
    finally:
        end()


def _stopped(exc: Exception, started: float) -> None:
    """One line when a reading ends without an answer: why, and what happens next."""
    took = time.monotonic() - started
    if isinstance(exc, ExtractionPending):
        log.info("%s: paused after %.0fs, the %s job is still running; it is checked again later", _who(), took, _mode(exc.kind))
    else:
        log.warning("%s: stopped after %.0fs - %s", _who(), took, exc)


def _extract_selected_pages(
    page_pdfs: dict[str, bytes], *, state: dict, save: Callable[[dict], None], settings,
    designations: list[str] | None = None,
) -> dict:
    import pymupdf as fitz

    selected_by_kind: dict[str, list[int]] = {}
    sources, reports, hashes = _Each(), _Each(), _Each()
    for kind, content in page_pdfs.items():
        with fitz.open(stream=content, filetype="pdf") as document:
            count = document.page_count
        selected_by_kind[kind] = list(range(1, count + 1))
        sources[kind], hashes[kind] = _Chosen(content), hashlib.sha256(content).hexdigest()
        reports[kind] = {"source_format": "pdf", "page_count": count, "chosen_by_reviewer": True}
    extractions, warnings, covered, review = _run_kinds(
        selected_by_kind, sources, reports, hashes, state=state, save=save,
        settings=settings, designations=designations,
    )
    status = "complete" if covered else "needs_review"
    coverage = None
    if extractions:
        coverage, issues, shown = _coverage({"page_count": None, "pages": []}, selected_by_kind, extractions, settings=settings, chosen=True)
        warnings.extend([*issues, *shown])
        if issues:
            status = "needs_review"
    output = {"extractions": extractions, "status": status, "warnings": list(dict.fromkeys(warnings))}
    if coverage is not None:
        output["coverage"] = coverage
    return output


_PROBE_LIMIT = 40


def _early_selection(partial, provisional, again: list[int], plans: dict | None = None) -> dict[str, list[int]]:
    """After the first quick look: the pages already settled for each kind (not waiting for a second look)."""
    waiting = set(again)
    out: dict[str, list[int]] = {}
    for kind in ("resume", "passport", "aadhaar"):
        rows = [
            (page, verdict) for page, verdict in zip(partial.pages, provisional)
            if page.status == "read" and page.page_number not in waiting and (verdict.document_type == kind or kind in verdict.also)
        ]
        pages = [page.page_number for page, _ in rows]
        if kind == "passport" and pages:
            # The same rule as the final plan (see _plan_passport): neighbours with no passport details of their own are not sent.
            plan = passport_plan([(page.page_number, page.text, verdict.inherited, page.confidence) for page, verdict in rows])
            pages = plan.pages if plan else pages
            if plan and plans is not None:  # the ranking and data pages, so that the strongest page is sent first
                plans["passport"] = {"pages": list(plan.pages), "ranked": list(plan.ranked), "duplicates": list(plan.duplicates),
                                     "data_pages": [page.page_number for page, _ in rows if _is_data_page(page.text)]}
        if pages:
            out[kind] = pages
    return out


def _inspect_and_send_early(data: bytes, options: dict, *, state: dict, save, settings, source_hash: str, early: bool = True):
    """Inspect the document and, as soon as the quick first look has settled some pages, send those to Veris while the
    rest are still being read. Best effort: an early job that is slow or fails is met again, with the same keys, by the
    normal pass that follows the inspection (the idempotency keys are stored, so nothing is submitted twice)."""
    if not (getattr(settings, "veris_ocr_base_url", None) and getattr(settings, "veris_ocr_api_key", None)) \
            or not early or not _setting(settings, "veris_early_dispatch", True):
        return inspect_document(data, **options)
    events: queue.Queue = queue.Queue()

    def first_pass(partial, provisional, again) -> None:
        plans: dict = {}
        events.put(("early", (partial, _early_selection(partial, provisional, again, plans), plans)))

    def work() -> None:
        try:
            events.put(("done", inspect_document(data, **options, on_first_pass=first_pass)))
        except BaseException as exc:
            events.put(("error", exc))

    # The thread runs in a copy of this context, so its log lines carry the same file id.
    threading.Thread(target=contextvars.copy_context().run, args=(work,), daemon=True).start()
    while True:
        name, payload = events.get()
        if name == "early":
            partial, selection, plans = payload
            if (state.get("passport_plan") or {}).get("tried"):
                selection.pop("passport", None)  # the passport reading failed before: the normal pass narrows it
            elif "passport" in selection and "ranked" not in (state.get("passport_plan") or {}) and plans.get("passport"):
                state["passport_plan"] = {**plans["passport"], "tried": []}  # replaced by the final plan after the full read
            if any(selection.values()):
                try:
                    _fetch_all(selection, partial, state=state, save=save, settings=settings, source_hash=source_hash)
                except (ExtractionPending, ExtractionFailure):
                    pass
        elif name == "done":
            return payload
        else:
            raise payload


def _passport_reasons(state: dict, inspected, sent: set[int]) -> dict[int, str]:
    """Why a page taken for a passport was not sent (shown in the coverage)."""
    plan = state.get("passport_plan") or {}
    reasons = {}
    skipped = {item["page"]: item["of"] for item in state.get("passport_skipped") or []}
    for page in inspected.passport_pages:
        if page in sent:
            continue
        if page in skipped:
            reasons[page] = f"Not needed: details already read from page {skipped[page]}."
            continue
        twin = next((d["of"] for d in plan.get("duplicates") or [] if d["page"] == page), None)
        reasons[page] = (
            f"Duplicate of page {twin}; the copy with the better reading was sent." if twin else
            "Held back after the reader failed on these pages; the strongest page is read alone first." if page in (plan.get("pages") or []) else
            "Next to a passport page but with no passport details of its own; not sent.")
    return reasons


def _suspected_pages(inspected) -> dict[str, list[int]]:
    """The pages the local check could not classify but that carry cues of a passport or an Aadhaar page (see
    ``classification.suspected_identity_pages``): {kind: [page numbers]}, at most a few per kind, none when a confidently read page
    of the kind already covers it, none that are confidently some other document. Never raises: an aid, not a reason to fail."""
    try:
        pages = inspected.pages
        texts = [(page.text or "") if page.status == "read" else "" for page in pages]
        results = [
            PageClassification(page.document_type, float(getattr(page, "confidence", 0.0) or 0.0), getattr(page, "reason", "") or "",
                               tuple(getattr(page, "also", None) or ()), bool(getattr(page, "inherited", False)))
            if page.status == "read" else PageClassification("unknown", 0.0, "")
            for page in pages]
        found: dict[str, list[int]] = {}
        for suspicion in suspected_identity_pages(texts, results):
            found.setdefault(suspicion.kind, []).append(pages[suspicion.page - 1].page_number)
        return found
    except Exception:
        return {}


def _probe_pages(inspected) -> dict[str, list[int]]:
    """Pages the local check could not read or identify that may still be a passport or an Aadhaar card.

    Veris is the authority on what a page is and answers with nothing for a page that is not one, so these are sent
    as candidates. Two kinds of page qualify:

    * a page that was left unread (the local reader failed on it): to a kind that has no page yet, all of them; to a kind that
      has pages, the unread pages sitting right beside them (the rest of a passport or card that is read badly);
    * a page that was read but not classified and carries cues of a passport or an Aadhaar page (``_suspected_pages``): the
      passport's machine-readable zone line, "Republic of India", the printed captions, a 12-digit number with the card's
      captions, the address page beside such a page. A bounded few per kind, never a page that is confidently something else.

    A read page that merely mentions a date of birth or the word "government" is not sent. Only a file with at least one
    identified or suspected page is probed, so a file of unrelated pages costs nothing."""
    suspected = _suspected_pages(inspected)
    classified = inspected.has_classified_pages
    if not classified and not suspected:
        return {}
    # A page left unread because of the page limit or the time limit was never looked at and is not sent.
    unresolved = sorted(page.page_number for page in inspected.pages if page.status == "unread" and page.method != "not_processed")
    runs: list[list[int]] = []
    for page in unresolved:
        if runs and page == runs[-1][-1] + 1:
            runs[-1].append(page)
        else:
            runs.append([page])
    out: dict[str, list[int]] = {}
    for kind, known in (("passport", inspected.passport_pages), ("aadhaar", inspected.aadhaar_pages)):
        if not classified:
            pages = []  # nothing identified: only the suspected pages are sent, never the unread ones
        elif not known:
            pages = list(unresolved)
        else:
            pages = [p for run in runs if (run[0] - 1 in known or run[-1] + 1 in known) for p in run]
        pages = sorted({*pages, *suspected.get(kind, [])})
        if pages:
            out[kind] = pages[:_PROBE_LIMIT]
    return out


_EXPECTED_KINDS = ("resume", "passport", "aadhaar")
# At most this many pages of a file nothing was identified in are sent to the reader as the kind the person said it is.
_EXPECTED_PROBE_LIMIT = 6
_PROSE_WORDS = 5  # an unread page with this many real words and no identity sign reads as plain text, not as a failed scan
_GARBAGE_MIN_CHARS = 100  # letters and digits a read page needs before it can count as noise: less is a photo or a short note
_GARBAGE_WORD_FLOOR = 8  # real words below this, and below the share of the text below, make a page's text noise
_GARBAGE_WORD_SHARE = 0.03  # a real page has about 0.09 real words per character, a noisy phone photo about 0.01
_PAGE_LIMIT_SKIP = re.compile(r"\bmore than \d+ pages\b", re.IGNORECASE)  # the reason of a page left out for the page cap


def _reads_as_noise(text: str) -> bool:
    """Whether a page the local check 'read' holds a lot of text that is not language (a noisy photograph read as hundreds
    of stray characters). Short text is never noise, and neither is anything with enough real words for its length."""
    text = text or ""
    if sum(c.isalnum() for c in text) < _GARBAGE_MIN_CHARS:
        return False
    return _real_word_count(text) < max(_GARBAGE_WORD_FLOOR, _GARBAGE_WORD_SHARE * len(text))


def _probe_candidate(page) -> bool:
    """Whether one page of a file nothing was identified in may be shown to the reader as the kind of the slot."""
    text = page.text or ""
    if page.status == "unread":
        if page.method in ("not_processed", "failed"):
            # Stopped by a time limit or an error: the reader may still read it. Left out because the document has more
            # pages than are read at all is a decision, not a failure, so those never are.
            return not _PAGE_LIMIT_SKIP.search(getattr(page, "reason", "") or "")
        # An unread page whose retained text is plainly prose (several real words, no identity sign) is not a failed scan.
        return bool(identity_hint(text)) or len(re.findall(r"[A-Za-z]{3,}", text)) < _PROSE_WORDS
    if page.status == "read" and page.document_type == "unknown":
        return bool(identity_hint(text)) or _reads_as_noise(text)
    return False


def _expected_probe_pages(inspected, kind: str | None) -> dict[str, list[int]]:
    """For a file in which the local check identified no page at all, the pages worth showing the reader as the kind the
    person chose the slot for (a photographed or faint passport the local check could not read). Pages count that were
    left unread (also by a time limit or an error, but not skipped for the page cap), or read but unidentified while
    showing an identity sign or holding only noise: a blank or photo-only page, or one read fine as plain unrelated text,
    never does. At most ``_EXPECTED_PROBE_LIMIT`` pages are sent, those showing an identity sign first, then the first
    pages."""
    if kind not in _EXPECTED_KINDS or inspected.has_classified_pages:
        return {}
    # A page the local check read fine and judged to be some other text (no identity sign) is not evidence of a document it
    # failed on, so it is not sent; only a page it could not read, could not classify while it shows an identity sign, or
    # read as noise (see _probe_candidate).
    candidates = [page for page in inspected.pages if _probe_candidate(page)]
    candidates.sort(key=lambda page: (not identity_hint(page.text), page.page_number))
    pages = sorted(page.page_number for page in candidates[:_EXPECTED_PROBE_LIMIT])
    return {kind: pages} if pages else {}


_EXPECTED_LABELS = {"resume": "document", "passport": "passport", "aadhaar": "Aadhaar card"}
_EXPECTED_ADVICE = {
    "passport": "Upload a clearer copy of the data page (sharp, upright, the machine-readable lines visible)",
    "aadhaar": "Upload a clearer copy of the front and back (sharp, upright, the whole card visible)",
    "resume": "Upload a clearer copy (sharp, upright, every page visible)",
}


def _expected_unread_note(kind: str) -> str:
    """Said when the reader was shown the pages of a file as the kind the person chose and found nothing there. Plain
    wording, so that reading_notes.plain_notes keeps it as it is (it matches none of its rules)."""
    what = "document" if kind == "resume" else _EXPECTED_LABELS[kind] + " scan"
    return f"We could not read this {what}. {_EXPECTED_ADVICE[kind]} or enter the details by hand."


def _expected_read_note(kind: str) -> str:
    """Said when the reader found the kind on pages the local check could not identify (kept by plain_notes as it is)."""
    return (f"The {_EXPECTED_LABELS[kind]} was read by the document reader from a scan the local check could not verify. "
            "Check the details against the original file.")


def _found(kind: str, payload: dict) -> bool:
    """Whether a Veris result for candidate pages holds anything of the kind."""
    if kind == "resume":
        contact = payload.get("contact") if isinstance(payload.get("contact"), dict) else {}
        return bool(payload.get("name") or any(contact.values()) or payload.get("designation") or payload.get("skills")
                    or payload.get("education") or payload.get("experience") or payload.get("highest_qualification"))
    if kind == "passport":
        mrz = payload.get("mrz") if isinstance(payload.get("mrz"), dict) else {}
        return bool(mrz.get("passport_number") or mrz.get("surname") or mrz.get("given_names") or payload.get("fields"))
    identity = payload.get("aadhaar") if isinstance(payload.get("aadhaar"), dict) else {}
    return any(identity.get(name) for name in ("name", "aadhaar_number", "masked_aadhaar_number", "date_of_birth", "address", "vid"))


def _confirmed(kind: str, payload: dict) -> bool:
    """Whether a Veris result confirms a SUSPECTED page: a passport with its number (read from the machine-readable zone or
    the printed page), an Aadhaar card with its number. A name or a date alone does not."""
    if kind == "passport":
        mrz = payload.get("mrz") if isinstance(payload.get("mrz"), dict) else {}
        details = payload.get("passport_details") if isinstance(payload.get("passport_details"), dict) else {}
        return bool(mrz.get("passport_number") or details.get("passport_number"))
    identity = payload.get("aadhaar") if isinstance(payload.get("aadhaar"), dict) else {}
    return any(identity.get(name) for name in ("aadhaar_number", "masked_aadhaar_number", "vid"))


def _settle_suspected(inspected, kind: str, pages: list[int], extractions: dict, classified: dict, warnings: list[str],
                      review: list[str] | None) -> bool:
    """What became of the pages that only LOOKED like a passport / Aadhaar page. Confirmed by the reader (its result for the
    kind holds the number): they are the kind's pages, filed in its field. Otherwise they stay unidentified, with the reason
    "Looked like a passport but could not be read.", and go to Other documents; a result for a kind with no confidently read page
    is then not applied (nothing is filled from a reading that did not confirm what it was shown). Returns whether they were promoted."""
    extraction = extractions.get(kind)
    if extraction is not None and _confirmed(kind, extraction["raw"]):
        for number in pages:
            page = inspected.pages[number - 1]
            page.status, page.document_type, page.inherited, page.confidence = "read", kind, True, 0.5
            page.reason = f"Confirmed as a {kind} by the document reader."
        extraction["selected_pages"] = sorted({*extraction.get("selected_pages", []), *pages})
        warnings.append(f"Pages {', '.join(map(str, pages))} looked like a {kind} and were confirmed by the document reader, not by the local "
                        "check. Compare the details with the original.")
        return True
    reason = SUSPECT_REASON.format(kind=kind)
    for number in pages:
        inspected.pages[number - 1].reason = reason
    if extraction is not None and not classified.get(kind):
        del extractions[kind]
    warnings.append(f"{'Page' if len(pages) == 1 else 'Pages'} {', '.join(map(str, pages))} looked like a {kind} but could not be read; "
                    f"{'it was' if len(pages) == 1 else 'they were'} filed under Other documents. Check "
                    f"{'it' if len(pages) == 1 else 'them'} in the stored original.")
    return False


def _settle_probes(inspected, probes: dict, classified: dict, extractions: dict, warnings: list[str], review: list[str] | None = None,
                   suspected: dict | None = None) -> list[str]:
    """Decide what the candidate pages turned out to be. Returns the kinds whose candidate pages were promoted.

    A kind with no identified page and nothing found is dropped (the reader saw no passport / card there). A kind with
    nothing identified before and something found takes the candidate pages as its own. Where the kind already had pages,
    its candidates stay candidates that were read along with them. ``suspected`` ({kind: pages}) names the candidates that
    were read but only looked like the kind (``_suspected_pages``): they need the reader to confirm them with the number
    (see ``_settle_suspected``), which a name alone does not."""
    # A weak page can be probed in both identity modes. Conflicting positive answers
    # do not establish two documents: keep the paid raw results, but no typed file/fields.
    claims: dict[int, list[str]] = {}
    for kind, pages in probes.items():
        extraction = extractions.get(kind)
        if extraction is None or not _found(kind, extraction["raw"]):
            continue
        # With an independently identified page, positive fields can belong to that
        # page rather than its adjoining probe; they are not evidence of a conflict.
        if any(not inspected.pages[number - 1].reason.startswith("Confirmed as a ")
               for number in classified.get(kind, [])):
            continue
        for number in pages:
            page = inspected.pages[number - 1]
            if page.document_type == "unknown" or page.status == "unread" or page.reason.startswith("Confirmed as a "):
                claims.setdefault(number, []).append(kind)
    ambiguous = {number for number, kinds in claims.items() if len(kinds) > 1}
    changed = set()
    if ambiguous:
        message = f"Pages {_ranges(sorted(ambiguous))} gave conflicting passport and Aadhaar interpretations. Check the original; no typed document or fields from those readings were applied."
        warnings.append(message)
        if review is not None:
            review.append(message)
        for number in ambiguous:
            page = inspected.pages[number - 1]
            page.status, page.document_type, page.also, page.inherited = "read", "unknown", [], False
            page.reason = "Conflicting identity-document interpretations need manual review."
        for kind in {kind for number in ambiguous for kind in claims[number]}:
            # The merged provider fields cannot be assigned to individual physical pages safely.
            extractions.pop(kind, None)
            changed.add(kind)
    promoted = list(changed)
    for kind, pages in probes.items():
        mine = [number for number in pages if number in set((suspected or {}).get(kind, []))
                and inspected.pages[number - 1].document_type == "unknown" and kind not in changed]
        if mine:
            if _settle_suspected(inspected, kind, mine, extractions, classified, warnings, review) and kind not in promoted:
                promoted.append(kind)
            pages = [number for number in pages if number not in mine]
            if not pages:
                continue
        extraction = extractions.get(kind)
        if extraction is None or classified.get(kind):
            if extraction is not None and pages:
                warnings.append(f"Pages {', '.join(map(str, pages))} could not be identified and were read along with the {kind}. Check them in the stored original.")
            continue
        if not _found(kind, extraction["raw"]):
            del extractions[kind]
            warnings.append(f"Pages {', '.join(map(str, pages))} were checked as a possible {kind} and none was found.")
            continue
        for number in pages:
            page = inspected.pages[number - 1]
            page.status, page.document_type, page.inherited, page.confidence = "read", kind, True, 0.5
            page.reason = f"Confirmed as a {kind} by the document reader."
        extraction["selected_pages"] = list(pages)
        promoted.append(kind)
        warnings.append(f"Pages {', '.join(map(str, pages))} were identified as a {kind} by the document reader, not by the local check. Compare the details with the original.")
    return promoted


# Pages that are none of the three kinds but still carry the candidate's details: the content kinds below are read along with the
# résumé (the reader's résumé mode takes any text about a person) so an application form's name, date of birth and address, or an
# experience letter's employer, trade and period of service are not lost because the page was filed as a supporting document.
_EXTRA_READ_KINDS = ("application_form", "experience_certificate")
_EXTRA_READ_LIMIT = 12   # at most this many such pages of one file are sent (the setting veris_extra_read_pages changes it)
_EXTRA_MIN_CHARS = 20    # an unidentified page needs this many letters and digits of local text to be worth a read


def _extra_read_pages(inspected, supporting: dict, identified: dict, held: dict, identities: list[dict], limit: int) -> list[int]:
    """The pages of a candidate's file, none of them a résumé, passport or Aadhaar page, to read along with the résumé.

    * an application form page (always) and an experience letter or certificate (when the file has an identified page);
    * a page the local check read but could not identify, and one it could not read at all (when the file has an identified page);
    never a page that names another person than the identified pages (see ``person_split.incompatible``), a blank page, a page
    the recruiter or the content classifier gave another kind (medical, visa, ticket...) or one left out for the page cap.
    Application forms first, then letters, then unidentified pages; at most ``limit``. Returns the page numbers, sorted."""
    has_identity = any(identified.get(kind) for kind in _IDENTITY_KINDS)
    taken = {number for pages in identified.values() for number in pages}
    ranked: list[tuple[int, int]] = []
    for page in inspected.pages:
        number = page.page_number
        if number in taken:
            continue
        text = page.text or held.get(str(number)) or ""
        slot = supporting.get(str(number))
        if slot is not None:
            if slot not in _EXTRA_READ_KINDS or not (has_identity or slot == "application_form"):
                continue
            rank = _EXTRA_READ_KINDS.index(slot)
        elif page.status == "read" and page.document_type == "unknown":
            if not has_identity or sum(character.isalnum() for character in text) < _EXTRA_MIN_CHARS:
                continue
            rank = len(_EXTRA_READ_KINDS)
        elif page.status == "unread" and has_identity and _probe_candidate(page):
            rank = len(_EXTRA_READ_KINDS) + 1
        else:
            continue
        if text.strip():
            who = page_identity(text)
            if who["mixed"] or any(incompatible(who, known) for known in identities):
                continue
        ranked.append((rank, number))
    return sorted(number for _rank, number in sorted(ranked)[:max(0, limit)])


def extract_attachment(
    data: bytes, *, state: dict, save: Callable[[dict], None], settings,
    designations: list[str] | None = None, partial: bool = True, ignore_decorative: bool = False,
    final_attempt: bool = False, expected_kind: str | None = None, candidate_filing: bool = False,
) -> dict:
    """Inspect every page and read the kinds found (see ``_extract_attachment``), logging one summary line for the file."""
    started = time.monotonic()
    end = _reading_scope(hashlib.sha256(data).hexdigest())
    try:
        result = _extract_attachment(
            data, state=state, save=save, settings=settings, designations=designations, partial=partial,
            ignore_decorative=ignore_decorative, final_attempt=final_attempt, expected_kind=expected_kind, candidate_filing=candidate_filing)
        _summary(state, result, started)
        return result
    except (ExtractionPending, ExtractionFailure) as exc:
        _stopped(exc, started)
        raise
    finally:
        end()


extract_candidate_attachment = functools.partial(extract_attachment, candidate_filing=True)


def _candidate_page_plan(inspected, previous: dict, fresh: bool, corrections: dict) -> tuple[dict, dict]:
    """Choose filing groups from local evidence and the recruiter's recorded page corrections."""
    from app.services.bulk_candidate_import import _content_kinds
    if fresh:
        guesses = _content_kinds(inspected)
        inspected.content_kinds = guesses
        supporting = {str(number): guess.kind for number, guess in guesses.items()}
        documents = {kind: [n for n in inspected._pages_of(kind) if str(n) not in supporting] for kind in _IDENTITY_KINDS}
    else:
        documents = deepcopy(previous["document_pages"])
        supporting = dict(previous["supporting_pages"])
    for page in inspected.pages:
        number = page.page_number
        kind = (corrections.get(str(number)) or {}).get("kind")
        if not kind:
            continue
        supporting.pop(str(number), None)
        for pages in documents.values():
            if number in pages:
                pages.remove(number)
        if kind in documents:
            documents[kind] = sorted([*documents[kind], number])
        else:
            supporting[str(number)] = kind
    return documents, supporting


def _restrict_saved_jobs(state: dict, allowed: dict) -> None:
    """Archive page sets from older routing rules before a worker can resume or submit them."""
    jobs = state.get("provider_jobs", {})
    for key, record in list(jobs.items()):
        pages = set(record.get("selected_pages") or [])
        if _mode(key) not in allowed or not pages.issubset(allowed[_mode(key)]):
            state.setdefault("provider_job_history", {}).setdefault(key, []).append(jobs.pop(key))
            state.get("partial_extractions", {}).pop(_mode(key), None)


def _extract_attachment(
    data: bytes, *, state: dict, save: Callable[[dict], None], settings,
    designations: list[str] | None = None, partial: bool = True, ignore_decorative: bool = False,
    final_attempt: bool = False, expected_kind: str | None = None, candidate_filing: bool = False,
) -> dict:
    """Inspect every page and resume recorded résumé/passport/Aadhaar jobs.

    Every page is classified as résumé, passport, Aadhaar or other whatever the upload was called, and each kind found is
    sent on its own (a combined file is the normal case). ``partial`` (the default) extracts the confidently classified
    pages of a file that also has unread or unclassified ones (reported as needs_review, never dropped); with
    ``partial=False`` any such page holds the whole file back. ``ignore_decorative`` sets aside a single
    picture holding no document text (a logo or photo) instead of asking for review.

    A kind the reader terminally failed on does not fail the file while another kind was read: the result is
    needs_review with a notice naming the kind (``final_attempt``: the caller has no automatic attempt left).

    ``expected_kind`` (resume, passport or aadhaar: what the person said the file is, from the form slot they chose) only
    matters for a file in which the local check identified no page at all (a photographed, tilted or faint scan): instead
    of giving up, up to ``_EXPECTED_PROBE_LIMIT`` unread or unidentified pages are shown to the reader as candidates of that
    kind and settled like any probe (nothing found: nothing is applied; found: the pages are marked as identified by the
    reader, not the local check). Without it, or when any page was identified, nothing changes.
    """
    source_hash = hashlib.sha256(data).hexdigest()
    if state.get("source_sha256") not in {None, source_hash}:
        raise ExtractionFailure("The attachment changed. Start a separate intake for the replacement document.")
    same_source = state.get("source_sha256") == source_hash
    state["source_sha256"] = source_hash
    # Reinspect when classification changes. Paid jobs keep their page plan and
    # keys; newly found pages are handled by the existing late-part merge.
    def accepted(record):
        return bool(record.get("job_id") or "result" in record or any(accepted(chunk) for chunk in record.get("chunks") or []))
    paid = any(accepted(record) for record in (state.get("provider_jobs") or {}).values()) or bool(
        (state.get("output") or {}).get("extractions") or state.get("extractions") or state.get("partial_extractions"))
    if state.get("inspection_version") != INSPECTION_VERSION and not paid:
        jobs = state.get("provider_jobs") or {}
        state["provider_jobs"] = {}
        for kind, record in jobs.items():
            state.setdefault("provider_job_history", {}).setdefault(kind, []).append(deepcopy(record))
        # Checkpoints merge JSON keys in the database, so reset explicit values
        # instead of removing keys (otherwise old plans could reappear on retry).
        state.update(inspection_signature="", person_detection_version=0, passport_plan={}, passport_skipped=[],
                     local_patterns={}, local_filled=False, page_rotations={}, payload_drops={}, probe_plan={}, suspected_pages={},
                     partial_extractions={}, extractions={}, coverage={}, warnings=[], output=None, documents={}, extra_read_plan={})
    options = {
        "tesseract_cmd": settings.tesseract_cmd, "languages": settings.ocr_languages,
        "max_pages": settings.ocr_max_pages, "page_timeout": settings.ocr_page_timeout_seconds,
        "document_timeout": settings.ocr_document_timeout_seconds,
    }
    signature = hashlib.sha256(json.dumps(
        {"version": PIPELINE_VERSION, "inspection_version": INSPECTION_VERSION, **options,
         **({"candidate_filing": 1} if candidate_filing else {})}, sort_keys=True,
    ).encode()).hexdigest()
    inspected = None
    previous = state.get("inspection") or {}
    can_restore = not candidate_filing or ("document_pages" in previous and "supporting_pages" in previous)
    if can_restore and same_source and state.get("person_detection_version") == PERSON_DETECTION_VERSION and state.get("inspection_signature") == signature and isinstance(state.get("inspection"), dict):
        try:
            # Unread pages may be a time limit or a hiccup, so only a report whose gaps
            # are classification gaps is trusted in place of reading the file again.
            inspected = restore_inspection(
                data, state["inspection"], document_timeout=settings.ocr_document_timeout_seconds,
                allow_partial=partial and not state["inspection"].get("unread_pages"),
            )
        except InspectionError:
            # An incomplete or incompatible checkpoint is never authority to
            # skip pages. Inspect the original again before selecting anything.
            pass
    previous_text = (state.get("inspection") or {}).get("unsent_page_text") if same_source and isinstance(state.get("inspection"), dict) else None
    fresh_inspection = inspected is None
    if state.get("inspection_version") != INSPECTION_VERSION:
        # Regenerate derived PDFs after reinspection; their former page subset
        # must not masquerade as a newly expanded complete document.
        state["documents"] = {}
    try:
        if inspected is None:
            # A long scan inside a reading job is sorted page by page, every finished page saved in the job (services/page_sort.py): a
            # file that needs more than one pass continues where it stopped (SortContinues hands the job back without an attempt).
            # Short files, and anything read outside a job, are inspected whole as before.
            from app.services import page_sort
            inspected = page_sort.inspect_resumable(data, settings, state=state)
            if inspected is None:
                inspected = _inspect_and_send_early(
                    data, options, state=state, save=save, settings=settings, source_hash=source_hash, early=partial and not candidate_filing)
            evidence = _identity_evidence(inspected.pages)
            state["person_detection_version"] = PERSON_DETECTION_VERSION
            state["inspection_version"] = INSPECTION_VERSION
            state["person_identities"] = evidence
            state["splitSuggested"] = any(item["mixed"] for item in evidence) or any(
                incompatible(left, right) for index, left in enumerate(evidence) for right in evidence[index + 1:])
    except InspectionError as exc:
        raise _unreadable(exc) from None
    report = inspected.to_dict()
    document_pages = {kind: report[kind + "_pages"] for kind in _IDENTITY_KINDS}
    supporting_reasons = {}
    if candidate_filing:
        document_pages, supporting = _candidate_page_plan(inspected, previous, fresh_inspection, state.get("page_corrections") or {})
        supporting_reasons = {int(n): f"Classified locally as {kind.replace('_', ' ')}." for n, kind in supporting.items()}
        report.update(document_pages=document_pages, supporting_pages=supporting)
    # What the local reader saw on pages that Veris will not be sent (unreadable by Veris, or not identified) is kept
    # with the saved inspection, never thrown away, so a person can still read it. It is not part of the report
    # returned to callers.
    held = dict(previous_text or {})
    held.update({
        str(page.page_number): page.text[:_HELD_TEXT_LIMIT] for page in inspected.pages
        if (page.status == "unread" or (page.status == "read" and page.document_type == "unknown")) and (page.text or "").strip()
    })
    state["inspection"] = {**report, "unsent_page_text": held} if held else report
    state["inspection_signature"] = signature
    warnings = list(inspected.warnings)
    if ignore_decorative and inspected.decorative_image and not state.get("splitSuggested"):
        note = "The image holds no readable document text (a logo, signature or photo) and was set aside."
        return _finish(state, save, report, {}, "ignored", [], reason=note)
    inspected.allow_partial = partial
    if fresh_inspection:
        # Identifiers read locally from each kind's pages, kept (not the text) to cross-check what Veris returns later,
        # even on a visit that restores the inspection without its text.
        patterns = {
            kind: _local_patterns(kind, chr(10).join(inspected.pages[n - 1].text for n in pages))
            for kind, pages in document_pages.items() if pages
        }
        state["local_patterns"] = {kind: value for kind, value in patterns.items() if value}
        # Pages the local reading could only read once turned: sent upright (see integrations/ocr/payload.py).
        state["page_rotations"] = {str(page): angle for page, angle in rotations_from(inspected.completeness).items()}
    if state.get("splitSuggested"):
        warnings.append(_UPLOAD_SPLIT_WARNING)
        return _finish(state, save, report, {}, "needs_review", warnings)
    if candidate_filing and not partial and (inspected.unread_pages or set(inspected.unknown_pages) - supporting_reasons.keys()):
        warnings.append("Some pages are unread or unclassified. Review the document before extraction.")
        return _finish(state, save, report, {}, "needs_review", warnings)
    # No page identified, but the person chose the slot: the pages the local check could not identify are shown to the reader
    # as that kind (see _expected_probe_pages). A restored inspection holds no text, so the saved plan is kept as it was.
    expected: dict[str, list[int]] = {}
    if not candidate_filing and partial and expected_kind in _EXPECTED_KINDS and not inspected.has_classified_pages:
        if fresh_inspection or "probe_plan" not in state:
            expected = _expected_probe_pages(inspected, expected_kind)
        else:
            expected = {kind: list(pages) for kind, pages in (state.get("probe_plan") or {}).items() if kind == expected_kind and pages}
    # No page identified and no slot chosen, but some page looks like a passport or an Aadhaar page that the local check could not
    # read: those pages are sent to the reader as that kind (see _probe_pages); a restored inspection keeps the saved plan.
    suspects_only: dict[str, list[int]] = {}
    if not candidate_filing and partial and not expected and not inspected.has_classified_pages:
        if fresh_inspection or "probe_plan" not in state:
            suspects_only = _probe_pages(inspected)
        else:
            suspects_only = {kind: list(pages) for kind, pages in (state.get("probe_plan") or {}).items() if pages}
    if not candidate_filing and not inspected.complete and not (partial and (inspected.has_classified_pages or expected or suspects_only)):
        warnings.append("Some pages are unread or unclassified. Review the document before extraction.")
        return _finish(state, save, report, {}, "needs_review", warnings)

    classified = {kind: list(pages) for kind, pages in document_pages.items()}
    extras: dict[str, list[int]] = {}
    if candidate_filing:
        education = [int(n) for n, kind in report["supporting_pages"].items() if kind == "education_certificate"]
        classified["resume"] = sorted({*classified["resume"], *education})
        plan = state.get("extra_read_plan") or {}
        if partial and (fresh_inspection or plan.get("v") != 1):
            # Decided once (page numbers only) so that every visit plans the same pages, also from a restored inspection.
            plan = {"v": 1, "resume": _extra_read_pages(
                inspected, report["supporting_pages"], classified, held, state.get("person_identities") or [],
                int(_setting(settings, "veris_extra_read_pages", _EXTRA_READ_LIMIT)))}
            state["extra_read_plan"] = plan
        extras = {"resume": sorted(plan["resume"])} if partial and plan.get("resume") else {}
        _restrict_saved_jobs(state, {**classified, "resume": sorted({*classified["resume"], *extras.get("resume", [])})})
        state.update(probe_plan={}, suspected_pages={})
    if candidate_filing or not partial:
        probes = {}
    elif expected:
        probes = expected
        state["probe_plan"] = probes
    elif fresh_inspection or "probe_plan" not in state:
        probes = _probe_pages(inspected)
        state["probe_plan"] = probes  # a restored inspection holds no text, so the plan is kept to stay the same on every visit
        # Which of those pages only LOOK like a passport / Aadhaar page: the reader must confirm them with the number (see _settle_probes).
        looked_like = _suspected_pages(inspected)
        state["suspected_pages"] = {kind: [n for n in pages if n in probes.get(kind, [])] for kind, pages in looked_like.items()
                                    if any(n in probes.get(kind, []) for n in pages)}
    else:
        probes = {kind: list(pages) for kind, pages in state["probe_plan"].items()}
    suspected = {} if expected else {kind: list(pages) for kind, pages in (state.get("suspected_pages") or {}).items() if pages}
    passport_pages, narrowed = _plan_passport(state, inspected, fresh_inspection)
    if passport_pages and (not candidate_filing or narrowed):
        classified["passport"] = [n for n in passport_pages if n in classified["passport"]]
    if narrowed:
        probes = {kind: pages for kind, pages in probes.items() if kind != "passport"}  # nothing is added to a narrowed attempt
    selected_by_kind = {kind: sorted({*pages, *probes.get(kind, []), *extras.get(kind, [])}) for kind, pages in classified.items()}
    payload_drops = _payload_drops(state, inspected, selected_by_kind, fresh_inspection)
    extras = {kind: [page for page in pages if page in selected_by_kind.get(kind, ())] for kind, pages in extras.items()}
    for kind in classified:
        classified[kind] = [page for page in classified[kind] if page not in payload_drops]
    if not any(selected_by_kind.values()):
        if candidate_filing:
            uncertain = set(report["unknown_pages"]) - supporting_reasons.keys()
            coverage, _, _ = _coverage(report, {}, {}, settings=settings, page_reasons=supporting_reasons, hinted=uncertain)
            gaps = coverage["pages"]["unresolved"]
            if gaps:
                warnings.append(f"Check pages {_ranges(gaps)} in the original file before filing them.")
            return _finish(state, save, report, {}, "needs_review" if gaps else "ignored", warnings, coverage=coverage)
        warnings.append("No résumé, passport or Aadhaar pages were identified.")
        return _finish(state, save, report, {}, "ignored", warnings)
    status = "complete"
    hinted: set[int] = set()
    if not inspected.complete:
        # Only the pages identified with confidence are sent; the rest stay in the stored original.
        probed_pages = {p for pages in probes.values() for p in pages}
        # A page that is really unreadable, or that reads like an identity document but was not shown to the reader, keeps its
        # warning, with the page numbers and what to do about it.
        hinted = (set(inspected.unknown_pages) - supporting_reasons.keys() if candidate_filing else
                  {int(number) for number, text in held.items() if identity_hint(text)} & set(inspected.unknown_pages))
        read_along = {page for pages in extras.values() for page in pages}  # sent to the reader with the résumé (see _extra_read_pages)
        gaps = sorted((set(inspected.unread_pages) | hinted) - probed_pages - read_along)
        if gaps:
            warnings.append(
                f"Pages {', '.join(map(str, gaps[:20]))} could not be read or classified and were not extracted. "
                f"Check {'page' if len(gaps) == 1 else 'pages'} {_ranges(gaps[:20])} in the original file."
            )
        if gaps or set(inspected.unread_pages) or (set(inspected.unknown_pages) & probed_pages):
            status = "needs_review"
        # A page that was READ but is not a résumé, passport or Aadhaar page is not a failure: it is filed under Other documents
        # (see application_form.file_found_pages) and named in the coverage, not flagged for review.
    # The first save of this run (the keys, before any paid work) also carries the inspection.
    extractions, notices, covered, review = _run_kinds(
        selected_by_kind, inspected, report, source_hash, state=state, save=save,
        settings=settings, designations=designations, unsaved=fresh_inspection, finalize=False, classified=classified,
        degrade=True, final_attempt=final_attempt, keep_local_files=candidate_filing, extra_pages=extras,
    )
    warnings.extend(notices)
    read_along = sorted(page for kind, pages in extras.items() if kind in extractions for page in pages)
    if read_along:
        warnings.append(
            f"Page{'s' if len(read_along) > 1 else ''} {_ranges(read_along)} {'are' if len(read_along) > 1 else 'is'} not a résumé, passport or "
            "Aadhaar page (an application form, a letter, a card or a page that could not be identified). "
            f"{'They were' if len(read_along) > 1 else 'It was'} also read by the document reader so that no detail on "
            f"{'them' if len(read_along) > 1 else 'it'} is lost. Check what was taken from them against the original.")
    if not covered:
        status = "needs_review"
    for kind, extraction in extractions.items():
        check = _cross_check(kind, (state.get("local_patterns") or {}).get(kind) or {}, extraction["raw"])
        if check:
            extraction["coverage"]["crossCheck"] = check
    promoted = _settle_probes(inspected, probes, classified, extractions, warnings, review, suspected)
    if expected:
        # First in the list: the form shows the first note, so it says what happened to this scan.
        if expected_kind in promoted:
            warnings.insert(0, _expected_read_note(expected_kind))
        elif expected_kind not in extractions:
            note = _expected_unread_note(expected_kind)
            warnings.insert(0, note)
            review.append(note)  # also the reason shown on the upload row (coverage "failed")
    if promoted or any(suspected.values()):
        # Pages the document reader confirmed are now identified pages of the file; suspected pages it did not confirm carry
        # their reason ("Looked like a passport but could not be read.").
        report = inspected.to_dict()
        state["inspection"] = {**report, "unsent_page_text": held} if held else report
        for kind in promoted:
            if kind not in extractions:
                continue
            extractions[kind]["source"]["local_inspection"] = {**report, "selected_pages": list(selected_by_kind[kind])}
    page_reasons = {page: f"Not sent: {reason}." for page, reason in payload_drops.items()}
    page_reasons.update(_passport_reasons(state, inspected, set(selected_by_kind["passport"])))
    page_reasons.update(supporting_reasons)
    coverage, issues, shown = _coverage(report, selected_by_kind, extractions, settings=settings, probes=probes, review=review,
                                        page_reasons=page_reasons, hinted=hinted, best_effort=read_along)
    warnings.extend([*issues, *shown])
    if issues:
        status = "needs_review"
    return _finish(state, save, report, extractions, status, warnings, coverage=coverage)
