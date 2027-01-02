"""Bounded Data Bank query and export use the same parameterized predicates."""
import json
import re
from dataclasses import dataclass, field, replace
from datetime import date, datetime, time, timedelta
from typing import Literal
from zoneinfo import ZoneInfo
from fastapi import HTTPException
from sqlalchemy import String, and_, case, cast, exists, func, literal_column, or_, select, true
from sqlalchemy.orm import aliased, defer, undefer
from sqlalchemy.orm.attributes import set_committed_value
from app.api.schemas import CandidateOut
from app.core.config import get_settings
from app.db.models import Application, ApplicationStatus, Attachment, AuditEntry, Candidate, CandidateStatus, Client, ClosureReason, Company, Designation, FormOption, Order, Source, User
from app.domain.stages import STAGES, TOTAL_STAGES, stage_by_no
from app.services import agency_settings
from app.services.candidate_identity import normalize_phone, normalized_labels
from app.services.job_titles import TITLES
from app.services.daily_work import DECLINE_CLOSURES, NOT_OUTCOMES, _last_application, _outcome_conditions
from app.services.phone_format import format_phone
from app.services.agency_display import agency_display_expression
from app.services.order_label import order_label_sql
from app.services.parallel_reads import parallel_reads
from app.services.report_exports import xlsx_rows

Pool = Literal["all", "unmapped", "not_interested", "unassigned", "needs_review", "declined", "rejected"]
OUTCOME_POOLS = ("declined", "rejected")
STATUS_LABELS = {"new": "New", "in_process": "In process", "not_interested": "Not interested", "deployed": "Travelled", "needs_review": "Needs review"}
UNASSIGNED_LABEL = "Needs assignment"
# Extra column_filters keys: a range on Experience (whole years) and on Date added (YYYY-MM-DD, agency timezone).
# "experience" (exact years) and "added" (one day, or text) keep working as before.
RANGE_KEYS = {"experience_min", "experience_max", "added_from", "added_to"}
SOURCE_LABELS = {"email": "Email", "whatsapp": "WhatsApp", "walk_in": "Walk-in", "referral": "Referral", "other": "Other"}
SERVICE_CHARGE_ORDER = ("agreed", "pending", "declined", "not_discussed")
INTEREST_ORDER = ("more_interested", "interested", "somewhat_interested", "not_interested")
MAX_SEARCH_TERMS = 10
CATALOGUE_TITLE_KEYS = frozenset(title.lower() for title in TITLES)
ISO_DAY = re.compile(r"^\d{4}-\d{2}-\d{2}$")


def agency_midnight(value: str, label: str, days: int = 0) -> datetime:
    """Midnight at the start of the given calendar day (plus `days`) in the agency timezone, as an aware datetime."""
    try:
        day = date.fromisoformat(value.strip())
    except ValueError:
        raise HTTPException(422, f"{label} must be a date written as YYYY-MM-DD.")
    return datetime.combine(day + timedelta(days=days), time.min, tzinfo=ZoneInfo(get_settings().agency_timezone))


def whole_years(value: str, label: str) -> int:
    try:
        years = int(value.strip())
    except ValueError:
        raise HTTPException(422, f"{label} must be a whole number of years.")
    if years < 0 or years > 80:
        raise HTTPException(422, f"{label} must be between 0 and 80 years.")
    return years


@dataclass
class Search:
    q: str = ""
    pool: str = "all"
    skills: list[str] = field(default_factory=list)
    skill_mode: str = "all"
    missing_skills: bool = False
    column_filters: str = "{}"
    sort: str = "new_first"
    direction: str = "desc"
    staff: str | None = None
    # Only candidates still at the "New" status (not yet mapped to an order or worked): the staff default view.
    fresh: bool = False
    designation: str = ""
    min_experience: float | None = None
    passport: str = "any"
    location: str = ""
    matchable: bool = False
    # Only the resumes of one position, or "none" without an active or deployed placement.
    order_id: str = ""
    # "yes": only candidates who travelled; "no": only those who have not; "" shows both. See has_travelled().
    travelled: str = ""
    # The Data Bank itself: only candidates with no active and no deployed placement (never mapped, or their last job ended:
    # unmapped, declined, rejected, changed job). Mapping takes a candidate out while the job is in progress; travelling, for good.
    # Its job and stage columns then describe the LAST placement (see last_placement()). Off for every other caller (Tasks, matching).
    bank: bool = False
    # The candidate list and its Excel (the Data Bank, Mapped): a typed search is ordered in three tiers before the chosen sort, and each
    # row says where it matched (see MATCHED_IN). Off for every other caller (Tasks, matching, the summaries), which stay as they were.
    rank: bool = False
    # Only the Data Bank search box interprets a single known job title as an exact title query.
    bank_context: bool = False
    # Visibility boundary for stored custom titles, independent of a supervisor's optional recruiter filter.
    title_owner: str | None = None


# Where a searched row matched, by tier: every term on the candidate's own identity (name, phone/WhatsApp, email, passport), every term
# somewhere other than the resume, or at least one term only in the resume text (the row then reads "Found in resume").
MATCHED_IN = {1: "identity", 2: "details", 3: "resume"}


# How a closed placement ended, as shown in the Data Bank (the Tasks wording: "Declined at 5 · Offer letter").
# Moved off a job (unmapped, swapped) and the candidate's own "not interested" carry no stage; any other no of their own is Declined, the rest Rejected.
NO_OUTCOME_LABELS = {ClosureReason.unmapped: "Unmapped", ClosureReason.changed_job: "Changed job"}


def placement_ending(reason, stage) -> tuple[str, str]:
    """(kind, label) of a closed placement: kind is the closure family the screen colours by, label the words it shows."""
    reason = ClosureReason(reason) if reason is not None else None
    where = f" at {stage} · {stage_by_no(stage).title}" if stage and 1 <= stage <= TOTAL_STAGES else ""
    if reason in NOT_OUTCOMES:
        return reason.value, NO_OUTCOME_LABELS[reason]
    if reason == ClosureReason.not_interested:
        return "not_interested", "Not interested"
    if reason is None:   # a legacy row closed before closures had reasons
        return "closed", f"Closed{where}"
    if reason in DECLINE_CLOSURES:
        return "declined", f"Declined{where}"
    return "rejected", f"Rejected{where}"


def last_placement():
    """The latest application by (created_at, id), with its order's employer company as Last client."""
    placed, order, designation, company = aliased(Application), aliased(Order), aliased(Designation), aliased(Company)
    return (select(order_label_sql(designation.title, company.name).label("job"), company.name.label("client"),
                   placed.current_stage.label("stage"), placed.closure_reason.label("reason"))
            .select_from(placed).join(order, order.id == placed.order_id)
            .outerjoin(designation, designation.id == order.designation_id).outerjoin(company, company.id == order.company_id)
            .where(placed.candidate_id == Candidate.id).order_by(placed.created_at.desc(), placed.id.desc()).limit(1)
            .correlate(Candidate).lateral("last_placement"))


def placement_view(row) -> dict | None:
    """The Data Bank's last job, client and outcome, or None for a candidate never mapped."""
    if row.job is None:
        return None
    kind, outcome = placement_ending(row.reason, row.stage)
    return {"job": row.job, "client": row.client, "outcome": outcome, "kind": kind}


def has_travelled():
    """True for a candidate with a deployed placement: the SAME rule as the Travelled report (api/routers/travelled.py).

    A placement counts as travelled when its application is deployed (stage 13, the air ticket).
    It is decided per candidate over all of their applications, not by the one placement the Data Bank row displays, so
    someone with a new active order after an earlier flight is still a traveller. A candidate marked `deployed` with no
    deployed application is not counted, exactly as the report leaves them out."""
    return exists(select(1).where(Application.candidate_id == Candidate.id, Application.status == ApplicationStatus.deployed)).correlate(Candidate)


def normalized_label(expression):
    return func.trim(func.regexp_replace(func.normalize(expression, literal_column("NFKC")), r"\s+", " ", "g"))


def normalized(expression):
    return func.lower(normalized_label(expression))


def literal_contains(expression, term):
    escaped = term.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")
    return expression.ilike(f"%{escaped}%", escape="\\")


def search_terms(q: str) -> list[str]:
    """Comma-separated search terms: trimmed, whitespace collapsed, empty and repeated terms dropped."""
    terms: list[str] = []
    for part in q.split(","):
        term = " ".join(part.split())
        if term and term.lower() not in (known.lower() for known in terms):
            terms.append(term)
    if len(terms) > MAX_SEARCH_TERMS:
        raise HTTPException(422, f"Use at most {MAX_SEARCH_TERMS} search words separated by commas.")
    return terms


def in_data_bank(candidate):
    placed = select(1).where(Application.candidate_id == candidate.id, Application.status.in_(("active", "deployed")))
    return ~placed.correlate(candidate).exists()


def pool_predicates():
    """Declined and Rejected use the Tasks rules with the last placement of a bank candidate."""
    outcomes = _outcome_conditions()
    return {
        "declined": outcomes["declined"],
        "rejected": outcomes["rejected"],
        "not_interested": Candidate.status == CandidateStatus.not_interested,
        "unassigned": Candidate.owner_id.is_(None),
        "needs_review": or_(Candidate.needs_review.is_(True), Candidate.status == CandidateStatus.needs_review),
    }


def stored_bank_title(key, bank, title_owner):
    """Recognize custom titles before applying staff, pool or other optional filters."""
    known = aliased(Candidate, name="known_title")
    titles = select(1).select_from(known).where(normalized(known.job_title) == key)
    if title_owner is not None:
        titles = titles.where(known.owner_id == title_owner)
    if bank:
        titles = titles.where(in_data_bank(known))
    return titles.correlate(None).exists()


def displayed_applications():
    """One placement per candidate: active first, otherwise their latest deployed placement.

    Closed applications remain history. Ranking before joining prevents multiple
    deployments from duplicating candidate rows, counts, skills and export rows.
    """
    ranked = select(
        Application.id, Application.candidate_id, Application.current_stage, Application.order_id,
        func.row_number().over(
            partition_by=Application.candidate_id,
            order_by=(case((Application.status == "active", 0), else_=1),
                      Application.created_at.desc(), Application.id.desc()),
        ).label("placement_rank"),
    ).where(Application.status.in_(("active", "deployed"))).subquery("ranked_applications")
    return select(ranked.c.id, ranked.c.candidate_id, ranked.c.current_stage, ranked.c.order_id).where(
        ranked.c.placement_rank == 1,
    ).subquery("current_app")


def job_title_key():
    """A candidate's stored job title as the Job title summary groups it and its exact filter matches it: trimmed, in any case;
    NULL when there is none (the summary's Others). One expression for both, so a summary row's count is what its click lists."""
    return func.nullif(normalized(Candidate.job_title), "")


# The Data Bank's "No industry" choice of the Industry filter.
NO_INDUSTRY = "__none__"
OIL_GAS_LABELS = ("oil & gas", "oil and gas", "oil/gas", "oil / gas", "oil&gas")



def exact_job_title(term: str) -> str | None:
    """The title of an exact job title filter: one written in double quotes ('"Chef"', as a summary row opens the list), and '""'
    for no title (the summary's Others). None for an ordinary filter, which matches part of the title."""
    term = term.strip()
    return term[1:-1].strip() if len(term) >= 2 and term[0] == term[-1] == '"' else None


def search_statement(filters: Search, lead=(), *, include_last_placement=False):
    """The candidates a search finds, in its order. `lead`: orderings that come before it (the candidate list's full read puts the
    page's match tier first). With filters.rank and a typed search, a `match_tier` column (1-3, see MATCHED_IN) rides along and
    orders the rows first."""
    app = displayed_applications()
    source = case((Candidate.source == "email", "Email"), (Candidate.source == "whatsapp", "WhatsApp"),
                  (Candidate.source == "walk_in", "Walk-in"), (Candidate.source == "referral", "Referral"), else_="Other")
    fresh_status = Candidate.status.in_((CandidateStatus.new, CandidateStatus.needs_review))
    expressions = {
        "name": Candidate.name, "phone": Candidate.phone, "designation": cast(Candidate.designations, String),
        "skills": cast(Candidate.skills, String), "experience": Candidate.total_experience,
        "passport": case((func.length(func.trim(func.coalesce(Candidate.passport_no, ""))) > 0, "Yes"), else_="No"),
        "source": source, "owner": func.coalesce(User.name, UNASSIGNED_LABEL), "order": case((Order.id.is_(None), "Not mapped"), else_=order_label_sql(Designation.title, Company.name)),
        "stage": func.coalesce(app.c.current_stage, 0), "status": case((fresh_status, 0), (Candidate.status == CandidateStatus.in_process, 1),
                      (Candidate.status == CandidateStatus.deployed, 2), else_=3),
        "added": Candidate.created_at, "country": Candidate.country_preference,
        # The one job title: a filter matches part of it in any case; sorting ignores case, candidates without one last.
        "job_title": func.lower(Candidate.job_title),
        # Industry / sector: an exact choice of the option list (any case), never a part of another sector.
        "industry": normalized(Candidate.industry_sector),
        "sector": normalized(Candidate.sector),
    }
    last = last_placement() if filters.bank else None
    if last is not None:
        placement_fields = {"order": last.c.job, "stage": func.coalesce(last.c.stage, 0), "last_client": last.c.client}
        expressions.update(placement_fields)
    client_name = last.c.client if last is not None else Client.name
    # Sorted by meaning, not alphabet (Agreed before Pending; More interested before Not interested). Sort only: not column filters.
    # When the current recruiter was given the candidate: the latest reassignment to the current owner, otherwise the day the
    # candidate arrived (intake assigns at creation and writes no reassignment entry).
    assigned_at = select(func.max(AuditEntry.at)).where(
        AuditEntry.entity_type == "candidate", AuditEntry.entity_id == Candidate.id,
        AuditEntry.meta["toUserId"].astext == Candidate.owner_id).correlate(Candidate).scalar_subquery()
    ranks = {
        "assigned": func.coalesce(assigned_at, Candidate.created_at),
        "service": case(*((Candidate.service_charges_status == value, rank) for rank, value in enumerate(SERVICE_CHARGE_ORDER, 1)), else_=len(SERVICE_CHARGE_ORDER) + 1),
        "interest": case(*((Candidate.interest_level == value, rank) for rank, value in enumerate(INTEREST_ORDER, 1)), else_=len(INTEREST_ORDER) + 1),
    }
    intake = aliased(User)
    query = (select(Candidate).outerjoin(User, User.id == Candidate.owner_id).outerjoin(intake, intake.id == Candidate.intake_owner_id)
             .outerjoin(app, app.c.candidate_id == Candidate.id).outerjoin(Order, Order.id == app.c.order_id)
             .outerjoin(Designation, Designation.id == Order.designation_id).outerjoin(Company, Company.id == Order.company_id)
             .outerjoin(Client, Client.id == Company.client_id))
    agent = agency_display_expression()

    def status_matches(lowered: str):
        statuses = {CandidateStatus(key) for key, label in STATUS_LABELS.items()
                    if lowered in label.lower() or lowered in key}
        review = CandidateStatus.needs_review in statuses
        if CandidateStatus.new in statuses:
            statuses.add(CandidateStatus.needs_review)
        if lowered in "closed":
            statuses.add(CandidateStatus.not_interested)
        clauses = [Candidate.status.in_(statuses)]
        if review:
            clauses.append(Candidate.needs_review.is_(True))
        return clauses

    def term_clauses(term: str):
        """The ways one term can match, in three groups: the candidate's own identity, any other detail, and the resume text."""
        lowered = term.lower()
        identity_fields = [Candidate.name, Candidate.phone, Candidate.whatsapp, Candidate.email, Candidate.passport_no]
        text_fields = [Candidate.nationality, Candidate.current_city, Candidate.country_preference, cast(Candidate.skills, String), cast(Candidate.designations, String),
                       Candidate.job_title, Candidate.industry_sector, Candidate.sector, agent, User.name, intake.name, Designation.title, Company.name, client_name, Order.country, Order.city]
        identity = [literal_contains(field, term) for field in identity_fields]
        clauses = [literal_contains(field, term) for field in text_fields]
        if lowered in OIL_GAS_LABELS:
            clauses.append(normalized(Candidate.industry_sector).in_(OIL_GAS_LABELS))
        resume = Candidate.resume_tsv.op("@@")(func.websearch_to_tsquery("simple", term))
        squeezed = term.replace(" ", "")
        if len(squeezed) >= 3:  # "sureshagent" still finds "Suresh Agent": names and agents are also compared without spaces
            identity.append(literal_contains(func.replace(Candidate.name, " ", ""), squeezed))
            clauses += [literal_contains(func.replace(field, " ", ""), squeezed) for field in (agent, User.name, intake.name, Designation.title, Company.name, client_name)]
        digits = re.sub(r"\D", "", term)
        if len(digits) >= 4 and re.fullmatch(r"[\d\s+\-()]+", term):  # a phone typed with spaces or a country code
            identity += [literal_contains(func.regexp_replace(field, r"\D", "", "g"), digits) for field in (Candidate.phone, Candidate.whatsapp)]
        # No generated ID is searched here (not the Data Bank ID, not the CRM reference): a candidate is found by name, phone, passport and
        # the other details above. The Traveller number belongs to the Travelled screen, which searches it itself.
        sources = [Source(key) for key, label in SOURCE_LABELS.items() if lowered in label.lower() or lowered in key.replace("_", " ")]
        if sources:
            clauses.append(Candidate.source.in_(sources))
        clauses.extend(status_matches(lowered))
        stages = {stage.no for stage in STAGES if lowered in stage.title.lower()}
        number = re.fullmatch(r"(?:stage\s*)?(\d{1,2})", lowered)
        if number:
            stages.add(int(number.group(1)))
        if stages:
            clauses.append(app.c.current_stage.in_(sorted(stages)))
        return identity, clauses, resume

    def term_matches(term: str):
        """True when this one term appears (any case) in at least one of the candidate's details."""
        identity, details, resume = term_clauses(term)
        return or_(*identity, *details, resume)

    def term_tier(term: str, exact_title=None):
        """1 when this term matches the candidate's identity, 2 another detail, 3 only the resume (the same clauses as term_matches)."""
        identity, details, _ = term_clauses(term)
        if exact_title is not None:
            details.append(exact_title)
        return case((or_(*identity), 1), (or_(*details), 2), else_=3)
    if filters.staff:
        query = query.where(Candidate.owner_id == filters.staff)
    if filters.bank or filters.pool in OUTCOME_POOLS:
        query = query.where(app.c.candidate_id.is_(None))   # no active and no deployed placement
    if filters.fresh:
        query = query.where(fresh_status)
    if filters.order_id == "none":
        query = query.where(app.c.candidate_id.is_(None))
    elif filters.order_id:
        query = query.where(app.c.order_id == filters.order_id)
    if filters.matchable:
        query = query.where(Candidate.status != "deployed", User.active.is_(True), app.c.candidate_id.is_(None))
    if filters.designation.strip():
        titles = func.jsonb_array_elements_text(Candidate.designations).table_valued("value").alias("saved_designation")
        key = normalized_labels([filters.designation])[0].lower()
        query = query.where(exists(select(1).select_from(titles).where(normalized(titles.c.value) == key)).correlate(Candidate))
    if filters.min_experience is not None:
        query = query.where(Candidate.total_experience >= filters.min_experience)
    if filters.location.strip():
        query = query.where(literal_contains(normalized(Candidate.current_city), normalized_labels([filters.location])[0].lower()))
    has_passport = func.length(func.trim(func.coalesce(Candidate.passport_no, ""))) > 0
    if filters.passport == "present":
        query = query.where(has_passport)
    elif filters.passport == "missing":
        query = query.where(~has_passport)
    if filters.travelled == "yes":
        query = query.where(has_travelled())
    elif filters.travelled == "no":
        query = query.where(~has_travelled())
    elif filters.travelled:
        raise HTTPException(422, "Choose travelled, not travelled, or leave it empty.")
    if filters.pool == "unmapped":
        query = query.where(app.c.candidate_id.is_(None))
    elif filters.pool != "all":
        predicate = pool_predicates().get(filters.pool)
        if predicate is None:
            raise HTTPException(422, "We do not recognise this candidate list.")
        if filters.pool in OUTCOME_POOLS:
            query = query.outerjoin(Application, Application.id == _last_application())
        query = query.where(predicate)
    # "ravi, agent kumar": every comma-separated term must match somewhere in the same candidate.
    terms = search_terms(filters.q)
    exact_title = None
    if filters.bank_context and len(terms) == 1:
        term = terms[0]
        key = normalized_labels([term])[0].lower()
        exact_title = normalized(Candidate.job_title) == key
        if key in CATALOGUE_TITLE_KEYS:
            query = query.where(exact_title)
        else:
            query = query.where(or_(exact_title, and_(~stored_bank_title(key, filters.bank, filters.title_owner), term_matches(term))))
    else:
        for term in terms:
            query = query.where(term_matches(term))
    lead = list(lead)
    if filters.rank and terms:
        # A row is as far down as its worst term: tier 1 only when every term is an identity match, tier 3 once any needed the resume.
        tiers = [term_tier(term, exact_title) for term in terms]
        tier = tiers[0] if len(tiers) == 1 else func.greatest(*tiers)
        query = query.add_columns(tier.label("match_tier"))
        lead.insert(0, tier)
    elements = func.jsonb_array_elements_text(Candidate.skills).table_valued("value").alias("saved_skill")
    has_skill = lambda key: exists(select(1).select_from(elements).where(normalized(elements.c.value) == key)).correlate(Candidate)
    keys = [label.lower() for label in normalized_labels(filters.skills)]
    if keys:
        clauses = [has_skill(key) for key in keys]
        query = query.where(or_(*clauses) if filters.skill_mode == "any" else and_(*clauses))
    if filters.missing_skills:
        query = query.where(~exists(select(1).select_from(elements).where(normalized(elements.c.value) != "")).correlate(Candidate))
    try:
        column_filters = json.loads(filters.column_filters)
        if not isinstance(column_filters, dict) or any((key not in expressions and key not in RANGE_KEYS) or not isinstance(val, str) or len(val) > 200 for key, val in column_filters.items()):
            raise ValueError()
    except (ValueError, TypeError):
        raise HTTPException(422, "One of the column filters is not valid. Clear the filters and try again.")
    # Share one latest row across all terms, ranking, column filters, sorting and display. Plain counts and ID pages skip this join.
    if last is not None and (include_last_placement or terms or filters.sort in placement_fields or placement_fields.keys() & column_filters.keys()):
        query = query.outerjoin(last, true())
        if include_last_placement:
            query = query.add_columns(*last.c)
    for key, term in column_filters.items():
        if not term.strip():
            continue
        if key in RANGE_KEYS:
            if key == "experience_min":
                query = query.where(Candidate.total_experience >= whole_years(term, "Minimum experience"))
            elif key == "experience_max":
                query = query.where(Candidate.total_experience <= whole_years(term, "Maximum experience"))
            elif key == "added_from":
                query = query.where(Candidate.created_at >= agency_midnight(term, "Added from"))
            else:
                query = query.where(Candidate.created_at < agency_midnight(term, "Added to", days=1))
            continue
        if key == "added" and ISO_DAY.match(term.strip()):
            # One calendar day in the agency timezone (the old filter compared text in the database timezone).
            query = query.where(Candidate.created_at >= agency_midnight(term, "Added on"), Candidate.created_at < agency_midnight(term, "Added on", days=1))
            continue
        if key == "job_title" and (exact := exact_job_title(term)) is not None:
            # Exactly that title, in any case: clicking Chef in the summary must not also list a Pastry Chef. "" lists those without one.
            query = query.where(job_title_key() == normalized(exact) if exact else job_title_key().is_(None))
            continue
        expression = expressions[key]
        if key in ("industry", "sector"):
            if term.strip() == NO_INDUSTRY:
                query = query.where(func.nullif(expression, "").is_(None))
            elif key == "industry" and " ".join(term.lower().split()) in OIL_GAS_LABELS:
                query = query.where(expression.in_(OIL_GAS_LABELS))
            else:
                query = query.where(expression == normalized(term))
            continue
        if key == "status":
            query = query.where(or_(*status_matches(term.strip().lower())))
            continue
        if key == "owner":
            legacy_label = case((Candidate.owner_id.is_(None), "Unassigned"), else_=User.name)
            query = query.where(or_(literal_contains(expression, term.strip()), literal_contains(legacy_label, term.strip())))
            continue
        if key in ("experience", "stage"):
            try:
                number = int(term)
            except ValueError:
                raise HTTPException(422, f"{key} filter must be a whole number.")
            query = query.where(expression == number)
        else:
            expression = cast(expression, String)
            query = query.where(literal_contains(expression, term.strip()))
    if filters.sort == "new_first":
        # This fixed preset is applied before LIMIT/OFFSET: whoever was added last comes first, whatever their status
        # (an imported candidate is not at "New" yet must still be on top, where the person who imported them looks).
        return query.order_by(*lead, Candidate.created_at.desc(), Candidate.id)
    sortable = {**expressions, **ranks}
    if filters.sort not in sortable:
        raise HTTPException(422, "We cannot sort by this column.")
    ordering = sortable[filters.sort]
    return query.order_by(*lead, ordering.desc().nullslast() if filters.direction == "desc" else ordering.asc().nullslast(), Candidate.id)


def position_groups(db, filters: Search):
    """The positions (orders) holding the candidates this search finds, with how many resumes each holds.

    One grouped statement over the same predicates as the list, so the numbers always agree with it.
    Candidates without an active or deployed placement form one last group with a null order id."""
    pool = (search_statement(filters).order_by(None)
            .with_only_columns(Candidate.id.label("candidate_id"), Order.id.label("order_id"), Designation.title.label("title"),
                               Company.name.label("company"), Client.name.label("client"), Order.country.label("country"), Order.city.label("city"),
                               Order.status.label("order_status"))
            .subquery("position_pool"))
    resumes = func.count(pool.c.candidate_id)
    keys = [pool.c.order_id, pool.c.title, pool.c.company, pool.c.client, pool.c.country, pool.c.city, pool.c.order_status]
    rows = db.execute(select(*keys, resumes.label("resumes")).group_by(*keys).order_by(pool.c.order_id.is_(None), resumes.desc(), pool.c.title, pool.c.company, pool.c.order_id)).all()
    groups = [{"orderId": row.order_id, "title": row.title, "company": row.company, "client": row.client, "country": row.country,
               "city": row.city, "orderStatus": row.order_status.value if row.order_status else None, "resumes": row.resumes} for row in rows]
    return {"groups": groups, "positions": sum(1 for group in groups if group["orderId"]), "resumes": sum(group["resumes"] for group in groups)}


def summary_search(filters: Search) -> Search:
    """Group every candidate matching the current list filters, independently of the list sort."""
    return replace(filters, sort="new_first", direction="desc", rank=False)


def classification_options(db, filters: Search) -> dict:
    pool = search_statement(summary_search(filters)).order_by(None).with_only_columns(
        Candidate.industry_sector.label("industry"), Candidate.sector.label("sector"),
    ).subquery()
    result = {}
    for field, key_name in (("industry", "industries"), ("sector", "sectors")):
        value = pool.c[field]
        key = normalized(value)
        label = func.mode().within_group(normalized_label(value))
        result[key_name] = list(db.scalars(
            select(label).where(key != "").group_by(key).order_by(key)
        ))
    return result


def job_title_summary(db, filters: Search) -> dict:
    """The Job Title-wise Resume Summary: how many candidates the search finds per job title, most first then A to Z; Others (no
    title) and the total apart. ONE grouped statement over the list's own predicates (see summary_search). A title stored in two
    spellings is one row, in the spelling most of its candidates have."""
    from app.services.industry_sector import title_category

    pool = (search_statement(summary_search(filters)).order_by(None)
            .with_only_columns(job_title_key().label("key"), normalized_label(Candidate.job_title).label("title"),
                               Candidate.industry_sector.label("industry"), Candidate.sector.label("sector")).subquery("title_pool"))
    resumes = func.count()
    groups = db.execute(select(
        pool.c.key, func.mode().within_group(pool.c.title).label("title"), resumes.label("resumes"),
        func.array_agg(func.distinct(pool.c.industry)).filter(pool.c.industry.is_not(None)).label("industries"),
        func.array_agg(func.distinct(pool.c.sector)).filter(pool.c.sector.is_not(None)).label("sectors"),
    )
                        .group_by(pool.c.key).order_by(resumes.desc(), pool.c.key)).all()
    rows = [{
        "title": group.title, "count": group.resumes, "category": title_category(group.title),
        "industries": sorted(group.industries or [], key=str.casefold), "sectors": sorted(group.sectors or [], key=str.casefold),
    } for group in groups if group.key is not None]
    others = sum(group.resumes for group in groups if group.key is None)
    return {"rows": rows, "others": others, "total": others + sum(row["count"] for row in rows)}


def pool_counts(db, staff: str | None = None) -> dict[str, int]:
    """Count each pool over the same bank candidates in one aggregate. Unassigned can overlap an outcome."""
    counts = [func.count().filter(predicate).label(pool) for pool, predicate in pool_predicates().items()]
    query = (select(func.count().label("all"), *counts).select_from(Candidate)
             .outerjoin(Application, Application.id == _last_application()).where(in_data_bank(Candidate)))
    if staff:
        query = query.where(Candidate.owner_id == staff)
    return dict(db.execute(query).mappings().one())


def search_candidates(db, filters, page, page_size):
    query = search_statement(filters)
    # Resume text is never returned in a list, so it is not read (it can be many KB per row).
    # The total rides along with the page, so a page is ONE statement on ONE connection instead of a count and a page side by side.
    # The page's ids are chosen first from NARROW rows (the id and `count(*) OVER ()`), then only those rows are read in full: a window
    # count over the full joined rows made PostgreSQL carry every candidate's wide row through a sort that spilled to disk on every
    # page (20,000 candidates: ~600 ms, now a fraction of that). The full read repeats the SAME joins and ordering, without the
    # filters (the ids already are the filtered page), so the rows come back in the order the page was chosen in.
    # A ranked search (see Search.rank) also carries each row's match tier, and the full read orders by it first.
    tiered = "match_tier" in query.selected_columns
    narrow = query.with_only_columns(Candidate.id.label("id"), func.count().over().label("total"),
                                     *([query.selected_columns.match_tier.label("tier")] if tiered else []))
    defers = (defer(Candidate.resume_text), defer(Candidate.resume_tsv))

    def fetch(at):
        chosen = narrow.offset(at * page_size).limit(page_size).subquery("chosen")
        full = search_statement(Search(sort=filters.sort, direction=filters.direction, bank=filters.bank),
                                lead=[chosen.c.tier] if tiered else (), include_last_placement=filters.bank).join(chosen, chosen.c.id == Candidate.id)
        return lambda session: session.execute(full.add_columns(chosen.c.total, *([chosen.c.tier] if tiered else [])).options(*defers)).all()

    found = fetch(page)(db)
    if found:
        total = found[0].total
    elif page == 0:
        total = 0
    else:  # a page past the end carries no rows, so no total: count, then show the last page
        total = db.scalar(select(func.count()).select_from(query.order_by(None).subquery())) or 0
    clamped = min(page, max(0, (total - 1) // page_size))
    if clamped != page:  # asked for a page past the end: show the last one
        page, found = clamped, fetch(clamped)(db)
    rows = []
    for row in found:
        candidate = row[0]
        set_committed_value(candidate, "resume_text", "")
        item = CandidateOut.model_validate(candidate).model_dump(by_alias=True, mode="json")
        item["addedAt"] = candidate.created_at.isoformat()
        if filters.bank:
            item["lastPlacement"] = placement_view(row)
        if filters.rank:  # null without a typed search
            item["matchedIn"] = MATCHED_IN[row.tier] if tiered else None
        rows.append(item)
    return {"items": rows, "total": total, "page": page, "pageSize": page_size}


def candidate_skill_facets(db, filters: Search):
    """Aggregate every saved skill in the requested pool without loading profiles.

    A candidate contributes once to each normalized skill, even if legacy data
    contains duplicates. Missing skills include empty/whitespace-only arrays.
    """
    pool = search_statement(filters).with_only_columns(Candidate.id, Candidate.skills).order_by(None).subquery("skill_pool")
    elements = func.jsonb_array_elements_text(pool.c.skills).table_valued("value").alias("recorded_skill")
    label = normalized_label(elements.c.value)
    key = func.lower(label)
    has_recorded_skill = exists(select(1).select_from(elements).where(normalized(elements.c.value) != "")).correlate(pool)
    # The cleaned label and its key are computed once per skill element (OFFSET 0 stops the planner from pulling the
    # expressions back into the outer query, where they would be evaluated for the filter, the group and the minimum).
    cleaned = (select(pool.c.id.label("id"), label.label("label"), key.label("key"))
               .select_from(pool.join(elements, true())).offset(0).subquery("cleaned_skill"))
    rows, (total, recorded) = parallel_reads(
        db,
        lambda session: session.execute(select(cleaned.c.key.label("key"), func.min(cleaned.c.label).label("label"), func.count(func.distinct(cleaned.c.id)).label("count"))
                          .where(cleaned.c.key != "").group_by(cleaned.c.key).order_by(cleaned.c.key)).all(),
        lambda session: session.execute(select(func.count(), func.count().filter(has_recorded_skill)).select_from(pool)).one(),
    )
    return {"skills": [{"key": row.key, "label": row.label, "count": row.count} for row in rows],
            "total": total, "recorded": recorded, "missing": total - recorded}


def whatsapp_if_different(candidate, home: str) -> str:
    """The WhatsApp number as written in the sheet, blank when it is the same number as the phone (it only repeats the column before)."""
    whatsapp = (candidate.whatsapp or "").strip()
    if not whatsapp or (candidate.phone and normalize_phone(whatsapp, home) == normalize_phone(candidate.phone, home)):
        return ""
    return format_phone(whatsapp, home)


def _export_data_bank(db, filters):
    statement = search_statement(filters).with_only_columns(
        Candidate.name, Candidate.passport_no, Candidate.dob, Candidate.designations, Candidate.job_title,
        Candidate.total_experience, Candidate.skills, agency_display_expression().label("agency"), Candidate.phone, Candidate.email,
    )
    home = agency_settings.home_digits(db)
    rows = [["Name", "Passport number", "DOB", "Designation", "Job Title", "Experience", "Skill", "Reference", "Phone number", "Email"]]
    for row in db.execute(statement):
        rows.append([
            row.name, row.passport_no, row.dob, ", ".join(row.designations), row.job_title, row.total_experience,
            ", ".join(row.skills), row.agency, format_phone(row.phone, home), row.email,
        ])
    return xlsx_rows([("Candidates", rows)])


def export_candidates(db, filters):
    if filters.bank:
        return _export_data_bank(db, filters)
    # Source claims are deferred on ordinary list reads.  The export explicitly includes
    # them in the main candidate query so an Excel export never creates one query per row.
    statement = search_statement(filters).options(undefer(Candidate.source_claims))
    candidates = db.scalars(statement).all()
    from app.services.candidate_review import review_reasons
    from app.services.application_form import LEGACY_SLOTS, required_for_deployment
    from app.services.document_status import read_manual_document_statuses
    from app.services.document_identity import rejected_expression
    flagged = [candidate for candidate in candidates if candidate.needs_review or candidate.status == CandidateStatus.needs_review]
    shown = displayed_applications()
    required = required_for_deployment()
    matching_ids = search_statement(summary_search(filters)).order_by(None).with_only_columns(Candidate.id)

    def read_labels(session):
        # The labels an admin has set for service charges and interest level; a stored value with no option reads as itself.
        found: dict[str, dict[str, str]] = {}
        for category, value, label in session.execute(select(FormOption.category, FormOption.value, FormOption.label).where(FormOption.category.in_(("service_charges_status", "interest_level")))):
            found.setdefault(category, {})[value] = label
        return found

    def read_uploaded(session):
        have, wrong_files = {}, {}
        for candidate_id, slot, rejected in session.execute(select(Attachment.entity_id, Attachment.slot, rejected_expression()).where(
            Attachment.entity_type == "candidate", Attachment.entity_id.in_(matching_ids), Attachment.deleted_at.is_(None),
        ).distinct()):
            (wrong_files if rejected else have).setdefault(candidate_id, set()).add(LEGACY_SLOTS.get(slot, slot))
        return have, wrong_files

    # Everything the sheet needs besides the candidates is independent of each other: one round trip together (these were nine in a row).
    reasons, users, current_apps, orders, labels, manual_records, agencies, (uploaded, rejected_files) = parallel_reads(
        db,
        lambda session: review_reasons(session, flagged),
        lambda session: {u.id: u.name for u in session.scalars(select(User))},
        lambda session: {a.candidate_id: a for a in session.scalars(select(Application).join(shown, Application.id == shown.c.id))},
        lambda session: dict(session.execute(
            select(Order.id, order_label_sql(Designation.title, Company.name))
            .join(Designation, Designation.id == Order.designation_id).join(Company, Company.id == Order.company_id)).all()),
        read_labels,
        lambda session: read_manual_document_statuses(session, matching_ids),
        lambda session: dict(session.execute(select(Candidate.id, agency_display_expression()).where(Candidate.id.in_(matching_ids))).all()),
        read_uploaded,
    )
    home = agency_settings.home_digits(db)

    def placement_cells(candidate):
        app = current_apps.get(candidate.id)
        return [orders.get(app.order_id, ""), app.current_stage] if app else ["", ""]

    rows = [["S.No", "Name", "Phone", "Email", "Designation", "Job title", "Skills", "Experience", "Exact source wording", "Passport available", "Source", "Assigned recruiter", "Mapped order", "Stage", "Status", "Added at",
             "Date of birth", "WhatsApp", "Preferred country", "Service charges", "Interest level", "Agency", "Profile review issues",
             *[label + " document" for _slot, label in required], "Missing mandatory documents"]]
    for number, candidate in enumerate(candidates, 1):
        service = labels.get("service_charges_status", {}).get(candidate.service_charges_status, candidate.service_charges_status)
        interest = labels.get("interest_level", {}).get(candidate.interest_level, candidate.interest_level) if candidate.interest_level else ""
        saved = uploaded.get(candidate.id, set())
        manual = manual_records.get(candidate.id, {})
        wrong = rejected_files.get(candidate.id, set())
        marked = {slot for slot, status in manual.items() if status["uploaded"] and slot not in wrong}
        review = []
        if candidate.id in reasons:
            for key, label in (("missing_name", "Name missing or unreadable"), ("missing_phone", "Phone number missing"),
                               ("ocr_warning", "Document reading needs checking")):
                if key in reasons[candidate.id]:
                    review.append(label)
            if not candidate.owner_id:
                review.append("Recruiter not assigned")
            if not review:
                review.append("Profile check pending")
        exact = "; ".join(f"{key}: {value}" for key, value in sorted((candidate.source_claims or {}).items()))
        rows.append([number, candidate.name, format_phone(candidate.phone, home), candidate.email, ", ".join(candidate.designations), candidate.job_title or "", ", ".join(candidate.skills),
                     candidate.total_experience, exact, "Yes" if candidate.passport_no else "No", candidate.source.value,
                     users.get(candidate.owner_id, UNASSIGNED_LABEL), *placement_cells(candidate),
                     candidate.status.value, candidate.created_at.isoformat(),
                     candidate.dob.isoformat() if candidate.dob else "", whatsapp_if_different(candidate, home), candidate.country_preference or "", service, interest,
                     agencies.get(candidate.id) or "", "; ".join(review),
                     *["Uploaded" if slot in saved else "Wrong document" if slot in wrong else "Marked manually (no file attached)" if slot in marked else "Missing" for slot, _label in required],
                     ", ".join(label for slot, label in required if slot not in saved | marked)])
    from app.services.application_form import SLOT_LABELS
    confirmations = [["Candidate", "Document", "Manual status", "Marked by", "Marked at", "Note"]]
    for candidate in candidates:
        confirmations.extend([candidate.name, SLOT_LABELS.get(slot, slot), "Uploaded" if record["uploaded"] else "Pending",
                              record["by"]["name"], record["at"], record["note"]]
                             for slot, record in manual_records.get(candidate.id, {}).items())
    return xlsx_rows([("Candidates", rows), ("Filters", [[key, str(val)] for key, val in vars(filters).items()]),
                      ("Manual document confirmations", confirmations)])
