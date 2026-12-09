"""One fixed job title per candidate: crm_candidates.job_title and job_title_source, worked out for every existing candidate.

Revision ID: 0072_candidate_job_title
Revises: 0071_issued_invoice_revision

The two columns are added as nullable (instant: no table rewrite) with a CHECK on the source and an index on lower(job_title).
The backfill reads 32 candidates at a time. Each profile can carry job dates, titles and bounded page text from the
primary CV and up to 50 retained documents. A second read takes the first 8,000 characters of resume text for candidates
that need it. One UPDATE writes changed automatic titles and preserves titles typed by staff.

This runs at start-up on production (CRM_AUTO_MIGRATE), so nothing in the backfill may fail the migration: a row whose
rules fail is skipped and counted, any JSON shape reads as "no title", every statement runs in its own savepoint (a failed
one is rolled back and the backfill stops there). Each data statement is limited to the remaining 20-second backfill
budget or the caller's shorter timeout. The container's health check allows about
a minute and a half before it replaces a server that is not up yet, and the new columns keep their table lock until the
migration commits. The API fills every title it did not reach right after it starts, in the background, a batch per
transaction (app/services/job_title_sync.fill_missing_in_background); `python -m app.cli refresh-job-titles` redoes them all.
Its UPDATE is raw SQL, so no candidate's updated_at moves.

The rules are a frozen copy of app/services/job_titles.py as of this revision (a migration never imports app code): change
that module freely, never this copy.
"""
# No "from __future__ import annotations": Alembic does not put a migration module in sys.modules, which the dataclass
# below needs for string annotations.
import logging
import re
import time
import unicodedata
from dataclasses import dataclass
from datetime import date
from typing import Any

import sqlalchemy as sa
from alembic import op

revision = "0072_candidate_job_title"
down_revision = "0071_issued_invoice_revision"
branch_labels = None
depends_on = None

log = logging.getLogger("alembic.0072_candidate_job_title")

TABLE = "crm_candidates"
CHECK = "ck_crm_candidates_job_title_source"
INDEX = "ix_crm_candidates_job_title_lower"
BATCH = 32
BUDGET_SECONDS = 20.0   # start-up must stay well inside the health check's window; the API fills the rest (see above)
TITLE_COMMENT = "The candidate's one canonical job title: worked out automatically, or typed by staff (job_title_source = manual)."
SOURCE_COMMENT = "Where job_title came from: manual (typed by staff, never replaced), preferred, experience, resume, email, whatsapp or skills."


def upgrade() -> None:
    bind = op.get_bind()
    columns = {column["name"] for column in sa.inspect(bind).get_columns(TABLE)}
    if "job_title" not in columns:
        op.add_column(TABLE, sa.Column("job_title", sa.String(120), nullable=True, comment=TITLE_COMMENT))
    if "job_title_source" not in columns:
        op.add_column(TABLE, sa.Column("job_title_source", sa.String(20), nullable=True, comment=SOURCE_COMMENT))
    if CHECK not in {item["name"] for item in sa.inspect(bind).get_check_constraints(TABLE)}:
        op.create_check_constraint(CHECK, TABLE, "job_title_source IS NULL OR job_title_source IN "
                                   "('manual', 'preferred', 'experience', 'resume', 'email', 'whatsapp', 'skills')")
    try:
        counts = backfill(bind)
        log.info("Job titles: %s", counts)
    except Exception:  # pragma: no cover - every statement above is already guarded; this is the last line of defence
        log.warning("Job titles were not filled in; run `python -m app.cli refresh-job-titles`.", exc_info=True)
    if INDEX not in {item["name"] for item in sa.inspect(bind).get_indexes(TABLE)}:
        op.create_index(INDEX, TABLE, [sa.text("lower(job_title)")])


def downgrade() -> None:
    op.execute(f"DROP INDEX IF EXISTS {INDEX}")
    op.execute(f"ALTER TABLE {TABLE} DROP CONSTRAINT IF EXISTS {CHECK}")
    op.execute(f"ALTER TABLE {TABLE} DROP COLUMN IF EXISTS job_title_source")
    op.execute(f"ALTER TABLE {TABLE} DROP COLUMN IF EXISTS job_title")


# ------------------------------------------------------------------------------------------------------------- backfill

PREFERENCE_KEY = "screening.jobPreference"
RESUME_CHARS = 8000
RESUME_PAGES = 16
MAX_HISTORY_ROWS = 100
MAX_ADDITIONAL_DOCUMENTS = 50


def _experience_sql(resume: str) -> str:
    """Project up to one history's worth of title and date fields in their original role order."""
    history = f"{resume} -> 'experience'"
    return f"""(SELECT jsonb_agg((
                   SELECT jsonb_object_agg(field.key, field.value) FROM jsonb_each(e) AS field
                    WHERE jsonb_typeof(field.value) = 'string'
                      AND field.key IN ('designation', 'title', 'position', 'role', 'job_title', 'jobTitle',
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
# Migration 0072 has a frozen copy of this projection.
PROFILE_SQL = f"""
SELECT c.id, c.updated_at, c.job_title, c.job_title_source, c.designations, c.skills, c.work_history, c.source, c.source_detail,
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
UPDATE_SQL = """
UPDATE crm_candidates AS c SET job_title = v.title, job_title_source = v.source
  FROM unnest(CAST(:ids AS varchar[]), CAST(:titles AS varchar[]), CAST(:sources AS varchar[])) AS v(id, title, source)
 WHERE c.id = v.id AND c.job_title_source IS DISTINCT FROM 'manual'
   AND (c.job_title IS DISTINCT FROM v.title OR c.job_title_source IS DISTINCT FROM v.source)
"""
RESUME_SQL = f"SELECT id, left(resume_text, {RESUME_CHARS}) AS resume_text FROM crm_candidates WHERE id = ANY(:ids)"


def _row_evidence(row) -> "Evidence":
    channel, _message = channel_of(row["source_detail"])
    return Evidence(
        designations=row["designations"], preference_mark=row["preference_mark"], work_history=row["work_history"],
        job_applied=row["job_applied"], channel=channel, candidate_source=row["source"], skills=row["skills"],
        **resume_fields(row["primary_resume"], row["additional_resumes"]),
    )


def backfill(bind, *, batch_size: int = BATCH, budget_seconds: float | None = BUDGET_SECONDS, today: date | None = None) -> dict:
    """Give every candidate without a typed title its automatic title. Returns the counts (read, updated, manual, unchanged,
    skipped) and, when it stopped early, why."""
    today = today or date.today()
    started = time.monotonic()
    # A zero budget historically means finish exactly one batch. None leaves the whole run unbudgeted.
    deadline = started + budget_seconds if budget_seconds is not None and budget_seconds > 0 else None
    counts: dict[str, Any] = {"read": 0, "updated": 0, "manual": 0, "unchanged": 0, "skipped": 0}
    caller_timeout_ms = None
    set_timeout = sa.text("SELECT set_config('statement_timeout', :timeout, true)")

    def expired():
        if deadline is not None and time.monotonic() >= deadline:
            counts["stopped"] = "time limit"
            return True
        return False

    def run(statement, params, read, failure):
        nonlocal caller_timeout_ms
        if expired():
            return None
        shortened = False
        try:
            with bind.begin_nested():
                if deadline is not None:
                    if caller_timeout_ms is None:
                        # pg_settings reports this setting in milliseconds, regardless of its display unit.
                        caller_timeout_ms = bind.scalar(sa.text("SELECT setting::integer FROM pg_settings WHERE name = 'statement_timeout'"))
                    remaining_ms = int((deadline - time.monotonic()) * 1000)
                    if remaining_ms < 1:
                        counts["stopped"] = "time limit"
                        return None
                    shortened = caller_timeout_ms == 0 or remaining_ms < caller_timeout_ms
                    if shortened:
                        bind.execute(set_timeout, {"timeout": str(remaining_ms)})
                value = read(bind.execute(sa.text(statement), params))
                if shortened:
                    # On error, rolling back this savepoint restores the setting along with the data.
                    bind.execute(set_timeout, {"timeout": str(caller_timeout_ms)})
                return value
        except Exception as error:
            canceled = getattr(getattr(error, "orig", None), "sqlstate", None) == "57014"
            if shortened and canceled and time.monotonic() >= deadline - 0.001:
                counts["stopped"] = "time limit"
            else:
                counts["stopped"] = failure
                log.warning("Job title backfill: a statement failed and was rolled back.", exc_info=True)
            return None

    after = ""
    while True:
        rows = run(PROFILE_SQL + " WHERE c.id > :after ORDER BY c.id LIMIT :limit", {"after": after, "limit": batch_size},
                   lambda result: result.mappings().all(), "a read failed")
        if rows is None:
            break
        if not rows:
            break
        after = rows[-1]["id"]
        results, waiting = {}, {}
        for row in rows:
            if expired():
                return counts
            counts["read"] += 1
            try:
                if row["job_title_source"] == MANUAL:
                    counts["manual"] += 1
                    continue
                evidence = _row_evidence(row)
                found = profile_title(evidence, today, resume_text_pending=True)
                if found:
                    results[row["id"]] = (found, row)
                else:
                    waiting[row["id"]] = (evidence, row)
            except Exception:
                counts["skipped"] += 1
        texts = run(RESUME_SQL, {"ids": list(waiting)}, lambda result: dict(result.all()), "a read failed") if waiting else {}
        if texts is None:   # write what the profiles gave, leave the rest untouched, and stop
            counts["skipped"] += len(waiting)
            waiting = {}
            if counts["stopped"] == "time limit":
                break
        if waiting:
            for candidate_id, (evidence, row) in waiting.items():
                if expired():
                    return counts
                try:
                    evidence.resume_text = texts.get(candidate_id)
                    results[candidate_id] = (text_title(evidence, today) or (None, None), row)
                except Exception:
                    counts["skipped"] += 1
        changes = [(candidate_id, title, source) for candidate_id, ((title, source), row) in results.items()
                   if (title, source) != (row["job_title"], row["job_title_source"])]
        counts["unchanged"] += len(results) - len(changes)
        if changes:
            ids, titles, sources = (list(column) for column in zip(*changes))
            written = run(UPDATE_SQL, {"ids": ids, "titles": titles, "sources": sources}, lambda result: result.rowcount or 0,
                          "a write failed")
            if written is None:
                counts["skipped"] += len(changes)
                break
            counts["updated"] += written
        if "stopped" in counts:
            break
        if budget_seconds is not None and time.monotonic() - started >= budget_seconds:
            counts["stopped"] = "time limit"
            log.warning("Job title backfill stopped after %.0f s; the API fills the rest in the background when it starts.", budget_seconds)
            break
    return counts


# ---------------------------------------------------- frozen rules: app/services/job_titles.py as of 0072 (2026-12-09)

MAX_LENGTH = 120
MANUAL = "manual"
# Where a title came from (``crm_candidates.job_title_source``; the CHECK constraint lists the same values).
SOURCES = (MANUAL, "preferred", "experience", "resume", "email", "whatsapp", "skills")
# field_sources key of the job preferred ("manual" = typed by a person, "extracted" = filled from a document).

# --------------------------------------------------------------------------------------------------------- the catalogue
#
# (title, patterns). Patterns are regular expressions over normalised text (lower case, accents removed, every other
# character a single space). Within a phrase the role noun decides: the match that ENDS last wins, then the longer match,
# then the earlier entry here (so specific entries come before the generic ones they contain: "Civil Engineer" before
# "Engineer", "HVAC Technician" before "Technician").
CATALOGUE: tuple[tuple[str, tuple[str, ...]], ...] = (
    # Construction and industrial trades
    ("Welder", (r"welders?", r"welding(?: (?:technician|technicians|operator|operators|worker|workers|specialist|man))?", r"tig", r"mig", r"smaw", r"gtaw", r"fcaw")),
    ("Fabricator", (r"fabricators?", r"fabrication(?: (?:worker|workers|technician|man))?")),
    ("Steel Fixer", (r"steel fix(?:er|ers|ing)", r"bar bend(?:er|ers|ing)", r"rebar(?: (?:fixer|fixers|worker|workers|bender|benders))?",
                     r"reinforcement (?:fixer|fixers|worker|workers)")),
    ("Fitter", (r"(?:pipe ?)?fitters?", r"pipe fitting", r"millwrights?")),
    ("Scaffolder", (r"scaffolders?", r"scaffolding(?: (?:erector|erectors|worker|workers|fitter|fitters))?", r"scaffold (?:erector|erectors|fixer|fixers|worker|workers)")),
    ("Rigger", (r"riggers?", r"rigging")),
    ("Carpenter", (r"carpenters?", r"carpentry", r"joiners?", r"joinery", r"shuttering(?: carpenters?)?", r"form ?work(?: carpenters?)?")),
    ("Mason", (r"masons?", r"masonry", r"brick ?layers?", r"block ?(?:layers?|work)", r"tilers?", r"tile (?:fixer|fixers|mason|masons|setter|setters|layer|layers)",
               r"plasterers?", r"marble (?:fixer|fixers|mason|masons)")),
    ("Painter", (r"painters?", r"painting")),
    ("Insulator", (r"insulators?", r"insulation (?:worker|workers|technician|technicians|fitter|fitters)")),
    ("Electrician", (r"electricians?", r"wire ?m[ae]n", r"line ?m[ae]n", r"cable (?:jointer|jointers|puller|pullers)",
                     r"electrical (?:technician|technicians|fitter|fitters|wireman|wiremen|worker|workers|maintenance|installer|installers|mechanic|mechanics)")),
    ("Plumber", (r"plumbers?", r"plumbing(?: (?:technician|technicians|worker|workers|man))?")),
    ("HVAC Technician", (r"hvac(?: (?:technician|technicians|mechanic|mechanics|fitter|fitters|installer|installers|man))?", r"refrigeration",
                         r"(?:ac|a c|air condition(?:ing|er)?|chiller|duct) (?:technician|technicians|mechanic|mechanics|fitter|fitters|installer|installers|man)")),
    ("Mechanic", (r"mechanics?", r"(?:auto|automobile|diesel|motor|vehicle|car|bike|heavy equipment|heavy vehicle) technicians?")),
    ("Machinist", (r"machinists?", r"cnc(?: (?:operator|operators|machinist|machinists|programmer|programmers|technician|technicians))?", r"lathe (?:operator|operators|machinist|machinists)")),
    ("Equipment Operator", (r"(?:crane|tower crane|mobile crane|forklift|fork lift|excavator|jcb|bulldozer|dozer|loader|wheel loader|backhoe|grader|roller|bobcat|"
                            r"shovel|telehandler|manlift|boom lift|heavy equipment|equipment|plant|machine) operators?",)),
    ("Delivery Rider", (r"delivery (?:boy|boys|rider|riders|man|men|driver|drivers|executive|executives|staff)", r"(?:bike|motor ?bike|motorcycle) riders?")),
    ("Driver", (r"drivers?(?! licen[cs]e)", r"chauffeurs?")),
    ("Foreman", (r"fore ?m[ae]n", r"charge ?hands?")),
    ("Supervisor", (r"supervisors?", r"site incharge")),
    ("Safety Officer", (r"(?:safety|hse|hsse|ehs|fire safety) (?:officer|officers|supervisor|supervisors|inspector|inspectors|steward|stewards|coordinator|coordinators|"
                        r"engineer|engineers|manager|managers|assistant|assistants|advisor|advisors|incharge)", r"fire ?watch(?:m[ae]n)?")),
    ("Inspector", (r"inspectors?",)),
    ("Quantity Surveyor", (r"quantity surveyors?",)),
    ("Surveyor", (r"surveyors?",)),
    ("Draftsman", (r"draft(?:s|ing)?m[ae]n", r"draughts?m[ae]n", r"(?:auto ?)?cad (?:operator|operators|technician|technicians|designer|designers|draftsman|draughtsman)")),
    ("Civil Engineer", (r"civil (?:site |project |structural |design |planning )?engineers?",)),
    ("Mechanical Engineer", (r"mechanical (?:site |project |maintenance |design )?engineers?",)),
    ("Electrical Engineer", (r"electrical (?:site |project |maintenance |design )?engineers?", r"eletrical engineers?")),
    ("Software Developer", (r"software (?:developer|developers|engineer|engineers|programmer|programmers|tester|testers|test engineer|test engineers)",
                            r"(?:web|java|python|php|dot ?net|android|ios|front ?end|back ?end|full ?stack|mobile|app|sql) (?:developer|developers|programmer|programmers)",
                            r"programmers?", r"developers?", r"coders?")),
    ("IT Support", (r"(?:it|computer|desktop|technical|system|systems) support(?: (?:engineer|engineers|technician|technicians|executive|executives|staff|officer|officers))?",
                    r"(?:system|systems|network) administrators?", r"network (?:engineer|engineers|technician|technicians)",
                    r"it (?:technician|technicians|assistant|assistants|executive|executives|officer|officers|engineer|engineers)")),
    ("Engineer", (r"engineers?", r"engineering")),
    ("Lab Technician", (r"(?:lab|laboratory|medical lab|medical laboratory|pathology) (?:technician|technicians|technologist|technologists|assistant|assistants)", r"lab tech")),
    ("Technician", (r"technicians?",)),
    ("Labourer", (r"labou?rers?", r"labou?rs?(?! (?:card|contract|law|laws|department|ministry|office|court|permit|camp|supply|accommodation|license|licence))",
                  r"general (?:worker|workers|helper|helpers)", r"construction workers?", r"unskilled(?: workers?)?", r"manual workers?")),
    ("Helper", (r"helpers?", r"khalasi")),
    # Hospitality, health and home
    ("Chef", (r"chefs?", r"sous", r"commis(?: (?:chef|chefs|cook|cooks|i|ii|iii|1|2|3))?", r"cdp", r"chef de partie", r"demi chef(?: de partie)?",
              r"tandoor(?:i)?(?: (?:chef|chefs|cook|cooks|man|specialist|specialists))?")),
    ("Cook", (r"cooks?", r"cooking")),
    ("Baker", (r"bakers?", r"bakery (?:worker|workers|staff|man|assistant)", r"confectioners?")),
    ("Butcher", (r"butchers?", r"meat cutters?")),
    ("Barista", (r"baristas?",)),
    ("Bartender", (r"bar ?tenders?", r"barm[ae]n")),
    ("Waiter", (r"waiters?", r"waitress(?:es)?", r"waiting staff", r"stewards?", r"stewardess(?:es)?",
                r"(?:fnb|restaurant|banquet|room service) (?:attendant|attendants|server|servers|steward|stewards|service|captain|captains)")),
    ("Cleaner", (r"cleaners?", r"cleaning (?:staff|worker|workers|crew|attendant|attendants|boy|boys|lady|man)", r"janitors?", r"janitorial (?:staff|worker|workers)",
                 r"house ?keeping(?: (?:staff|attendant|attendants|boy|boys|worker|workers|man))?", r"house ?keepers?", r"room (?:attendant|attendants|boy|boys)",
                 r"sweepers?", r"kitchen stewards?", r"dish ?washers?", r"pot washers?", r"utility (?:worker|workers|man)")),
    ("Housemaid", (r"house ?maids?", r"maids?", r"domestic (?:worker|workers|helper|helpers|help|staff)", r"nann(?:y|ies)", r"baby ?sitters?")),
    ("Caregiver", (r"care ?givers?", r"care ?takers?", r"patient (?:care|attendant|attendants)", r"ward (?:boy|boys|attendant|attendants)",
                   r"nursing (?:aide|aides|assistant|assistants|attendant|attendants)", r"home ?care (?:worker|workers|assistant|assistants)")),
    ("Nurse", (r"nurses?", r"nursing(?: (?:staff|officer|officers|superintendent))?", r"gnm", r"anm", r"b ?sc nursing", r"midwi(?:fe|ves)")),
    ("Doctor", (r"doctors?", r"physicians?", r"mbbs", r"medical officers?", r"surgeons?", r"dentists?", r"general practitioners?")),
    ("Pharmacist", (r"pharmacists?", r"pharmacy (?:assistant|assistants|technician|technicians)", r"chemists?")),
    ("Physiotherapist", (r"physio ?therapists?", r"physios?")),
    ("Barber", (r"barbers?", r"hair ?dressers?", r"hair (?:stylist|stylists|cutter|cutters)", r"salon (?:staff|worker|workers|man)")),
    ("Beautician", (r"beauticians?", r"beauty (?:therapist|therapists|specialist|specialists|advisor|advisors|consultant|consultants)", r"make ?up artists?",
                    r"nail (?:technician|technicians|artist|artists)", r"spa therapists?", r"massage therapists?")),
    ("Tailor", (r"tailors?", r"tailoring", r"sewing (?:machine )?operators?", r"seamstress(?:es)?", r"stitchers?", r"stitching")),
    ("Gardener", (r"gardeners?", r"gardening", r"landscap(?:er|ers|ing)(?: (?:worker|workers|labou?rers?))?", r"horticulturists?")),
    ("Farm Worker", (r"farm (?:worker|workers|labou?rer|labou?rers|hand|hands)", r"agricultur(?:e|al) (?:worker|workers|labou?rer|labou?rers)", r"farmers?",
                     r"shepherds?", r"(?:poultry|dairy|camel|cattle) (?:worker|workers|farm worker|farm workers|boy|boys|man)")),
    ("Packer", (r"packers?", r"packing (?:staff|worker|workers|man|operator|operators)", r"packaging (?:staff|worker|workers|operator|operators)")),
    # Office and commerce
    ("Accountant", (r"accountants?", r"accounts? (?:assistant|assistants|executive|executives|officer|officers|clerk|clerks|manager|managers|head|staff)",
                    r"accounting (?:assistant|assistants|clerk|clerks|staff)", r"book ?keepers?", r"auditors?")),
    ("Cashier", (r"cashiers?", r"cash (?:clerk|clerks|officer|officers)")),
    ("Sales Executive", (r"sales ?m[ae]n", r"sales ?(?:person|persons|people|executive|executives|representative|representatives|rep|reps|associate|associates|officer|officers|"
                         r"assistant|assistants|staff|girl|girls|boy|boys|consultant|consultants|coordinator|coordinators|engineer|engineers|manager|managers)",
                         r"marketing (?:executive|executives|officer|officers|assistant|assistants|manager|managers)",
                         r"business development (?:executive|executives|officer|officers|manager|managers)", r"counter sales")),
    ("Receptionist", (r"receptionists?", r"front (?:office|desk)(?: (?:executive|executives|assistant|assistants|officer|officers|staff|agent|agents|associate|associates|manager))?",
                      r"reception (?:staff|executive|executives|assistant|assistants)", r"guest relations? (?:executive|executives|officer|officers|agent|agents)")),
    ("Customer Service Executive", (r"tele ?callers?", r"call (?:center|centre) (?:executive|executives|agent|agents|staff)",
                                    r"customer (?:service|services|care|support|relations?) (?:executive|executives|representative|representatives|agent|agents|officer|officers|"
                                    r"associate|associates|assistant|assistants|staff)")),
    ("Office Assistant", (r"office (?:assistant|assistants|boy|boys|helper|helpers|staff|attendant|attendants|clerk|clerks|administrator|administrators|executive|executives|coordinator|coordinators)",
                          r"clerks?", r"peons?", r"tea boys?", r"data entry(?: (?:operator|operators|clerk|clerks|executive|executives))?", r"computer operators?",
                          r"(?:admin|administrative|administration) (?:assistant|assistants|executive|executives|officer|officers|staff|clerk|clerks|coordinator|coordinators)",
                          r"typists?", r"secretar(?:y|ies)")),
    ("Storekeeper", (r"store ?keepers?", r"store ?keeping", r"store ?m[ae]n", r"stores? (?:assistant|assistants|clerk|clerks|incharge|keeper|keepers|officer|officers|supervisor|supervisors)",
                     r"warehouse ?(?:keeper|keepers|assistant|assistants|m[ae]n|worker|workers|staff|associate|associates|clerk|clerks)")),
    ("Security Guard", (r"security (?:guard|guards|officer|officers|supervisor|supervisors|staff|man|men|personnel|incharge)", r"guards?", r"watch ?m[ae]n", r"bouncers?")),
    ("Teacher", (r"teachers?", r"tutors?", r"lecturers?", r"professors?", r"teaching (?:staff|faculty)")),
    ("Manager", (r"managers?",)),
    ("Operator", (r"operators?",)),
)

# Titles that say too little on their own to be read out of free text (a chat line, a whole resume): "the manager",
# "an engineer", "worked as helper". They still count when a field holds them as the title.
GENERIC = frozenset({"Engineer", "Technician", "Operator", "Supervisor", "Foreman", "Manager", "Helper", "Labourer", "Inspector"})

TITLES: tuple[str, ...] = tuple(title for title, _patterns in CATALOGUE)
_RULES = tuple((title, re.compile(r"\b(?:" + "|".join(patterns) + r")\b")) for title, patterns in CATALOGUE)
_BY_KEY = {title.casefold(): title for title in TITLES}
# The trades a resume names, counted in ONE pass over its text (a pattern per title would scan it 57 times). Generic titles
# are left out; where two patterns match at the same place the earlier catalogue entry counts.
_TRADES = re.compile(r"\b(?:" + "|".join(f"(?P<t{index}>{'|'.join(patterns)})" for index, (title, patterns) in enumerate(CATALOGUE)
                                          if title not in GENERIC) + r")\b")
_TRADE_OF = {f"t{index}": title for index, (title, _patterns) in enumerate(CATALOGUE) if title not in GENERIC}

# Abbreviations written several ways, joined before a phrase is split into parts.
_JOINED = (
    (re.compile(r"\bf\s*(?:&|and|n)\s*b\b"), "fnb"),
    (re.compile(r"\bfood\s*(?:&|and)\s*beverages?\b"), "fnb"),
    (re.compile(r"\ba\s*/\s*c\b"), "ac"),
    (re.compile(r"\bh\s*/\s*keeping\b"), "housekeeping"),
    (re.compile(r"\bin\s*-?\s*charge\b"), "incharge"),
)
# A phrase is read part by part: "Welder cum Fabricator", "Fitter / Welder", "Driver (Heavy)", "Welder - 6G", "Electrician
# at ABC", "Application for the post of Welder". The first part that names a title wins.
_SPLIT = re.compile(r"\s*(?:[/\\,;|+&()\[\]{}:]|\s[-–—]+\s|[–—]|\b(?:cum|and|or|with|at|in|for|from|to)\b)\s*")
_ACRONYM = re.compile(r"\b((?:[a-z]\.){2,}[a-z]?\.?|(?:[a-z]\.)(?=[a-z]\b)[a-z])", re.I)
_SENIORITY = frozenset({"senior", "sr", "snr", "junior", "jr", "jnr", "trainee", "apprentice", "chief", "head", "lead", "principal",
                        "experienced", "skilled", "semiskilled", "certified", "qualified", "expert", "professional", "asst", "dy", "deputy"})
_GRADE = re.compile(r"\b(?:grade|class|level|category|cat|gr)\s*[a-z0-9]{1,3}\b|\b[1-6]\s*g\b|\b(?:ii|iii|iv)\b", re.I)
# Words that are never part of a job title: document words, greetings, places, filler. A fallback containing one is refused.
_JUNK = frozenset({
    "resume", "resumes", "cv", "cvs", "curriculum", "vitae", "vita", "biodata", "bio", "profile", "application", "applicant", "apply", "applied",
    "applying", "candidate", "name", "mr", "mrs", "ms", "miss", "dear", "sir", "madam", "mam", "hi", "hello", "hai", "hey", "please", "pls", "plz",
    "thanks", "thank", "regards", "job", "jobs", "post", "position", "vacancy", "vacancies", "opening", "career", "objective", "summary",
    "experience", "fresher", "details", "personal", "document", "documents", "file", "scan", "scanned", "image", "img", "photo", "pdf", "doc",
    "docx", "jpg", "jpeg", "png", "page", "copy", "card", "passport", "aadhaar", "aadhar", "visa", "certificate", "licence", "license", "offer",
    "letter", "signed", "medical", "police", "clearance", "ticket", "receipt", "india", "indian", "saudi", "arabia", "uae", "dubai", "qatar",
    "kuwait", "oman", "bahrain", "gulf", "abroad", "overseas", "kerala", "tamil", "nadu", "chennai", "mumbai", "delhi", "years", "year",
    "months", "month", "na", "nil", "none", "null", "nan", "not", "applicable", "unknown", "other", "others", "various", "any", "yes", "no",
    "new", "test", "sample", "attached", "attachment", "find", "kindly", "urgent", "good", "morning", "evening", "am", "is", "my", "me",
    "i", "we", "you", "your", "this", "that", "here", "there", "looking", "want", "need", "send", "sent", "received", "whatsapp", "email",
    "mail", "phone", "mobile", "contact", "address", "date", "dob", "age", "male", "female", "married", "single", "nationality",
    "staff", "employee", "employees", "work", "works", "worker", "workers", "company", "ltd", "pvt", "limited", "private", "llc", "co",
    "group", "industries", "services", "trading", "contracting", "est", "establishment", "enterprises", "solutions", "technologies",
})
_SMALL = frozenset({"of", "and", "the", "in", "for", "to", "at", "on", "a", "an", "de"})
_KEEP_UPPER = frozenset({"qa", "qc", "hr", "it", "ac", "hvac", "cnc", "hse", "mep", "cad", "elv", "bms", "gm", "pro", "cctv", "mis", "ndt", "tig",
                         "mig", "htv", "lmv", "ltv", "hmv", "jcb", "cdp", "pa", "pr", "vp", "ceo", "cfo", "coo", "ehs", "hsse", "ups", "plc", "scada", "bpo"})


# ------------------------------------------------------------------------------------------------------------- reading text

def _text(value: Any, limit: int = 2000) -> str:
    """A plain string from any JSON value (anything that is not text is no text)."""
    if isinstance(value, bool) or value is None:
        return ""
    if isinstance(value, (int, float)):
        return ""
    if not isinstance(value, str):
        return ""
    return " ".join(value.replace("\x00", " ").split())[:limit]


def _strings(value: Any, limit: int = 50) -> list[str]:
    """The non-empty strings of a JSON list (or a lone string)."""
    if isinstance(value, str):
        value = [value]
    if not isinstance(value, (list, tuple)):
        return []
    return [text for text in (_text(item, 300) for item in value[:limit]) if text]


def _ascii(text: str) -> str:
    return unicodedata.normalize("NFKD", text).encode("ascii", "ignore").decode("ascii")


def _normal(text: str) -> str:
    """Lower case, accents removed, every run of other characters one space."""
    return " ".join(re.sub(r"[^a-z0-9]+", " ", text.lower()).split())


def _parts(text: str) -> list[tuple[str, str]]:
    """(original wording, normalised) of each part of a phrase, in reading order."""
    text = _ascii(text)
    text = re.sub(r"(?<=[a-z])(?=[A-Z])", " ", text)                   # camelCase file names: "ElectricianCV" -> "Electrician CV"
    text = _ACRONYM.sub(lambda match: match.group(0).replace(".", ""), text)   # "C.D.P." -> "CDP", "A.C" -> "AC"
    lowered = text.lower()
    for pattern, replacement in _JOINED:
        lowered = pattern.sub(replacement, lowered)
    if lowered != text.lower():
        text = lowered                                                          # an abbreviation was joined: the original case is not kept
    out = []
    for original in _SPLIT.split(text):
        normal = _normal(original)
        if normal:
            out.append((original.strip(), normal))
    return out


def _best(normal: str, *, generic: bool = True) -> str | None:
    """The catalogue title a normalised phrase names: the match ending last, then the longest, then the earlier entry."""
    best: tuple[tuple[int, int, int], str] | None = None
    for order, (title, pattern) in enumerate(_RULES):
        if not generic and title in GENERIC:
            continue
        for match in pattern.finditer(normal):
            key = (match.end(), match.end() - match.start(), -order)
            if best is None or key > best[0]:
                best = (key, title)
    return best[1] if best else None


def catalogue_title(text: Any, *, generic: bool = True) -> str | None:
    """The catalogue title a phrase names (no fallback), or None."""
    raw = _text(text)
    if not raw:
        return None
    for _original, normal in _parts(raw):
        found = _best(normal, generic=generic)
        if found:
            return found
    return None


def _title_case(words: list[str], *, acronyms: bool = True) -> str:
    """Each word capitalised; known abbreviations ("HVAC", "QA") in capitals, and with ``acronyms`` any other short word
    written in capitals inside mixed-case text ("HR Executive") kept as written."""
    out = []
    for index, word in enumerate(words):
        lowered = word.lower()
        if lowered in _KEEP_UPPER:
            out.append(word.upper())
        elif acronyms and word.isupper() and 2 <= len(word) <= 4 and lowered not in _SMALL:
            out.append(word)
        elif index and lowered in _SMALL:
            out.append(lowered)
        else:
            out.append(lowered[:1].upper() + lowered[1:])
    return " ".join(out)


def plausible_title(text: Any) -> str | None:
    """An unknown title in the person's own words, tidied ("pipe insulator" -> "Pipe Insulator"), or None when the text does
    not read like a job title: more than four words, any digit, an e-mail / web address, or a document / greeting word."""
    raw = _text(text, 200)
    if not raw or "@" in raw or re.search(r"https?:|www\.", raw, re.I):
        return None
    raw = _GRADE.sub(" ", _ascii(raw))
    if re.search(r"\d", raw):
        return None
    words = re.sub(r"[^A-Za-z' ]+", " ", raw).replace("'", "").split()
    while words and words[0].lower() in _SENIORITY:
        words = words[1:]
    while words and words[-1].lower() in _SMALL:
        words = words[:-1]
    if not 1 <= len(words) <= 4 or sum(len(word) for word in words) > 40:
        return None
    lowered = [word.lower() for word in words]
    if any(word in _JUNK or word in _SENIORITY for word in lowered) or not any(len(word) >= 3 for word in lowered):
        return None
    if all(word in _SMALL for word in lowered) or len(set(lowered)) == 1 and len(lowered) > 1:
        return None
    return _title_case(words, acronyms=not raw.isupper())


def canonical_title(text: Any, *, fallback: bool = True) -> str | None:
    """One title for any wording: the catalogue title the phrase names, else (``fallback``) the first part's own words when
    they read like a job title, else None."""
    raw = _text(text)
    if not raw:
        return None
    parts = _parts(raw)
    for _original, normal in parts:
        found = _best(normal)
        if found:
            return found
    if fallback and parts:
        return plausible_title(parts[0][0])
    return None


# -------------------------------------------------------------------------------------------------- the most recent job

_MONTH_NUMBER = {name: number for number, name in enumerate(("jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"), start=1)}
_DATE = re.compile(
    r"""
    (?P<present>\b(?:present|currently|current|till\s+(?:date|now|today)|to\s+date|until\s+now|now|ongoing|today)\b)
  | (?P<dmy>\b(?P<d1>\d{1,2})[/.\-](?P<m1>\d{1,2})[/.\-](?P<y1>\d{4})\b)
  | (?P<ymd>\b(?P<y2>\d{4})[/.\-](?P<m2>\d{1,2})[/.\-](?P<d2>\d{1,2})\b)
  | (?P<my>\b(?P<m3>\d{1,2})[/.\-](?P<y3>\d{4})\b)
  | (?P<ym>\b(?P<y4>\d{4})[/.\-](?P<m4>\d{1,2})\b)
  | (?P<mon>\b(?P<mn>january|jan|february|feb|march|mar|april|apr|may|june|jun|july|jul|august|aug|september|sept|sep|october|oct|november|nov|december|dec)\b\.?\s*(?:,\s*)?(?:(?P<y5>\d{4})\b|['’]\s*(?P<y6>\d{2})\b))
  | (?P<y>\b(?P<y7>(?:19|20)\d{2})\b)
    """,
    re.I | re.X,
)
_ONGOING = re.compile(r"\b(?:since|onwards?)\b", re.I)
_PRESENT = "present"
_TITLE_KEYS = ("designation", "title", "position", "role", "job_title", "jobTitle")
_START_KEYS = ("start", "start_date", "startDate", "from")
_END_KEYS = ("end", "end_date", "endDate", "to")
_PERIOD_KEYS = ("period", "dates", "date_range", "tenure", "duration", "years")


def _dates(text: str, today: date) -> list:
    """The dates in a text, in reading order: "present" or (year, month or None). Impossible dates are left out."""
    found: list = []
    for match in _DATE.finditer(text[:300]):
        if match.group("present"):
            found.append(_PRESENT)
            continue
        if match.group("dmy"):
            day, month, year = int(match.group("d1")), int(match.group("m1")), int(match.group("y1"))
            valid = 1 <= day <= 31 and 1 <= month <= 12
        elif match.group("ymd"):
            year, month, day = int(match.group("y2")), int(match.group("m2")), int(match.group("d2"))
            valid = 1 <= day <= 31 and 1 <= month <= 12
        elif match.group("my"):
            month, year = int(match.group("m3")), int(match.group("y3"))
            valid = 1 <= month <= 12
        elif match.group("ym"):
            year, month = int(match.group("y4")), int(match.group("m4"))
            valid = 1 <= month <= 12
        elif match.group("mon"):
            month = _MONTH_NUMBER[match.group("mn").lower()[:3]]
            year = int(match.group("y5")) if match.group("y5") else 2000 + int(match.group("y6"))
            valid = True
        else:
            year, month, valid = int(match.group("y7")), None, True
        if valid and 1950 <= year <= today.year + 1:
            found.append((year, month))
    return found


def _first(entry: dict, keys: tuple[str, ...]) -> str:
    for key in keys:
        text = _text(entry.get(key), 300)
        if text:
            return text
    return ""


def job_dates(entry: Any, today: date) -> tuple[int, int] | None:
    """(end, start) of one job as month numbers (year * 12 + month - 1), for ranking by recency; None when it has no date.

    "Present", "current", "till date", "now", "ongoing" (or "since 2019") end today. A job with only a start is known to have
    run at least until then, so its start is its end; a job with only an end ranks before any job that ended earlier."""
    if not isinstance(entry, dict):
        return None
    start = end = None
    start_text, end_text = _first(entry, _START_KEYS), _first(entry, _END_KEYS)
    if start_text:
        found = _dates(start_text, today)
        if found:
            start = found[0]
            if len(found) >= 2 and not end_text:
                end = found[-1]                       # the whole range was written in the start field
    if end_text:
        found = _dates(end_text, today)
        if found:
            end = found[0]
    if start is None and end is None:
        for key in _PERIOD_KEYS:
            text = _text(entry.get(key), 300)
            found = _dates(text, today) if text else []
            if not found:
                continue
            if len(found) >= 2:
                start, end = found[0], found[-1]
            elif found[0] == _PRESENT:
                end = _PRESENT
            elif _ONGOING.search(text):
                start, end = found[0], _PRESENT
            else:
                start = found[0]
            break
    if start is None and end is None:
        return None
    now = today.year * 12 + today.month - 1

    def month(value, last: bool) -> int:
        if value == _PRESENT:
            return now
        year, number = value
        return year * 12 + ((number or (12 if last else 1)) - 1)

    first = month(start, False) if start is not None else None
    final = month(end, True) if end is not None else first
    final = min(final, now)
    return final, first if first is not None else -1


def job_title_of(entry: Any) -> str:
    if isinstance(entry, str):
        return _text(entry, 300)
    if isinstance(entry, dict):
        return _first(entry, _TITLE_KEYS)
    return ""


def by_recency(entries: Any, today: date, *other_histories: Any, additional_resume_histories: Any = None) -> list:
    """The jobs, most recent first: dated jobs by latest end, a tie going to the later start (then the order written);
    undated jobs after every dated one. When no job has a readable date at all, the list keeps the order it was written in:
    a CV lists the latest job first."""
    rows = []
    for history in (entries, *other_histories):
        if isinstance(history, dict):
            history = [history]
        if isinstance(history, (list, tuple)):
            rows.extend(entry for entry in history[:MAX_HISTORY_ROWS] if isinstance(entry, (dict, str)))
    ranked = [(job_dates(entry, today), entry) for entry in rows]
    # A later upload can describe an older job. Only a readable role date adds evidence from another CV.
    if isinstance(additional_resume_histories, list):
        for history in additional_resume_histories[-MAX_ADDITIONAL_DOCUMENTS:]:
            if isinstance(history, list):
                for entry in history[:MAX_HISTORY_ROWS]:
                    when = job_dates(entry, today)
                    if when is not None:
                        ranked.append((when, entry))
    ranked.sort(key=lambda item: item[0] or (-1, -1), reverse=True)
    return [entry for _when, entry in ranked]


def most_recent_title(entries: Any, today: date, *other_histories: Any, additional_resume_histories: Any = None,
                      dated_only: bool = False) -> str | None:
    """The title of the most recent job that gives one (the next most recent when the latest names nothing usable)."""
    for entry in by_recency(entries, today, *other_histories, additional_resume_histories=additional_resume_histories):
        title = canonical_title(job_title_of(entry))
        if title:
            # All remaining jobs are undated once the first undated one is reached.
            if dated_only and job_dates(entry, today) is None:
                return None
            return title
    return None


# ------------------------------------------------------------------------------------------------------------ the evidence

@dataclass
class Evidence:
    """What a candidate's profile holds that can name a job. Every field takes whatever JSON is stored (any shape)."""
    designations: Any = None          # crm_candidates.designations (the job preferred)
    preference_mark: Any = None       # field_sources["screening.jobPreference"]: "manual" (typed) / "extracted" (from a document) / None
    work_history: Any = None          # crm_candidates.work_history rows ({company, designation, country, period})
    resume_experience: Any = None     # ocr_data.resume.experience ({title, start, end, ...})
    job_applied: Any = None           # source_claims.jobApplied
    headline: Any = None              # ocr_data.resume.designation (the resume's own title)
    channel: Any = None               # "email" / "whatsapp": the message that brought the candidate in (from source_detail)
    message_text: Any = None          # accepted for older callers; never title evidence
    message_files: Any = None
    resume_text: Any = None
    skills: Any = None
    additional_resume_histories: Any = None  # one experience array per additional CV, in stored order
    candidate_source: Any = None      # crm_candidates.source survives changes to the receipt pointer
    additional_headlines: Any = None
    resume_page_texts: Any = None


def resume_fields(primary, additional) -> dict:
    """Read the same title fields from stored OCR and the narrow SQL projection."""
    def experience(resume):
        rows = resume.get("experience")
        return [row for row in rows[:MAX_HISTORY_ROWS] if isinstance(row, dict)] if isinstance(rows, list) else []

    primary = primary if isinstance(primary, dict) else {}
    extras = [doc for doc in additional[-MAX_ADDITIONAL_DOCUMENTS:] if isinstance(doc, dict)] if isinstance(additional, list) else []
    texts = []
    for resume in (primary, *extras):
        page_text = resume.get("page_text")
        pages = resume.get("pages")
        if isinstance(pages, list):
            page_text = "\n".join(page["text"][:RESUME_CHARS] for page in pages[:RESUME_PAGES]
                                  if isinstance(page, dict) and isinstance(page.get("text"), str))
        if isinstance(page_text, str) and page_text[:RESUME_CHARS].strip():
            texts.append(page_text[:RESUME_CHARS])
    return dict(headline=primary.get("designation"), resume_experience=experience(primary),
                additional_resume_histories=[experience(doc) for doc in extras],
                additional_headlines=[doc.get("designation") for doc in extras], resume_page_texts=texts)


def channel_of(source_detail: Any) -> tuple[str | None, str | None]:
    """("email" | "whatsapp", message id) from an intake pointer such as "email_message:<id>"; (None, None) otherwise."""
    text = _text(source_detail, 255)
    for prefix, channel in (("email_message:", "email"), ("whatsapp_message:", "whatsapp")):
        if text.startswith(prefix) and len(text) > len(prefix):
            return channel, text[len(prefix):]
    return None, None


def _repeats_headline(designations: list[str], headline: str) -> bool:
    """True when every job preferred only repeats the resume's own headline (the intake copies it there)."""
    if not headline:
        return False
    wanted = canonical_title(headline)
    words = set(_normal(_ascii(headline)).split())
    for value in designations:
        mine = set(_normal(_ascii(value)).split())
        if not ((wanted and canonical_title(value) == wanted) or (mine and mine <= words)):
            return False
    return True


def _from_document(evidence: Evidence, designations: list[str]) -> bool:
    mark = _text(evidence.preference_mark, 20).lower()
    if mark == "extracted":
        return True
    return mark != "manual" and _repeats_headline(designations, _text(evidence.headline, 300))


def profile_title(evidence: Evidence, today: date | None = None, *, resume_text_pending: bool = False) -> tuple[str, str] | None:
    """Select a profile title, deferring intake when the caller still has to load the resume text."""
    today = today or date.today()
    if _intake(evidence):
        # The bounded text read can contain a newer dated job than the structured profile.
        return None if resume_text_pending else _intake_title(evidence, today)
    designations = _strings(evidence.designations)
    from_document = bool(designations) and _from_document(evidence, designations)
    preferred = None
    if designations and not from_document:
        for value in designations:
            preferred = canonical_title(value)
            if preferred:
                break
    if preferred:
        return preferred, "preferred"
    latest = most_recent_title(evidence.work_history, today, evidence.resume_experience,
                               additional_resume_histories=evidence.additional_resume_histories)
    if latest:
        return latest, "experience"
    for value in (_text(evidence.job_applied, 300), *(designations if from_document else ()), _text(evidence.headline, 300)):
        title = canonical_title(value) if value else None
        if title:
            return title, "resume"
    return None


_LABELLED = re.compile(
    r"^[ \t•*\-]*(?:post|position|job title|title|designation|current designation|present designation|current position|present position|"
    r"profession|occupation|trade|category|post applied(?: for)?|position applied(?: for)?|applied for(?: the post of)?|applying for|"
    r"job applied(?: for)?)[ \t]*[:\-–][ \t]*(?P<value>[^\n]{2,80})$",
    re.I | re.M,
)
_ROLE_WORD = re.compile(r"\b(?:post|position|designation|title|profession|occupation|trade|applied|applying)\b", re.I)


def _intake(evidence: Evidence) -> bool:
    return evidence.candidate_source in ("email", "whatsapp") or evidence.channel in ("email", "whatsapp")


_WORK_SECTION = re.compile(r"(?:(?:work(?:ing)?|professional|employment|career) experience|experience|employment(?: history)?|work history)(?: details)?\s*:?", re.I)
_OTHER_SECTION = re.compile(r"(?:(?:technical|key|core|professional) skills|skills|education(?:al)?|qualifications|certifications?|training|interests|references)\b", re.I)
_ROLE_LABEL = re.compile(r"^(?:role|job title|designation|position)\s*:\s*|^(?:worked|working|employed)\s+as\s+(?:an?\s+)?", re.I)
_CV_TITLE_LABEL = re.compile(r"^(?:(?:current|present) )?(?:role|title|job title|designation|occupation|profession|trade|"
                             r"(?:position|post)(?: applied for)?)\s*[:–-]\s*(.{2,80})$", re.I)


def _role_phrase(value: str) -> str | None:
    """A role in a dated CV row, such as 'Welder at Gulf Steel' or 'Role: Glass Glazier'."""
    value = value.strip(" \t•|:()[],;-–—")
    if not value:
        return None
    label = _ROLE_LABEL.match(value)
    phrase = value[label.end():] if label else value
    phrase = re.split(r"\s+(?:at|with|for|[-–—])\s+|\t+|\s{2,}|[|,;(]", phrase, maxsplit=1, flags=re.I)[0].strip()
    if label:
        return canonical_title(phrase)
    words = _normal(_ascii(phrase)).split()
    while words and words[0] in _SENIORITY:
        words.pop(0)
    normal = " ".join(words)
    for title, pattern in _RULES:
        # Also accept a trade and its role noun together, as in "TIG Welder".
        if pattern.fullmatch(normal) or (normal.endswith(" " + title.lower()) and pattern.fullmatch(normal[:-(len(title) + 1)])):
            return title
    return None


def _cv_roles(text: str) -> tuple[list, str | None]:
    """Pair explicit roles with date ranges on the same line or the immediately following period line."""
    roles, headline, previous = [], None, ""
    section = "header"
    lines = re.split(r"[\r\n;]+|(?<=\.)\s+(?=(?:worked|working|employed) as\b)", text[:RESUME_CHARS], flags=re.I)
    for number, raw in enumerate(lines):
        line = raw.strip()
        section_name, separator, content = line.partition(":")
        if separator and _WORK_SECTION.fullmatch(section_name):
            section, previous, line = "work", "", content.strip()
        if _WORK_SECTION.fullmatch(line):
            section, previous = "work", ""
            continue
        if _OTHER_SECTION.match(line):
            section, previous = "other", ""
        if section == "other" or not line or len(line) > 300:
            previous = ""
            continue
        dates = list(_DATE.finditer(line))
        single = len(dates) == 1 and not dates[0]["present"]
        pair = len(dates) == 2 and re.fullmatch(r"\s*(?:[-–—/]|to|until|through)\s*", line[dates[0].end():dates[1].start()], re.I)
        if single or pair:
            first, last = dates[0], dates[-1]
            prefix = line[:first.start()]
            period = line[first.start():last.end()]
            if single and re.search(r"\bsince\s*$", prefix, re.I):
                period = "since " + period
            before = re.sub(r"\b(?:since|from|period|duration)\s*:?\s*$", "", prefix, flags=re.I)
            after = line[last.end():]
            role = _role_phrase(before) or _role_phrase(after)
            if not role and not (before + after).strip(" \t•|:()[],;-–—"):
                role = _role_phrase(previous)
            if role:
                roles.append({"title": role, "period": period})
                previous = ""
                continue
        if not headline:
            labelled = _CV_TITLE_LABEL.fullmatch(line)
            if labelled:
                headline = canonical_title(labelled[1])
            elif section == "header" and number < 6:
                headline = _BY_KEY.get(line.casefold())
        previous = line
        if len(roles) == MAX_HISTORY_ROWS:
            break
    return roles, headline


def _intake_title(evidence: Evidence, today: date) -> tuple[str, str] | None:
    texts = [evidence.resume_text]
    if isinstance(evidence.resume_page_texts, list):
        texts.extend(evidence.resume_page_texts[:MAX_ADDITIONAL_DOCUMENTS + 1])
    parsed = [_cv_roles(text) for text in dict.fromkeys(t[:RESUME_CHARS] for t in texts if isinstance(t, str) and t)]
    extras = evidence.additional_resume_histories
    histories = [h for h in extras[-MAX_ADDITIONAL_DOCUMENTS:] if isinstance(h, list)] if isinstance(extras, list) else []
    latest = most_recent_title(evidence.work_history, today, evidence.resume_experience, *histories,
                               *(rows for rows, _ in parsed), dated_only=True)
    if not latest:
        # Without a dated role, use the saved history and primary CV in their listed order.
        latest = most_recent_title(evidence.work_history, today, evidence.resume_experience)
    if latest:
        return latest, "experience"
    for raw in (evidence.headline, *_strings(evidence.additional_headlines), *(headline for _, headline in parsed)):
        title = canonical_title(raw)
        if title:
            return title, "resume"
    for history in histories:
        title = most_recent_title(history, today)
        if title:
            return title, "experience"
    mark = _text(evidence.preference_mark, 20).lower()
    if mark in ("manual", "extracted"):
        for raw in _strings(evidence.designations):
            title = canonical_title(raw)
            if title:
                return title, "preferred" if mark == "manual" else "resume"
    return None


def _resume_text_title(text: str) -> str | None:
    text = text[:8000]
    if not text.strip():
        return None
    for match in _LABELLED.finditer(text):
        title = canonical_title(match.group("value"))
        if title:
            return title
    # The headline: a short line of a few words among the first few under the name ("ELECTRICIAN", "Certified Pipe Fitter"),
    # naming one trade: not a sentence that happens to name one, nor a list of several ("Welder & Fabricator").
    for line in [line.strip() for line in text.splitlines() if line.strip()][:6]:
        if len(line) <= 60 and len(line.split()) <= 5 and not _ROLE_WORD.search(line) and not re.search(r"[:@\d]", line):
            named = {_TRADE_OF[match.lastgroup] for match in _TRADES.finditer(_normal(_ascii(line)))}
            if len(named) == 1:
                return named.pop()
    # Conservatively, the trade the text names most often: at least twice, and clearly more than any other.
    counts: dict[str, tuple[int, int]] = {}
    for match in _TRADES.finditer(_normal(_ascii(text))):
        title = _TRADE_OF[match.lastgroup]
        count, first = counts.get(title, (0, -match.start()))
        counts[title] = (count + 1, first)
    ranked = sorted(counts.items(), key=lambda item: item[1], reverse=True)
    if ranked and ranked[0][1][0] >= 2 and (len(ranked) == 1 or ranked[0][1][0] > ranked[1][1][0]):
        return ranked[0][0]
    return None


def text_title(evidence: Evidence, today: date | None = None) -> tuple[str, str] | None:
    """Finish selection once the bounded resume text is available."""
    if _intake(evidence):
        return _intake_title(evidence, today or date.today())
    title = _resume_text_title(evidence.resume_text if isinstance(evidence.resume_text, str) else "")
    if title:
        return title, "resume"
    for skill in _strings(evidence.skills, 200):
        title = catalogue_title(skill, generic=False)
        if title:
            return title, "skills"
    return None


def derive_title(evidence: Evidence, today: date | None = None) -> tuple[str | None, str | None]:
    """(title, source) for a candidate, or (None, None) when nothing on the profile names a job."""
    found = profile_title(evidence, today, resume_text_pending=True) or text_title(evidence, today)
    return found if found else (None, None)
