"""Candidate entry, explicit conservative merge and recruiter corrections."""

from __future__ import annotations

import copy
from dataclasses import replace
import logging
import re
from datetime import date, datetime, timedelta, timezone
from typing import Any, Literal
from uuid import UUID

from fastapi import APIRouter, BackgroundTasks, Depends, HTTPException, Query, Response, status
from pydantic import AliasChoices, BaseModel, ConfigDict, Field, field_validator, model_validator

from app.api.schemas import CandidateWithFormOut as CandidateDetailOut, Wire
from sqlalchemy import and_, case, delete, exists, func, literal, or_, select, union, union_all, update
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.orm import Session

from app.core.config import get_settings
from app.db.session import get_db
from app.services import document_storage
from app.core.deps import candidate_work_refusal, current_user, ensure_can_edit_candidate, ensure_can_work_candidate, require_role, require_admin_level
from app.integrations.ocr.mapping import resume_text_from
from app.services import client_routing
from app.services.order_label import order_label_sql
from app.services import form_extraction as form_fx
from app.services import job_title_sync
from app.services.candidate_email import normalize_email
from app.services.candidate_identity import identity_matches, enrich_empty, normalize_candidate_values, normalize_phone
from app.services.candidate_intake_binding import bind_intake, lock_intake_group, saved_candidate, saved_candidate_id
from app.services.candidate_ref import new_candidate_ref
from app.services.candidate_review import UNNAMED
from app.services.candidate_search import (Pool, Search, search_candidates, export_candidates, candidate_skill_facets, in_data_bank, job_title_summary, pool_counts,
                                           classification_options, position_groups, summary_search)
from app.services.candidate_matching import match_candidates
from app.services.invoice_access import can_see_invoices
from app.services.parallel_reads import parallel_reads
from app.services.response_cache import cached, scope_of
from app.db.models import _uuid, not_deleted_user
from app.services.document_reading import pending_expression
from app.services.document_identity import rejected_expression
from app.db.models import (
    Application,
    ApplicationStatus,
    AssignmentPointer,
    Attachment,
    AuditEntry,
    Candidate,
    CandidateStatus,
    CandidateInvoice,
    Company,
    Designation,
    InvoicePayment,
    DocumentExtractionJob,
    DocumentPersonGroup,
    EmailIngestionJob,
    MailAttachment,
    MailDraftAttachment,
    MailMessage,
    Notification,
    Order,
    Role,
    Source,
    Task,
    TaskKind,
    TodoItem,
    User,
    WhatsAppConversation,
    WhatsAppMessage,
    WhatsAppSendAttempt,
)
from app.core.roles import ADMIN_LEVEL_ROLES, is_admin_level

router = APIRouter(prefix="/api/candidates", tags=["candidates"])
logger = logging.getLogger(__name__)


def candidate_filters(q: str = Query(default="", max_length=500), pool: Pool = "all",
                      skills: list[str] = Query(default=[]), skill_mode: Literal["all", "any"] = "all", missing_skills: bool = False,
                      column_filters: str = Query(default="{}", max_length=5000), sort: str = "new_first", direction: Literal["asc", "desc"] = "desc",
                      staff: str | None = Query(default=None, max_length=36), position_id: str = Query(default="", max_length=36),
                      mine_new: bool = False, travelled: Literal["yes", "no"] | None = None, bank: bool = False, user: User = Depends(current_user)):
    if len(skills) > 50 or any(len(skill) > 200 for skill in skills):
        raise HTTPException(422, "Select at most 50 skills of at most 200 characters each.")
    if mine_new:
        # "My new candidates" further narrows the signed-in person's list to fresh assignments.
        return Search(q, pool, skills, skill_mode, missing_skills, column_filters, sort, direction, user.id, fresh=True, order_id=position_id, travelled=travelled or "", bank=bank)
    # `bank` controls placement eligibility. Each route applies its own authorization scope.
    return Search(q, pool, skills, skill_mode, missing_skills, column_filters, sort, direction, staff or None, order_id=position_id, travelled=travelled or "", bank=bank)


def bank_staff(user: User, requested: str | None = None) -> str | None:
    return (requested or None) if is_admin_level(user) else user.id


def bank_filters(filters: Search = Depends(candidate_filters), bank_context: bool = False, user: User = Depends(current_user)):
    shared_bank = filters.bank and bank_context
    staff = filters.staff if shared_bank else bank_staff(user, filters.staff)
    return replace(filters, bank_context=bank_context, staff=staff, title_owner=bank_staff(user))


# Bank responses are cached by effective scope and invalidated when their records change.
BANK_TOPICS = ("candidates", "applications", "orders", "designations", "companies", "clients", "users")
BANK_SECONDS = 60


@router.get("")
def candidate_list(response: Response, filters: Search = Depends(bank_filters), page: int = Query(default=0, ge=0), page_size: int = Query(default=20, ge=1, le=100),
                   db: Session = Depends(get_db), user: User = Depends(current_user)):
    response.headers["Cache-Control"] = "private, no-store"
    return cached(("candidate-list", scope_of(db), repr(filters), page, page_size), BANK_TOPICS, 15,
                  lambda: search_candidates(db, replace(filters, rank=True), page, page_size))


@router.get("/position-groups")
def candidate_position_groups(response: Response, filters: Search = Depends(bank_filters),
                              db: Session = Depends(get_db), user: User = Depends(current_user)):
    """The positions (orders) that hold the candidates this search finds, with a resume count each."""
    response.headers["Cache-Control"] = "private, no-store"
    return cached(("position-groups", scope_of(db), repr(filters)), BANK_TOPICS, BANK_SECONDS, lambda: position_groups(db, filters))


@router.get("/export")
def candidate_export(filters: Search = Depends(bank_filters), db: Session = Depends(get_db)):
    # The same order as the screen: a typed search lists identity matches, then other details, then resume-only matches.
    return Response(export_candidates(db, replace(filters, rank=True)), media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
                    headers={"Content-Disposition": 'attachment; filename="candidate-data-bank.xlsx"', "Cache-Control": "private, no-store"})


@router.get("/skill-facets")
def skill_facets(response: Response, filters: Search = Depends(bank_filters), matchable: bool = False,
                 staff: str | None = Query(default=None, max_length=36),
                 db: Session = Depends(get_db), user: User = Depends(current_user)):
    response.headers["Cache-Control"] = "private, no-store"
    if not filters.bank_context or matchable:
        # Matching has its own eligibility and recruiter filter. A bank request always uses the directory's ownership rule.
        owner = (staff or None) if matchable and not (filters.bank or filters.bank_context) else bank_staff(user, staff)
        filters = Search(pool=filters.pool, staff=owner, matchable=matchable, bank=filters.bank)
    return cached(("skill-facets", scope_of(db), repr(filters)), BANK_TOPICS, BANK_SECONDS, lambda: candidate_skill_facets(db, filters))


@router.get("/matching")
def candidate_matching(response: Response, order_id: str = Query(min_length=1, max_length=36),
                       filters: Search = Depends(candidate_filters), designation: str = Query(default="", max_length=200),
                       min_experience: float | None = Query(default=None, ge=0, le=100),
                       passport: Literal["any", "present", "missing"] = "any", location: str = Query(default="", max_length=120),
                       page: int = Query(default=0, ge=0), page_size: int = Query(default=20, ge=1, le=100),
                       db: Session = Depends(get_db), user: User = Depends(current_user)):
    response.headers["Cache-Control"] = "private, no-store"
    filters.designation, filters.min_experience = designation, min_experience
    filters.passport, filters.location = passport, location
    return match_candidates(db, order_id, filters, page, page_size)


@router.get("/pool-counts")
def candidate_pool_counts(response: Response, staff: str | None = Query(default=None, max_length=36), bank_context: bool = False,
                          db: Session = Depends(get_db), user: User = Depends(current_user)):
    """Size of every Data Bank pool, so a tab or summary card can show a count and a
    supervisor can see how many candidates are still waiting for a recruiter."""
    response.headers["Cache-Control"] = "private, no-store"
    owner = staff if bank_context else bank_staff(user, staff)
    return cached(("pool-counts", scope_of(db), owner), BANK_TOPICS, BANK_SECONDS, lambda: pool_counts(db, owner))


@router.get("/classification-options")
def candidate_classification_options(response: Response, filters: Search = Depends(bank_filters), db: Session = Depends(get_db)):
    response.headers["Cache-Control"] = "private, no-store"
    search = summary_search(filters)
    return cached(("classification-options", scope_of(db), repr(search)), BANK_TOPICS, BANK_SECONDS,
                  lambda: classification_options(db, search))


@router.get("/job-title-summary")
def candidate_job_title_summary(response: Response, filters: Search = Depends(bank_filters),
                                db: Session = Depends(get_db), user: User = Depends(current_user)):
    """Count the filtered list per job title, including untitled candidates in Others."""
    response.headers["Cache-Control"] = "private, no-store"
    search = summary_search(filters)
    return cached(("job-title-summary", scope_of(db), repr(search)), BANK_TOPICS, 15, lambda: job_title_summary(db, search))


@router.get("/job-title-options")
def job_title_options(response: Response, db: Session = Depends(get_db), user: User = Depends(current_user)):
    """Catalogue titles and titles used by candidates in the caller's directory."""
    response.headers["Cache-Control"] = "private, no-store"
    owner = bank_staff(user)
    return cached(("job-title-options", scope_of(db), owner), BANK_TOPICS, BANK_SECONDS, lambda: {"titles": job_title_sync.title_options(db, owner)})


@router.post("/assign-waiting")
def assign_waiting(db: Session = Depends(get_db), user: User = Depends(require_admin_level())):
    """Give every owner-less candidate to the next eligible recruiter (round-robin).

    Intake leaves a candidate unassigned when nobody is eligible; this is the sweep that
    runs once staff are, and the button a supervisor can press. One transaction under the
    shared assignment-cursor lock."""
    from app.services.candidate_review import assign_waiting_candidates
    result = assign_waiting_candidates(db, user.id, user.name)
    db.commit()
    return result


@router.get("/{candidate_id}/assignment-history")
def assignment_history(candidate_id: str, response: Response, limit: int = Query(20, ge=1, le=100),
                       before: str | None = Query(None, max_length=150),
                       db: Session = Depends(get_db), user: User = Depends(current_user)):
    statement = select(AuditEntry).where(AuditEntry.entity_type == 'candidate', AuditEntry.entity_id == candidate_id,
        or_(AuditEntry.meta.has_key('fromUserId'), AuditEntry.meta.has_key('fromOwnerId')))
    if before:
        try:
            timestamp, identifier = before.rsplit('|', 1)
            moment = datetime.fromisoformat(timestamp)
            if moment.tzinfo is None or not identifier or len(identifier) > 36:
                raise ValueError()
        except (ValueError, TypeError):
            raise HTTPException(422, "We could not load more history. Reload the page and try again.")
        statement = statement.where(or_(AuditEntry.at < moment, (AuditEntry.at == moment) & (AuditEntry.id < identifier)))
    exists_, rows = parallel_reads(
        db,
        lambda session: session.scalar(select(Candidate.id).where(Candidate.id == candidate_id)) is not None,
        lambda session: list(session.scalars(statement.order_by(AuditEntry.at.desc(), AuditEntry.id.desc()).limit(limit + 1))),
    )
    if not exists_:
        raise HTTPException(404, "Candidate not found")
    user_ids = {uid for row in rows[:limit] for uid in (row.actor_id, row.meta.get('fromUserId', row.meta.get('fromOwnerId')), row.meta.get('toUserId', row.meta.get('toOwnerId'))) if uid}
    names = dict(db.execute(select(User.id, User.name).where(User.id.in_(user_ids))).all()) if user_ids else {}
    response.headers['Cache-Control'] = 'private, no-store'
    items = []
    for row in rows[:limit]:
        previous = row.meta.get('fromUserId', row.meta.get('fromOwnerId'))
        target = row.meta.get('toUserId', row.meta.get('toOwnerId'))
        items.append({'id': row.id, 'at': row.at, 'action': row.action, 'actorId': row.actor_id,
            'actorName': names.get(row.actor_id, 'Former team member') if row.actor_id else 'System', 'fromUserId': previous,
            'fromName': names.get(previous, 'Former team member') if previous else 'Unassigned',
            'toUserId': target, 'toName': names.get(target, 'Former team member') if target else 'Unassigned',
            'reason': row.meta.get('reason')})
    return {'items': items, 'nextBefore': f'{rows[limit-1].at.isoformat()}|{rows[limit-1].id}' if len(rows) > limit else None}


@router.get("/{candidate_id}", response_model=CandidateDetailOut)
def candidate_detail(candidate_id: str, response: Response,
                     db: Session = Depends(get_db),
                     user: User = Depends(require_role(Role.admin, Role.manager, Role.staff))):
    """Return the existing shared profile to the three authorized CRM roles.

    BANK-01 explicitly permits Staff to read every candidate (requirements-matrix
    and workflows/07-data-bank-skills). This is the same schema/field allowlist
    already returned by bootstrap, with no application drafts, stages or tasks.
    test_desk_snapshot_scope protects that separate ownership boundary.
    """
    from app.api.routers.data import DOCUMENT_SLOTS, FORM_DOCUMENT_SLOTS, _candidate_out
    from app.db.models import Attachment
    from app.services.application_form import split_sources, split_sources_statement
    from app.services.desk_snapshot import _fields, _rows
    from app.services.document_status import latest_statement, statuses_by_candidate

    statement = select(
        _rows("candidate", _fields(Candidate, CandidateDetailOut, "created_at", "call_called",
            "call_interested", "call_remarks", "call_recorded_at").where(Candidate.id == candidate_id)),
        _rows("files", select(Attachment.id, Attachment.entity_id, Attachment.slot, Attachment.version,
            Attachment.file_name, Attachment.size_kb, Attachment.uploaded_by, Attachment.uploaded_at, pending_expression(), rejected_expression())
            .where(Attachment.entity_type == "candidate", Attachment.entity_id == candidate_id, Attachment.deleted_at.is_(None)), ("version", False)),
        _rows("manual_documents", latest_statement([candidate_id])),
        # Which scan each split file was cut from, in the same statement (no extra round trip).
        _rows("splits", split_sources_statement(candidate_id)),
    )
    result = db.execute(statement).mappings().one()
    if not result["candidate"]:
        raise HTTPException(404, "Candidate not found")
    files = {}
    for attachment in result["files"] or []:
        files.setdefault((candidate_id, attachment["slot"]), []).append(attachment)
    response.headers["Cache-Control"] = "private, no-store"
    manual_records = statuses_by_candidate(result["manual_documents"]).get(candidate_id, {})
    # The Invoice document is the admin's: no other role gets the slot, its file links or its manual status.
    slots = [slot for slot in DOCUMENT_SLOTS + FORM_DOCUMENT_SLOTS if slot[0] != "invoice" or can_see_invoices(user)]
    splits = split_sources(row["meta"] for row in result["splits"] or [])
    return _candidate_out(result["candidate"][0], files, CandidateDetailOut, slots, manual_records, splits)


class OcrDataIn(BaseModel):
    """The Veris output the form received from /api/ocr, sent back with the save.

    `resume` / `passport` / `aadhaar` are each the verbatim Veris result (the scan's
    `raw`). The form's own notes about them (the scan's `source`) go in `_sources`,
    keyed by kind, and are stored beside the documents, never inside them.
    """

    model_config = ConfigDict(extra="forbid", populate_by_name=True)

    resume: dict[str, Any] | None = None
    passport: dict[str, Any] | None = None
    aadhaar: dict[str, Any] | None = None
    sources: dict[Literal["resume", "passport", "aadhaar"], dict[str, Any]] | None = Field(default=None, alias="_sources")
    # Further documents of a kind already above, as [{"passport": {...raw...}, "_source": {...}}].
    additional_documents: list[dict[Literal["resume", "passport", "aadhaar", "_source"], dict[str, Any]]] | None = Field(default=None, max_length=50)

    def stored(self) -> dict[str, Any]:
        """The shape kept in candidates.ocr_data."""
        return self.model_dump(exclude_none=True, by_alias=True)


PROFILE_CHECK_FIELDS = ("phone", "dob", "passport_issue", "passport_expiry", "total_experience", "gulf_experience")

# Exact source wording is deliberately narrow.  These fields already have typed database
# columns for matching and reporting; source_claims preserves a reviewed phrase when that
# type would lose meaning (for example, "1.5 years" or "Negotiable").
SOURCE_CLAIM_KEYS = frozenset({"totalExperience", "experienceIndia", "experienceAbroad", "expectedSalary", "jobApplied"})


def normalize_source_claims(values: dict[str, str] | None) -> dict[str, str]:
    """Validate the compact, reviewed source wording stored beside typed candidate values."""
    if not values:
        return {}
    unknown = sorted(set(values) - SOURCE_CLAIM_KEYS)
    if unknown:
        raise ValueError(f"Unknown source claim: {unknown[0]}")
    if len(values) > len(SOURCE_CLAIM_KEYS):
        raise ValueError("Too many source claims.")
    cleaned: dict[str, str] = {}
    for key, raw in values.items():
        if not isinstance(raw, str):
            raise ValueError("Each source claim must be text copied from the reviewed source.")
        value = raw.strip()
        if not value:
            raise ValueError("A source claim cannot be blank.")
        if len(value) > 500:
            raise ValueError("A source claim may be at most 500 characters.")
        cleaned[key] = value
    return cleaned


def _validate_profile_relationships(values, supplied=None):
    """Validate the combined record; partial input defers missing pairs to the locked row."""
    if values.get("dob") and values["dob"] > date.today():
        raise ValueError("Date of birth cannot be in the future.")
    if supplied is None or {"passport_issue", "passport_expiry"} <= supplied:
        if values.get("passport_issue") and values.get("passport_expiry") and values["passport_expiry"] < values["passport_issue"]:
            raise ValueError("Passport expiry cannot precede its issue date.")
    if supplied is None or {"total_experience", "gulf_experience"} <= supplied:
        if values["gulf_experience"] > values["total_experience"]:
            raise ValueError("Gulf experience cannot exceed total experience.")
    # A phone may be blank (a candidate saved from an uploaded document before the number is known);
    # a number that is given must still be a real one.
    if values["phone"] and not normalize_phone(values["phone"]):
        raise ValueError("Enter a valid phone number with at least seven digits.")


class EducationRowIn(BaseModel):
    """One educational row of the application form. Same shape as the form contract: {level, passedYear, institute}."""
    model_config = ConfigDict(extra="forbid", populate_by_name=True)
    level: str | None = Field(default=None, max_length=200)
    passedYear: int | None = Field(default=None, ge=1950, le=date.today().year + 6, validation_alias=AliasChoices("passedYear", "passed_year"))
    institute: str | None = Field(default=None, max_length=300)


class WorkRowIn(BaseModel):
    """One previous job: {company, designation, country, period}."""
    model_config = ConfigDict(extra="forbid")
    company: str | None = Field(default=None, max_length=200)
    designation: str | None = Field(default=None, max_length=200)
    country: str | None = Field(default=None, max_length=80)
    period: str | None = Field(default=None, max_length=120)


# The application-form contract names a few candidate fields differently from this older snake_case body.
_FORM_ALIASES = {
    "candidateName": "name", "mobileNumber": "phone", "dateOfBirth": "dob", "languagesKnown": "languages",
    "passportNumber": "passport_no", "placeOfIssue": "passport_place", "issueDate": "passport_issue",
    "expiryDate": "passport_expiry", "experienceAbroad": "gulf_experience", "jobPreference": "designations",
}


class CandidateIn(BaseModel):
    model_config = ConfigDict(extra="forbid")
    # Both are required unless the candidate comes from an uploaded document (see `dates`).
    name: str = Field(default="", max_length=200)
    phone: str = Field(default="", max_length=40)
    dob: date | None = None
    whatsapp: str | None = None
    email: str | None = None
    gender: str | None = None
    nationality: str | None = None
    current_city: str | None = None
    languages: list[str] = Field(default_factory=list)

    passport_no: str | None = None
    passport_issue: date | None = None
    passport_expiry: date | None = None
    passport_place: str | None = None

    designations: list[str] = Field(default_factory=list)
    # The one job title (``jobTitle``). Left out: unchanged. Text: the title staff typed (kept until they clear it). "" or
    # null: back to the automatic title, worked out in the same save (services/job_title_sync.py).
    job_title: str | None = None
    total_experience: int = Field(default=0, ge=0, le=80)
    gulf_experience: int = Field(default=0, ge=0, le=80)
    skills: list[str] = Field(default_factory=list)
    expected_salary: float | None = Field(default=None, ge=0, le=9999999999.99, allow_inf_nan=False)

    # Application-form details (migration 0021). camelCase names (fatherName, workHistory, experienceIndia,
    # experienceAbroad, ...) are accepted as well; see docs/workflows/application-form-contract.md.
    father_name: str | None = None
    marital_status: str | None = None
    current_address: str | None = None
    education: list[EducationRowIn] = Field(default_factory=list, max_length=form_fx.MAX_EDUCATION)
    work_history: list[WorkRowIn] = Field(default_factory=list, max_length=form_fx.MAX_HISTORY)
    experience_india: int = Field(default=0, ge=0, le=80)
    # Exact reviewed wording where a numeric experience/salary field would be lossy.  This
    # is intentionally a small allowlisted map, never a second free-form OCR payload.
    source_claims: dict[str, str] = Field(default_factory=dict)

    # Screening details (telemarketer intake form). Job preference is `designations`, the agent `source_detail`.
    native_place: str | None = None
    family_member_number: str | None = None
    job_duration_preference: str | None = None
    country_preference: str | None = None
    best_time_to_contact: str | None = None
    # Checked against the admin-managed lists (services/form_options.py) when saved, not frozen here.
    service_charges_status: str = Field(default="not_discussed", min_length=1, max_length=20)
    interest_level: str | None = Field(default=None, max_length=20)
    next_follow_up_date: date | None = None

    source: Source = Source.walk_in
    source_detail: str | None = None
    resume_text: str | None = None
    ocr_data: OcrDataIn | None = None
    intake_group_id: UUID | None = None

    @model_validator(mode="before")
    @classmethod
    def camel_case_names(cls, data):
        """Accept the application form's camelCase names beside the snake_case ones (snake_case wins if both are sent)."""
        if not isinstance(data, dict):
            return data
        renamed = {}
        # "WhatsApp is the same as the phone": a flag, not a stored column. Copies the phone unless a number was sent.
        same = data.get("whatsappSameAsPhone", data.get("whatsapp_same_as_phone"))
        data = {k: v for k, v in data.items() if k not in ("whatsappSameAsPhone", "whatsapp_same_as_phone")}
        phone = data.get("phone", data.get("mobileNumber"))
        if same is True and phone and not data.get("whatsapp"):
            data["whatsapp"] = phone
        for key, value in data.items():
            snake = _FORM_ALIASES.get(key) or (re.sub(r"(?<=[a-z0-9])(?=[A-Z])", "_", key).lower() if isinstance(key, str) and key != key.lower() else key)
            if snake != key and snake in data:
                continue
            renamed[snake] = value
        return renamed

    @field_validator("name", "phone")
    @classmethod
    def trimmed(cls, raw):
        return raw.strip()

    @field_validator("whatsapp", "email", "gender", "nationality", "current_city", "passport_no", "passport_place", "source_detail",
                     "father_name", "marital_status", "current_address", "native_place", "family_member_number",
                     "job_duration_preference", "country_preference", "best_time_to_contact")
    @classmethod
    def bounded_text(cls, raw, info):
        if raw is None:
            return None
        limit = {"whatsapp": 40, "email": 255, "gender": 20, "nationality": 80, "current_city": 120,
                 "passport_no": 40, "passport_place": 120, "source_detail": 255,
                 "father_name": 200, "marital_status": 30, "current_address": 500, "native_place": 120,
                 "family_member_number": 40, "job_duration_preference": 60, "country_preference": 200,
                 "best_time_to_contact": 60}[info.field_name]
        if len(raw.strip()) > limit:
            raise ValueError(f"Use at most {limit} characters.")
        if info.field_name == "email":
            return normalize_email(raw) or None
        return raw.strip() or None

    @field_validator("job_title")
    @classmethod
    def typed_job_title(cls, raw):
        if raw is None:
            return None
        text = " ".join(raw.split())
        if len(text) > job_title_sync.job_titles.MAX_LENGTH:
            raise ValueError(f"Use at most {job_title_sync.job_titles.MAX_LENGTH} characters for the job title.")
        return text

    @field_validator("skills", "designations", "languages")
    @classmethod
    def bounded_lists(cls, values):
        if len(values) > 200 or any(len(item) > 200 for item in values):
            raise ValueError("Use at most 200 entries, each no longer than 200 characters.")
        return values

    @field_validator("source_claims")
    @classmethod
    def bounded_source_claims(cls, values):
        try:
            return normalize_source_claims(values)
        except ValueError as exc:
            raise ValueError(str(exc)) from exc

    @model_validator(mode="after")
    def dates(self):
        # A document is the evidence for a candidate saved without them; they are then flagged for review.
        if self.intake_group_id is None and not (self.name and self.phone):
            raise ValueError("Enter the candidate's name and phone number.")
        _validate_profile_relationships({key: getattr(self, key) for key in PROFILE_CHECK_FIELDS})
        return self


class DuplicateLookup(CandidateIn):
    """The live duplicate check only matches on phone, email and passport, so nothing else is required."""

    @model_validator(mode="after")
    def dates(self):
        _validate_profile_relationships({key: getattr(self, key) for key in PROFILE_CHECK_FIELDS})
        return self


class DuplicateMatch(Wire):
    id: str
    name: str
    phone: str
    dob: date | None
    owner_name: str | None
    owner_id: str | None = None
    matched_on: list[str]
    # False when the signed-in person may look at this candidate but not work on it (another recruiter's candidate).
    can_merge: bool = True


class CandidateOut(Wire):
    id: str
    name: str
    owner_id: str | None
    owner_name: str | None
    task_id: str | None
    job_title: str | None = None
    job_title_source: str | None = None


class CandidateCreate(CandidateIn):
    # Admin and MD may name the recruiter right away; empty means "the next free recruiter".
    # A staff member's own entry always goes to that staff member, so this is refused for them.
    assign_to: str | None = Field(default=None, max_length=36)


def duplicate_match(db: Session, existing: Candidate, fields: list[str], user: User) -> dict:
    """The existing candidate as the duplicate dialog shows it, including who owns it and whether `user` may combine into it."""
    owner = db.get(User, existing.owner_id) if existing.owner_id else None
    return DuplicateMatch(
        id=existing.id, name=existing.name, phone=existing.phone, dob=existing.dob,
        owner_name=owner.name if owner else None, owner_id=existing.owner_id, matched_on=fields,
        can_merge=candidate_work_refusal(db, existing, user) is None,
    ).model_dump(by_alias=True, mode="json")


def ensure_assignable(db: Session, user_id: str | None, *, allow_admin: bool = False) -> User:
    """The person a supervisor hands a candidate to: an active recruiter, or the MD (who may also hold candidates by hand), not on leave."""
    from app.services.attendance_availability import unavailable_staff_ids
    target = db.get(User, user_id) if user_id else None
    roles = (Role.staff, Role.manager, Role.admin) if allow_admin else (Role.staff, Role.manager)
    if target is None or target.role not in roles or not target.active or target.on_leave or target.id in unavailable_staff_ids(db):
        message = "Choose an active recruiter, Administrator, or MD who is not on leave" if allow_admin else "Choose an active recruiter or the MD who is not on leave"
        raise HTTPException(422, message)
    return target


def find_duplicate(db: Session, phone: str, dob: date | None, passport_no: str | None, email: str | None = None, *, lock: bool = True):
    matches = identity_matches(db, {"phone": phone, "email": email, "passport_no": passport_no}, lock=lock)
    if len(matches) > 1:
        raise HTTPException(409, "The phone, email or passport belong to different candidates. Sort out the duplicate before you merge.")
    return matches[0] if matches else None


def _check_form_choices(db: Session, body: "CandidateIn", current=None) -> None:
    """New values of the admin-managed lists must be active options; a value the candidate already has stays valid."""
    from app.services.form_options import ensure_allowed
    sent = body.model_fields_set
    for field, category in (("service_charges_status", "service_charges_status"), ("interest_level", "interest_level")):
        if field in sent:
            ensure_allowed(db, category, getattr(body, field), current=getattr(current, field, None) if current is not None else None,
                           default="not_discussed" if field == "service_charges_status" else None)
    if "source" in sent and (current is None):
        ensure_allowed(db, "candidate_source", body.source, default=Source.walk_in)


def lock_assignment_cursor(db: Session) -> AssignmentPointer:
    """Serialize candidate identity, reference and assignment decisions together."""
    # The row exists on every installation after the first save, so the normal case is ONE locking read (each statement is a
    # network round trip on the hosted database); only a brand-new database pays for the insert and the second read.
    locked = select(AssignmentPointer).where(AssignmentPointer.id == 1).with_for_update()
    pointer = db.scalar(locked)
    if pointer is None:
        db.execute(insert(AssignmentPointer).values(id=1).on_conflict_do_nothing(index_elements=["id"]))
        pointer = db.scalar(locked)
    return pointer


def next_owner(db: Session, *, pointer: AssignmentPointer | None = None, force: bool = False) -> User | None:
    """
    Strict round-robin across eligible staff, but only when the agency switched automatic assignment on
    (Agency settings, `autoAssign`, off by default). Otherwise nobody is picked and the candidate waits for a
    manual assignment. `force` is for an administrator's explicit "Assign waiting candidates" action.
     The pointer row is taken FOR UPDATE so two
    candidates arriving in the same moment cannot be handed to the same recruiter.
    """
    if not force:
        from app.services.agency_settings import auto_assign_enabled
        if not auto_assign_enabled(db):
            return None
    if pointer is None:
        pointer = lock_assignment_cursor(db)

    from app.services.attendance_availability import unavailable_staff_ids
    absent = unavailable_staff_ids(db)

    # The pointer is located in the FULL staff ring (not only the eligible subset), so a
    # pointer user who has since gone on leave / switched auto-assign off / been deactivated
    # still marks a position: we continue with the next eligible person after that position
    # instead of restarting at the top (which would hand the first person two in a row and
    # skip the one after the pointer). Deactivated staff stay in the ring for the same reason.
    ring = list(db.scalars(select(User).where(User.role == Role.staff, not_deleted_user()).order_by(User.created_at, User.id)))
    absent = set(absent)

    def is_eligible(u: User) -> bool:
        return bool(u.active and u.receives_auto_assign and not u.on_leave and u.id not in absent)

    if not any(is_eligible(u) for u in ring):
        return None

    ids = [u.id for u in ring]
    # If the pointer user no longer exists at all (hard-deleted/FK nulled) or was never set,
    # there is no position to continue from, so start at the first eligible person.
    start = ids.index(pointer.last_user_id) + 1 if pointer.last_user_id in ids else 0
    nxt = None
    for step in range(len(ring)):
        candidate = ring[(start + step) % len(ring)]
        if is_eligible(candidate):
            nxt = candidate
            break

    pointer.last_user_id = nxt.id
    return nxt


@router.post("", response_model=CandidateOut, status_code=status.HTTP_201_CREATED)
def create_candidate(
    body: CandidateCreate,
    db: Session = Depends(get_db),
    user: User = Depends(current_user),
) -> CandidateOut:
    return create_candidate_record(body, db, user)


def create_candidate_record(body: CandidateCreate, db: Session, user: User, *, commit: bool = True,
                            defer_assignment: bool = False) -> CandidateOut:
    """Shared transactional creation; lead conversion commits its verified source and link together.

    ``defer_assignment`` is deliberately internal-only.  A reviewed document
    intake may be a real current candidate before a recruiter has been chosen;
    it stays in Data Bank / needs review without an application, stage or task.
    The public create endpoint retains its existing automatic assignment.
    """
    pointer = lock_assignment_cursor(db)
    _check_form_choices(db, body)
    intake_jobs = lock_intake_group(db, body.intake_group_id, user.id)
    recovered = saved_candidate(db, intake_jobs, user)
    if recovered is not None:
        owner = db.get(User, recovered.owner_id) if recovered.owner_id else None
        task_id = db.scalar(select(Task.id).where(Task.candidate_id == recovered.id, Task.kind == TaskKind.initial_call))
        return CandidateOut(id=recovered.id, name=recovered.name,
                            owner_id=recovered.owner_id, owner_name=owner.name if owner else None, task_id=task_id)
    match = find_duplicate(db, body.phone, body.dob, body.passport_no, body.email)
    if match is not None:
        existing, fields = match
        raise HTTPException(
            status.HTTP_409_CONFLICT,
            {"message": f"Duplicate found — {' and '.join(fields)} already on file.",
             "candidate": duplicate_match(db, existing, fields, user)},
        )

    # A candidate row is written only for a real identity: a name that is not the placeholder, and a phone, email or passport
    # number. A document that could not be read stays in the saved uploads; the person types the details and saves again.
    from app.services.candidate_review import candidate_refusal
    refusal = candidate_refusal({"name": body.name, "phone": body.phone, "email": body.email, "passport_no": body.passport_no})
    if refusal:
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY, refusal)

    # Who gets the candidate. A staff member who adds a candidate works it: it is assigned to them and the
    # round-robin is left alone (an MD, being admin-level, follows the admin path below). Only an admin or MD may name a recruiter, or leave it to the next free one.
    requested = getattr(body, "assign_to", None)
    # Client staff routing (see services/client_routing.py): a designation that an open order of a client with allocated staff
    # asks for goes to the least-loaded of that staff. An admin's or MD's explicit choice always wins.
    if defer_assignment:
        owner = None
    elif not is_admin_level(user):  # only an admin or MD hands a candidate to someone else; a recruiter's own add is theirs
        if requested and requested != user.id:
            raise HTTPException(403, "A candidate you add is assigned to you. Only an admin or MD can choose another recruiter.")
        owner = client_routing.route_new_candidate(db, body.designations, keep_user_id=user.id) or user
    elif requested:
        owner = ensure_assignable(db, requested)
    else:
        owner = client_routing.route_new_candidate(db, body.designations) or next_owner(db, pointer=pointer)

    ocr_data = body.ocr_data.stored() if body.ocr_data else {}
    # Saved from a document that gave a name and an email or passport but no phone: kept, and flagged for a person to complete.
    incomplete = not body.phone

    candidate = Candidate(
        ref=new_candidate_ref(),
        name=body.name.strip(),
        phone=body.phone,
        dob=body.dob,
        whatsapp=body.whatsapp,
        email=body.email.strip().lower() if body.email else None,
        gender=body.gender,
        nationality=body.nationality,
        current_city=body.current_city,
        languages=body.languages,
        passport_no=body.passport_no.strip().upper() if body.passport_no else None,
        passport_issue=body.passport_issue,
        passport_expiry=body.passport_expiry,
        passport_place=body.passport_place,
        designations=body.designations,
        total_experience=body.total_experience,
        gulf_experience=body.gulf_experience,
        skills=body.skills,
        expected_salary=body.expected_salary,
        source_claims=body.source_claims,
        **form_fx.form_columns_from(body),
        source=body.source,
        source_detail=body.source_detail,
        status=CandidateStatus.new if owner and not incomplete else CandidateStatus.needs_review,
        needs_review=owner is None or incomplete,
        owner_id=owner.id if owner else None,
        intake_owner_id=owner.id if owner else None,
        created_by=user.id,
        # The scanned resume's own text when there is one; it is what the Data Bank
        # searches, and far more of it than the form's summary line.
        resume_text=resume_text_from(ocr_data) or body.resume_text,
        ocr_data=ocr_data or None,
    )
    for key, val in normalize_candidate_values({"skills": body.skills, "designations": body.designations, "languages": body.languages,
                                               "phone": body.phone, "whatsapp": body.whatsapp,
                                               "email": body.email, "passport_no": body.passport_no}).items():
        setattr(candidate, key, val)
    if not ocr_data:
        # Typed by hand: protect the form values from later document reads. (With OCR output, form_sync stamps the
        # ones that equal what the document says as "extracted"; anything the person changed stays unmarked, i.e. kept.)
        form_fx.mark_manual(candidate, [column for column in form_fx.SPECS if column in body.model_fields_set and column not in ("education", "work_history")
                                        or column in ("education", "work_history") and getattr(body, column)])
    if "job_title" in body.model_fields_set:
        job_title_sync.set_title(db, candidate, body.job_title)
    db.add(candidate)
    db.flush()
    job_title, job_title_source = candidate.job_title, candidate.job_title_source   # worked out by the flush (or typed)
    bind_intake(intake_jobs, candidate.id)
    if candidate.next_follow_up_date:
        from app.services.application_form import sync_follow_up_todo
        sync_follow_up_todo(db, candidate)
    from app.services.whatsapp_chat import link_conversations_for_candidate
    link_conversations_for_candidate(db, candidate)

    task_id: str | None = None
    if owner is not None:
        started = datetime.now(timezone.utc)
        task = Task(
            kind=TaskKind.initial_call,
            title="Initial call: confirm interest",
            candidate_id=candidate.id,
            owner_id=owner.id,
            created_at=started, sla_started_at=started, due_at=started + timedelta(hours=48),
        )
        db.add(task)
        db.flush()
        task_id = task.id

    # The owner is told the candidate is theirs (not when they made it themselves); admins and MDs hear only about a
    # candidate nobody could take. The person who created it is never notified of their own action.
    from app.services.assignment_notifications import notify_new_candidate
    notify_new_candidate(db, candidate, owner, actor_id=user.id, actor_name=user.name)

    db.add(
        AuditEntry(
            actor_id=user.id,
            action="Created candidate",
            target=candidate.name,
            entity_type="candidate",
            entity_id=candidate.id,
        )
    )
    if commit:
        db.commit()
    else:
        db.flush()

    return CandidateOut(
        id=candidate.id,
        name=candidate.name,
        owner_id=owner.id if owner else None,
        owner_name=owner.name if owner else None,
        task_id=task_id,
        job_title=job_title,
        job_title_source=job_title_source,
    )


@router.get("/{candidate_id}/ocr")
def candidate_ocr(
    candidate_id: str,
    response: Response,
    db: Session = Depends(get_db),
    user: User = Depends(current_user),
) -> dict[str, Any]:
    """
    The Veris output stored when the candidate was entered, for the profile's resume
    sections. Fetched on its own because the bootstrap carries every candidate and
    never needs it. A candidate entered by hand has none, which is an empty object.

    Admin, MD and the candidate's owner get the stored payload exactly. For anyone
    else the Aadhaar number, VID and enrolment id (also where they occur in the Aadhaar
    page text) keep only their last four digits. Documents
    of a kind beyond the first are under `additional_documents` as `{kind: raw, "_source": {...}}`.
    Each kind holds the verbatim Veris result; our provenance for it is in `_sources[kind]`.
    Rows saved earlier keep their old shape (provenance keys inside each document).
    """
    # One narrow read: loading the whole candidate and then its deferred ocr_data was two round trips.
    candidate = db.execute(select(Candidate.owner_id, Candidate.ocr_data).where(Candidate.id == candidate_id)).one_or_none()
    if candidate is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Candidate not found")
    response.headers["Cache-Control"] = "private, no-store"
    stored = candidate.ocr_data or {}
    if is_admin_level(user) or (candidate.owner_id and candidate.owner_id == user.id):
        return stored
    return mask_aadhaar_identifiers(stored)


_AADHAAR_ID_KEYS = ("aadhaar_number", "vid", "enrollment_id")
_LONG_DIGITS = re.compile(r"(?<!\d)(\d[\d ]{9,18}\d)(?!\d)")


def _mask_digits(value: str) -> str:
    """Every digit but the last four hidden; spacing is kept so the shape still reads."""
    total = sum(c.isdigit() for c in value)
    seen = 0
    out = []
    for char in value:
        if char.isdigit():
            seen += 1
            out.append(char if seen > total - 4 else "X")
        else:
            out.append(char)
    return "".join(out)


def _mask_text(value):
    if not isinstance(value, str):
        return value
    return _LONG_DIGITS.sub(lambda m: _mask_digits(m.group(1)) if sum(c.isdigit() for c in m.group(1)) in (12, 16) else m.group(0), value)


def _mask_aadhaar_document(document):
    if not isinstance(document, dict):
        return document
    masked = copy.deepcopy(document)
    identity = masked.get("aadhaar")
    if isinstance(identity, dict):
        for key in _AADHAAR_ID_KEYS:
            if isinstance(identity.get(key), str):
                identity[key] = _mask_digits(identity[key])
    for page in masked.get("pages") or []:
        if isinstance(page, dict):
            for key in ("text", "html"):
                page[key] = _mask_text(page.get(key))
            for line in page.get("lines") or []:
                if isinstance(line, dict):
                    original = line.get("text")
                    line["text"] = _mask_text(original)
                    if line["text"] != original:
                        # The digits also sit word by word; hide every group but the last.
                        numeric = [w for w in line.get("words") or [] if isinstance(w, dict) and str(w.get("text", "")).isdigit()]
                        for word in numeric[:-1]:
                            word["text"] = "X" * len(word["text"])
    return masked


def mask_aadhaar_identifiers(stored: dict) -> dict:
    result = dict(stored)
    if "aadhaar" in result:
        result["aadhaar"] = _mask_aadhaar_document(result["aadhaar"])
    if isinstance(result.get("additional_documents"), list):
        result["additional_documents"] = [
            {**entry, "aadhaar": _mask_aadhaar_document(entry["aadhaar"])} if isinstance(entry, dict) and "aadhaar" in entry else entry
            for entry in result["additional_documents"]
        ]
    return result


@router.post("/check-duplicate")
def check_duplicate(
    body: DuplicateLookup,
    db: Session = Depends(get_db),
    user: User = Depends(current_user),
) -> dict[str, Any]:
    """Same rule as the save, so the form can warn before the user finishes typing. A read only: it takes no row locks."""
    match = find_duplicate(db, body.phone, body.dob, body.passport_no, body.email, lock=False)
    if match is None:
        return {"duplicate": False}
    existing, fields = match
    return {"duplicate": True, "matched_on": fields, "candidate": duplicate_match(db, existing, fields, user)}


ALLOCATION_REQUEST_ACTION = "Requested candidate allocation"
ALLOCATION_REQUEST_WINDOW = timedelta(hours=24)
ALLOCATION_REQUESTS_PER_HOUR = 30  # new requests one staff member may send across all candidates


@router.post("/{candidate_id}/request-allocation")
def request_allocation(candidate_id: str, db: Session = Depends(get_db), user: User = Depends(require_role(Role.staff))):
    """A staff member asks the admins for a candidate who is not theirs (unassigned, or another recruiter's).

    Every active admin gets one in-app notice linking to the candidate, and the request is written to the audit trail.
    The admin then allocates through the ordinary Assign flow. The same person asking again for the same candidate within
    24 hours changes nothing and answers `alreadyRequested: true`, so a double click or an impatient staff member cannot spam."""
    candidate = db.scalar(select(Candidate).where(Candidate.id == candidate_id).with_for_update())
    if candidate is None:
        raise HTTPException(404, "Candidate not found")
    if candidate.owner_id == user.id:
        raise HTTPException(409, "This candidate is already assigned to you.")
    since = datetime.now(timezone.utc) - ALLOCATION_REQUEST_WINDOW
    already = db.scalar(select(AuditEntry.id).where(
        AuditEntry.actor_id == user.id, AuditEntry.action == ALLOCATION_REQUEST_ACTION,
        AuditEntry.entity_type == "candidate", AuditEntry.entity_id == candidate.id, AuditEntry.at >= since).limit(1))
    if already:
        return {"requested": True, "alreadyRequested": True, "notified": 0}
    admins = list(db.scalars(select(User.id).where(User.active.is_(True), User.role.in_(ADMIN_LEVEL_ROLES)).order_by(User.id)))
    if not admins:  # nothing is written, so a request made once an admin exists is not answered "already requested"
        raise HTTPException(503, "No admin is available to receive requests right now. Try again later.")
    hour_ago = datetime.now(timezone.utc) - timedelta(hours=1)
    if (db.scalar(select(func.count()).select_from(AuditEntry).where(
            AuditEntry.actor_id == user.id, AuditEntry.action == ALLOCATION_REQUEST_ACTION, AuditEntry.at >= hour_ago)) or 0) >= ALLOCATION_REQUESTS_PER_HOUR:
        raise HTTPException(429, "You have sent a lot of requests in the last hour. Wait a little before asking for more candidates.")
    holder = db.scalar(select(User.name).where(User.id == candidate.owner_id)) if candidate.owner_id else None
    for admin_id in admins:
        db.add(Notification(user_id=admin_id, kind="candidate_request", title="A recruiter is asking for a candidate",
                            detail=f"{user.name} asked you to assign {candidate.name} to them. "
                                   + (f"The candidate is with {holder} now." if holder else "The candidate is not assigned to anyone yet.")
                                   + " Open the candidate to assign a recruiter.",
                            link_to=f"/candidates/{candidate.id}/application"))
    db.add(AuditEntry(actor_id=user.id, action=ALLOCATION_REQUEST_ACTION, target=candidate.name, entity_type="candidate", entity_id=candidate.id,
                      meta={"requestedBy": user.id, "currentOwnerId": candidate.owner_id, "notified": len(admins)}))
    db.commit()
    return {"requested": True, "alreadyRequested": False, "notified": len(admins)}


@router.post("/{candidate_id}/merge", response_model=CandidateOut)
def merge_candidate(candidate_id: str, body: CandidateIn, db: Session = Depends(get_db), user: User = Depends(current_user)):
    lock_assignment_cursor(db)
    # Attachments take candidate -> document job locks. Keep the same ordering
    # when an existing candidate is merged with a saved intake.
    candidate = db.scalar(select(Candidate).where(Candidate.id == candidate_id).with_for_update())
    if not candidate:
        raise HTTPException(404, "Candidate not found.")
    # Combining adds documents and fills empty fields of someone's candidate, so it is work on that
    # candidate: the assigned recruiter, an MD or an admin. Anyone else is told who owns it.
    ensure_can_work_candidate(candidate, user, db)
    intake_jobs = lock_intake_group(db, body.intake_group_id, user.id)
    recovered_id = saved_candidate_id(intake_jobs)
    if recovered_id is not None and recovered_id != candidate_id:
        raise HTTPException(409, "These documents already belong to another saved candidate.")
    if recovered_id is not None:
        owner = db.get(User, candidate.owner_id) if candidate.owner_id else None
        return CandidateOut(id=candidate.id, name=candidate.name, owner_id=candidate.owner_id,
                            owner_name=owner.name if owner else None, task_id=None)
    matches = identity_matches(db, body.model_dump())
    if len(matches) != 1 or matches[0][0].id != candidate.id:
        raise HTTPException(409, "This candidate has changed. Check for duplicates again before you merge.")
    if candidate.dob and body.dob and candidate.dob != body.dob:
        raise HTTPException(409, "The date of birth does not match the existing record. Check the documents before you merge.")
    values = body.model_dump(exclude={"ocr_data", "source", "source_detail", "intake_group_id", "job_title"})
    combined = {key: getattr(candidate, key) for key in PROFILE_CHECK_FIELDS}
    for key in PROFILE_CHECK_FIELDS:
        if combined[key] in (None, "") and values.get(key) not in (None, ""):
            combined[key] = values[key]
    try:
        _validate_profile_relationships(combined)
    except ValueError as exc:
        raise HTTPException(409, f"These details conflict with the retained candidate profile: {exc}") from exc
    changed = enrich_empty(candidate, values, body.ocr_data.stored() if body.ocr_data else None)
    bind_intake(intake_jobs, candidate.id)
    db.add(AuditEntry(actor_id=user.id, action="Merged candidate entry", target=candidate.name, entity_type="candidate", entity_id=candidate.id,
                      meta={"filled_fields": changed, "merged_by": user.name, "owner_id": candidate.owner_id}))
    db.commit()
    owner_user = db.get(User, candidate.owner_id) if candidate.owner_id else None
    return CandidateOut(id=candidate.id, name=candidate.name, owner_id=candidate.owner_id,
                        owner_name=owner_user.name if owner_user else None, task_id=None)


class CandidateCorrection(CandidateIn):
    mark_reviewed: bool = False

    @model_validator(mode="after")
    def dates(self):
        _validate_profile_relationships({key: getattr(self, key) for key in PROFILE_CHECK_FIELDS}, self.model_fields_set)
        return self


@router.patch("/{candidate_id}")
def correct_candidate(candidate_id: str, body: CandidateCorrection, db: Session = Depends(get_db), user: User = Depends(current_user)):
    if body.intake_group_id is not None:
        raise HTTPException(422, "Open the saved upload from Add Candidate before you attach its documents.")
    lock_assignment_cursor(db)
    candidate = db.scalar(select(Candidate).where(Candidate.id == candidate_id).with_for_update())
    if not candidate:
        raise HTTPException(404, "Candidate not found.")
    # In the Data Bank a recruiter edits (and may clear the review of) any candidate, as an Admin or MD does.
    ensure_can_edit_candidate(candidate, user, db)
    _check_form_choices(db, body, candidate)
    if identity_matches(db, body.model_dump(), exclude_id=candidate.id):
        raise HTTPException(409, "The corrected phone, email or passport already belongs to another candidate.")
    if body.mark_reviewed and not candidate.owner_id:
        raise HTTPException(422, "Give this candidate to a recruiter who can take them before you clear the review.")
    # Patch only explicitly sent editable fields. Ownership, source provenance and
    # OCR evidence are never replaced by a profile correction.
    changes = normalize_candidate_values(body.model_dump(exclude_unset=True, exclude={"source", "source_detail", "ocr_data", "mark_reviewed", "intake_group_id", "job_title"}))
    try:
        _validate_profile_relationships({key: changes.get(key, getattr(candidate, key)) for key in PROFILE_CHECK_FIELDS})
    except ValueError as exc:
        raise HTTPException(422, str(exc)) from exc
    before = {key: getattr(candidate, key) for key in changes}
    # The interest level and the follow-up date are process work (the follow-up date writes a to-do on the owner's list): a recruiter
    # editing someone else's Data Bank candidate may correct the profile, but not these (same rule as the application form).
    if not is_admin_level(user) and candidate.owner_id != user.id and any(
            key in changes and (changes[key] or None) != (before[key] or None) for key in ("interest_level", "next_follow_up_date")):
        raise HTTPException(403, "Only the candidate's recruiter, an Admin or an MD can change the interest level or the follow-up date.")
    for key in ("name", "phone"):
        if key in changes and not changes[key] and before[key] not in ("", UNNAMED):
            raise HTTPException(422, f"The candidate's {'name' if key == 'name' else 'phone number'} cannot be removed. Replace it instead.")
    for key, val in changes.items():
        setattr(candidate, key, val)
    # A person corrected these, so a later document read must leave them alone.
    form_fx.mark_manual(candidate, [key for key in changes if key in form_fx.SPECS and before[key] != changes[key]])
    if "next_follow_up_date" in changes or "owner_id" in changes:
        from app.services.application_form import sync_follow_up_todo
        sync_follow_up_todo(db, candidate)
    if body.mark_reviewed:
        candidate.needs_review = False
        if candidate.status == CandidateStatus.needs_review:
            candidate.status = CandidateStatus.new
    changed = [key for key in changes if before[key] != changes[key]]
    title_before = candidate.job_title
    if "job_title" in body.model_fields_set and job_title_sync.set_title(db, candidate, body.job_title):
        changed.append("job_title")
    meta = {"changed_fields": changed, "review_completed": body.mark_reviewed}
    if "job_title" in changed:
        meta["job_title"] = {"from": title_before, "to": candidate.job_title or None, "typed": candidate.job_title_source == "manual"}
    db.add(AuditEntry(actor_id=user.id, action="Corrected candidate", target=candidate.name, entity_type="candidate", entity_id=candidate.id,
                      meta=meta))
    db.commit()
    return {"id": candidate.id, "needsReview": candidate.needs_review, "jobTitle": candidate.job_title, "jobTitleSource": candidate.job_title_source}


# ----------------------------------------------------------------- deletion
#
# Admin and MD; a recruiter only for a Data Bank candidate. A candidate on an order (active) or with a deployed placement is never
# deleted: the order's filled count and the placement record must stay. Everything else
# goes in one transaction. Tables that declare ON DELETE CASCADE from the candidate or
# its applications/tasks (applications, application stages, tasks, task remarks, task
# SLA events, leave-cover items) are removed by the database. The tables below have a
# plain foreign key, so they are handled here or the delete would fail:
#   - kept, link cleared: mail messages, WhatsApp messages and conversations, email
#     intake jobs, multi-person document groups (the mail and chats stay in the inbox)
#   - removed: stored documents (all versions), manual upload jobs, notifications and
#     to-do links that pointed at the candidate or its tasks
# The audit trail is kept, and records that the candidate was deleted. The round-robin
# pointer holds a user, not a candidate, so it is untouched.

def _files_still_used(db: Session, keys: set[str]) -> set[str]:
    """Stored objects that another record (mail, WhatsApp, drafts, other documents) still points at. One statement."""
    columns = (Attachment.object_key, MailAttachment.object_key, WhatsAppMessage.object_key,
               WhatsAppSendAttempt.object_key, DocumentExtractionJob.object_key, MailDraftAttachment.object_key)
    probe = union_all(*(select(column.label("k")).where(column.in_(keys)) for column in columns)).subquery()
    return set(db.scalars(select(probe.c.k).distinct()))


def _remove_stored_files(bind, audit_id: str, keys: set[str]) -> None:
    """
    Best effort, after the commit and after the response (a background task with its own short session).
    A storage problem must never undo or fail the delete; what could not be removed is written to the audit entry.
    """
    leftover: list[str] = []
    with Session(bind, expire_on_commit=False) as db:
        try:
            shared = _files_still_used(db, keys)
        except Exception:  # noqa: BLE001
            logger.exception("Could not check which stored files of a deleted candidate are still in use")
            db.rollback()
            shared, leftover, keys = set(), sorted(keys), set()
        settings = get_settings()
        for key in sorted(keys - shared):
            try:
                document_storage.delete_bytes(settings, key)
            except Exception:  # noqa: BLE001
                logger.exception("Could not remove stored file %s of a deleted candidate", key)
                leftover.append(key)
        if leftover:
            try:
                entry = db.get(AuditEntry, audit_id)
                entry.meta = {**(entry.meta or {}), "storageLeftover": leftover}
                db.commit()
            except Exception:  # noqa: BLE001
                logger.exception("Could not record the leftover stored files of a deleted candidate")
                db.rollback()


def _delete_candidate_rows(db: Session, candidate_id: str, *, audit_id: str, actor_id: str, target: str, ref: str,
                           applications: int, withdrawn_from: tuple[str, ...] = ()):
    """
    Everything that must change for one delete, as ONE statement (data-modifying CTEs; the database checks the
    foreign keys when the statement ends, so the order of the parts does not matter). Hosted PostgreSQL costs a
    round trip per statement, so this replaces what used to be about twenty. Returns (documents, tasks, stored keys).
    """
    app_ids = select(Application.id).where(Application.candidate_id == candidate_id)
    docs = select(Attachment.id, Attachment.object_key).where(or_(
        (Attachment.entity_type == "candidate") & (Attachment.entity_id == candidate_id),
        (Attachment.entity_type == "application") & Attachment.entity_id.in_(app_ids),
    )).cte("doc_rows")
    tasks = select(Task.id).where(Task.candidate_id == candidate_id).cte("task_rows")
    jobs = select(DocumentExtractionJob.object_key).where(DocumentExtractionJob.candidate_id == candidate_id).cte("job_rows")

    parts = []
    # Records that keep existing but must stop pointing at this candidate.
    for model in (MailMessage, WhatsAppMessage, WhatsAppConversation, EmailIngestionJob):
        parts.append(update(model).where(model.candidate_id == candidate_id).values(candidate_id=None)
                     .returning(model.id).cte(f"clear_{model.__tablename__}"))
    parts.append(update(DocumentPersonGroup).where(DocumentPersonGroup.candidate_id == candidate_id)
                 .values(candidate_id=None, fields={}).returning(DocumentPersonGroup.id).cte("clear_groups"))
    link = f"/candidates/{candidate_id}"
    parts.append(update(TodoItem).where(TodoItem.link_to == link).values(link_to=None, link_label=None)
                 .returning(TodoItem.id).cte("clear_todos"))
    parts.append(delete(Notification).where(or_(
        Notification.link_to == link,
        Notification.link_to.in_(select(func.concat("/tasks?task=", tasks.c.id))),
    )).returning(Notification.id).cte("drop_notifications"))
    # Documents: whatever points at them (other people's extraction jobs), then the jobs of this candidate, then the documents.
    parts.append(update(DocumentExtractionJob)
                 .where(DocumentExtractionJob.attachment_id.in_(select(docs.c.id)),
                        DocumentExtractionJob.candidate_id.is_distinct_from(candidate_id))
                 .values(attachment_id=None).returning(DocumentExtractionJob.id).cte("clear_job_documents"))
    parts.append(delete(DocumentExtractionJob).where(DocumentExtractionJob.candidate_id == candidate_id)
                 .returning(DocumentExtractionJob.id).cte("drop_jobs"))
    parts.append(delete(Attachment).where(Attachment.id.in_(select(docs.c.id)))
                 .returning(Attachment.id).cte("drop_documents"))
    # Applications, stages, tasks, remarks and SLA events follow by ON DELETE CASCADE.
    parts.append(delete(Candidate).where(Candidate.id == candidate_id).returning(Candidate.id).cte("drop_candidate"))

    documents = select(func.count()).select_from(docs).scalar_subquery()
    task_count = select(func.count()).select_from(tasks).scalar_subquery()
    meta = ["ref", ref, "documents", documents, "applications", applications, "tasks", task_count]
    if withdrawn_from:
        # The order(s) the candidate was taken off in the same step (explicit admin override).
        meta += ["withdrawnFromOrders", func.jsonb_build_array(*[literal(order_ref) for order_ref in withdrawn_from])]
    audit = insert(AuditEntry).from_select(
        ["id", "actor_id", "action", "target", "entity_type", "entity_id", "meta"],
        select(literal(audit_id), literal(actor_id), literal("Deleted candidate"), literal(target), literal("candidate"),
               literal(candidate_id), func.jsonb_build_object(*meta)),
    ).returning(AuditEntry.id).cte("audit_row")
    parts.append(audit)

    keys = union(select(docs.c.object_key.label("k")), select(jobs.c.object_key.label("k"))).subquery()
    stored = select(func.array_agg(keys.c.k)).where(keys.c.k.is_not(None)).scalar_subquery()
    statement = select(documents, task_count, stored).add_cte(*parts)
    count_documents, count_tasks, stored_keys = db.execute(statement).one()
    return count_documents, count_tasks, set(stored_keys or ())


@router.delete("/{candidate_id}")
def delete_candidate(candidate_id: str, background: BackgroundTasks,
                     withdraw_from_orders: bool = Query(False, alias="withdrawFromOrders"),
                     db: Session = Depends(get_db), user: User = Depends(current_user)) -> dict:
    # Admin and MD may delete any candidate. A recruiter may delete a candidate who is in the Data Bank (no active or
    # deployed placement: `in_data_bank`, read on the server under the same lock as the delete), whoever owns them;
    # anyone in an active process or travelled stays admin/MD-only, and so does `withdrawFromOrders`.
    # `?withdrawFromOrders=true` is the admin's explicit "take them off the order(s) and delete" confirmation: a candidate
    # on an ACTIVE order is then deleted too. Without it (the default) such a candidate is refused. A deployed placement
    # and any invoice/payment history are kept on record either way.
    # Five statements and one commit (the hosted database costs a round trip each):
    # cursor lock, candidate lock, candidate/placements read, financial retention check, then the whole delete.
    # Same lock order as a profile correction: assignment cursor, then the candidate.
    # (The cursor row is nearly always there: lock it with the one SELECT; create it only on a brand new database.)
    admin_level = is_admin_level(user)
    if withdraw_from_orders and not admin_level:
        raise HTTPException(status.HTTP_403_FORBIDDEN, "Only an Admin or MD can take a candidate off an order and delete them.")
    if db.scalar(select(AssignmentPointer.id).where(AssignmentPointer.id == 1).with_for_update()) is None:
        lock_assignment_cursor(db)
    # Lock the candidate in its own statement first: a statement that WAITS for the lock re-checks only the locked row, so the
    # placements and the Data Bank test below must be read by a new statement, after the lock is ours. Otherwise a mapping
    # committed while we waited would be missed and a recruiter could delete a candidate who has just been put on an order.
    if db.scalar(select(Candidate.id).where(Candidate.id == candidate_id).with_for_update()) is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Candidate not found")
    rows = db.execute(
        # source_detail reads "Bulk import" for an import, also when a referral agency has since replaced that text: the audit trail
        # (same statement, no extra round trip) says it was imported.
        select(Candidate.name, Candidate.ref, Application.id, Application.status, order_label_sql(Designation.title, Company.name),
               case((exists().where(AuditEntry.action.like("Imported candidate with documents%"),
                                    or_(and_(AuditEntry.entity_type == "candidate", AuditEntry.entity_id == Candidate.id),
                                        and_(AuditEntry.entity_type == "application", AuditEntry.entity_id == Application.id))), "Bulk import"),
                    else_=Candidate.source_detail), Order.id, in_data_bank(Candidate))
        .select_from(Candidate)
        .outerjoin(Application, Application.candidate_id == Candidate.id)
        .outerjoin(Order, Order.id == Application.order_id)
        .outerjoin(Designation, Designation.id == Order.designation_id)
        .outerjoin(Company, Company.id == Order.company_id)
        .where(Candidate.id == candidate_id)
        .with_for_update(of=Candidate)
    ).all()
    if not rows:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Candidate not found")
    if not admin_level and not rows[0][7]:
        raise HTTPException(status.HTTP_403_FORBIDDEN,
                            "A recruiter can delete a candidate only while they are in the Data Bank. This candidate is on an "
                            "order or has travelled, so only an Admin or MD can delete them.")

    placements = [(state, order_ref) for _, _, application_id, state, order_ref, _, _, _ in rows if application_id is not None]
    # An imported candidate without financial history can be taken back out (an import may need
    # redoing); anyone else on an order, or deployed, is kept on record.
    imported = rows[0][5] == "Bulk import"
    if not imported:
        if not withdraw_from_orders and any(state is ApplicationStatus.active for state, _ in placements):
            raise HTTPException(status.HTTP_409_CONFLICT, "This candidate is still on an order. Remove them from the order first.")
        deployed = next((order_ref for state, order_ref in placements if state is ApplicationStatus.deployed), None)
        if deployed:
            raise HTTPException(status.HTTP_409_CONFLICT,
                                f"This candidate was deployed through {deployed}, and a deployed placement is kept on record. They cannot be deleted.")
    # A fresh statement after acquiring the candidate lock sees any invoice/receipt committed while
    # the lock was being awaited. Invoice and receipt writes take this same candidate lock first.
    financial_history = db.scalar(select(exists().where(
        CandidateInvoice.candidate_id == candidate_id,
        or_(CandidateInvoice.number.is_not(None), exists().where(InvoicePayment.invoice_id == CandidateInvoice.id)),
    )))
    if financial_history:
        raise HTTPException(status.HTTP_409_CONFLICT,
                            "This candidate has a reserved or issued invoice, or recorded payments. Keep the candidate and financial history on record.")
    order_ids = {order_id for _, _, application_id, _, _, _, order_id, _ in rows if application_id is not None and order_id}

    name, ref = rows[0][0], rows[0][1]
    audit_id = _uuid()
    withdrawn = tuple(sorted({order_ref for state, order_ref in placements
                              if state is ApplicationStatus.active and order_ref})) if withdraw_from_orders else ()
    documents, tasks, stored_keys = _delete_candidate_rows(
        db, candidate_id, audit_id=audit_id, actor_id=user.id, target=name, ref=ref, applications=len(placements),
        withdrawn_from=withdrawn)
    # Imported: every order they were on. Otherwise only the order(s) just withdrawn from (a closed placement never counted).
    sync_ids = order_ids if imported else (
        {order_id for _, _, application_id, state, _, _, order_id, _ in rows
         if application_id is not None and order_id and state is ApplicationStatus.active} if withdrawn else set())
    if sync_ids:
        # A placement that is gone no longer fills an opening: an order that was Filled by it opens again.
        from app.api.routers.applications import _sync_order
        for order in db.scalars(select(Order).where(Order.id.in_(sync_ids)).with_for_update()):
            _sync_order(db, order)
    db.commit()

    if stored_keys:
        # After the commit and after the response: object storage can be slow, and its failure must not matter here.
        background.add_task(_remove_stored_files, db.get_bind(), audit_id, stored_keys)
    return {"deleted": {"candidates": 1, "documents": documents, "applications": len(placements)}}
