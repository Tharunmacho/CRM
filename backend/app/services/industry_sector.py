"""Industry / sector of a candidate, worked out from their titles and resume.

``classify`` (pure) maps the candidate's evidence onto one value of the ``industry_sector`` option list (migrations 0080 / 0084), in this
order, stopping at the first that names a sector:

1. the job title and preferred titles (all together, by rule order: the catalogue title can be shorter, "Operator", than a preferred one,
   "Drilling Rig Operator");
2. the title of their most recent job (work history and the resume's experience, by date), then the titles of all their jobs;
3. only for a candidate with no title at all: the resume's own "industry" line (it lists the employers' industries, so it never outranks
   a title: an electrician who worked at a refinery is MEP, not Oil & Gas);
4. their skills;
5. the words of the resume text itself (the most named sector), for a resume that gave no title, job or skill.

Categories an administrator adds to the list (Users > Agency settings) are matched first, by the words of their label ("Marine" files a
"Marine Engineer"), so a new category starts collecting resumes at once. Explicit Oil & Gas employer or industry evidence can identify the industry independently of the job title.
A sector a person set (``field_sources['industrySector'] ==
'manual'``, the Data Bank's "Set industry") is never replaced.

``install()`` registers a session ``before_flush`` hook, after job_title_sync's, that works the sector out again for a candidate created in
the flush or whose titles, work history, skills or resume output changed. When nothing names a sector the stored one is kept. Like the
other flush hooks it never fails a save.
"""
from __future__ import annotations

import json
import logging
import re
import time
from typing import Any, Iterable

from sqlalchemy import event, select
from sqlalchemy import inspect as sa_inspect
from sqlalchemy.orm import Session
from sqlalchemy.orm.attributes import PASSIVE_NO_INITIALIZE, get_history

log = logging.getLogger("industry_sector")
_installed = False
MANUAL_KEY = "industrySector"
CATEGORY = "industry_sector"

# The first rule whose word appears wins, so the specific sectors come before the broad ones (an "electrician helper" is MEP, a "welding
# supervisor" is Welders, a "civil engineer" is Construction, a plain "engineer" is Engineering).
RULES: list[tuple[str, tuple[str, ...]]] = [
    # Only words that mean the oil and gas business itself: not "gas" alone (a gas welder or gas cutter), not "pipeline" or "onshore".
    ("Oil & Gas", ("oil & gas", "oil and gas", "oil&gas", "oil field", "oilfield", "petroleum", "petrochemical", "refinery", "offshore", "drilling",
                   "rig", "derrick", "roustabout", "roughneck", "lng", "well testing", "wellhead")),
    ("Safety & Security", ("safety", "hse", "ehs", "security", "guard", "watchman", "fire watch", "fireman", "bouncer", "cctv")),
    ("Healthcare", ("hospital", "healthcare", "health care", "medical", "nurse", "nursing", "doctor", "physician", "pharmacist", "pharmacy", "clinic",
                    "caregiver", "lab technician", "laboratory", "radiographer", "dental", "paramedic", "physiotherapist")),
    ("Chemical & Process", ("chemist", "chemical", "dcs", "control room", "panel operator", "process operator", "production operator",
                            "plant operator", "process technician", "process engineer", "production chemist")),
    ("Hospitality", ("hotel", "hospitality", "restaurant", "chef", "cook", "waiter", "waitress", "steward", "housekeeping", "housekeeper", "barista",
                     "catering", "bartender", "bar captain", "room attendant", "f&b", "commis", "kitchen", "bakery", "baker")),
    ("Finance & Accounts", ("accountant", "accounts", "accounting", "finance", "financial", "audit", "auditor", "banking", "cashier", "bookkeeper",
                            "bookkeeping", "payroll", "taxation")),
    ("IT & Software", ("software", "developer", "programmer", "it support", "it engineer", "it technician", "network engineer", "network administrator",
                       "system administrator", "sysadmin", "web designer", "web developer", "full stack", "data analyst", "computer operator",
                       "desktop support", "devops", "tester")),
    ("Admin & HR", ("hr", "human resource", "human resources", "recruiter", "admin", "administration", "administrative", "office assistant",
                    "office boy", "office coordinator", "receptionist", "front office", "secretary", "data entry", "clerk", "document controller",
                    "typist", "personal assistant", "back office")),
    ("Sales & Marketing", ("sales", "salesman", "marketing", "merchandiser", "business development", "retail", "promoter", "telecaller", "showroom")),
    ("Logistics & Warehouse", ("logistics", "warehouse", "storekeeper", "store keeper", "supply chain", "inventory", "shipping", "freight", "packer",
                               "picker", "courier", "dispatch", "delivery")),
    ("Power plant", ("power plant", "power station", "powerplant", "turbine", "boiler", "substation", "thermal plant", "solar", "wtp", "stp",
                     "water treatment", "utility operator", "power house")),
    ("Precision Industry", ("cnc", "vmc", "machinist", "lathe", "turner", "miller", "milling", "grinder", "grinding", "tool and die", "toolroom",
                            "tool room", "precision", "press operator", "injection moulding", "injection molding")),
    ("Drivers & Operators", ("driver", "operator", "forklift", "crane", "excavator", "heavy equipment", "truck", "trailer", "jcb", "loader", "bus", "rigger")),
    ("MEP", ("mep", "hvac", "plumber", "plumbing", "electrician", "electrical", "ac technician", "air conditioning", "fire fighting", "firefighting",
             "fire alarm", "duct", "ductman", "chiller", "refrigeration")),
    ("Sand blaster", ("sand blaster", "sandblaster", "sand blasting", "sandblasting", "blaster", "blasting", "grit blaster")),
    ("Spray painters", ("spray painter", "spray painting", "spray", "car painter", "auto painter", "industrial painter", "coating")),
    ("Welders", ("welder", "welding", "tig", "mig", "arc welder", "argon")),
    ("Fitters", ("fitter", "fitters", "pipe fitter", "pipefitter", "fitting")),
    ("Fabricator", ("fabricator", "fabrication", "sheet metal", "structural steel")),
    ("Mechanical Helpers", ("helper", "labour", "labor", "labourer", "general worker", "cleaner")),
    ("Construction", ("construction", "mason", "carpenter", "steel fixer", "scaffolder", "scaffolding", "shuttering", "painter", "tile", "tiler",
                      "building", "foreman", "civil", "site supervisor", "plasterer", "surveyor")),
    ("Engineering", ("engineer", "engineering", "mechanical", "draughtsman", "draftsman", "autocad", "qa/qc", "qaqc", "quality control", "technician",
                     "millwright", "instrumentation", "maintenance", "mechanic", "supervisor", "inspector")),
    # Last: a title that names a role but no trade ("Shift Incharge", "Manager") still lands somewhere.
    ("Management", ("manager", "management", "incharge", "in-charge", "in charge", "head", "director", "coordinator", "executive", "officer",
                    "lead", "gm", "general manager")),
]
# Phrases that identify the business, independently of the person's trade.
OIL_GAS_EVIDENCE = r"(^|[^a-z0-9])(oil[[:space:]]*(&|and|/)[[:space:]]*gas|oil[ -]?fields?|petroleum|petrochemicals?|refiner(y|ies)|lng|wellheads?|offshore drilling|drilling rigs?|saudi aramco|adnoc|qatarenergy)([^a-z0-9]|$)"
_oil_gas = re.compile(OIL_GAS_EVIDENCE.replace("[[:space:]]", r"\s"), re.I)

SECTORS = tuple(sector for sector, _ in RULES)
_PATTERNS = [(sector, re.compile(r"(?<![a-z])(?:" + "|".join(re.escape(word) for word in words) + r")(?![a-z])")) for sector, words in RULES]
_STOP = {"and", "or", "the", "of", "&", "industry", "industries", "sector", "others", "other", "general"}


def _custom_pattern(label: str) -> re.Pattern | None:
    """The words of an administrator's category, each also in its singular/plural form ("Marine", "Electricians" ~ "electrician")."""
    words = [word for word in re.findall(r"[a-z0-9]+", label.lower()) if word not in _STOP and len(word) > 2]
    if not words:
        return None
    forms = {form for word in words for form in (word, word[:-1] if word.endswith("s") else word + "s")}
    return re.compile(r"(?<![a-z])(?:" + "|".join(re.escape(form) for form in sorted(forms)) + r")(?![a-z])")


def _sector_of(text: str, custom: Iterable[tuple[str, str]] = ()) -> str | None:
    words = re.sub(r"\s+", " ", text.lower())
    for value, label in custom:
        pattern = _custom_pattern(label)
        if pattern is not None and pattern.search(words):
            return value
    for sector, pattern in _PATTERNS:
        if pattern.search(words):
            return sector
    return None


def _texts(items: Any) -> list[str]:
    if isinstance(items, str):
        return [items] if items.strip() else []
    if isinstance(items, list):
        return [item for item in items if isinstance(item, str) and item.strip()]
    return []


def job_titles(rows: Any, *more: Any) -> list[str]:
    """The titles in lists of jobs ({designation|title|position|role: ...}; work history and the resume's experience share the shape),
    the most recent first (job_titles.by_recency reads their dates)."""
    from datetime import date
    from app.services.job_titles import by_recency
    lists = [items for items in (rows, *more) if isinstance(items, list)]
    try:
        ordered = list(by_recency(lists[0], date.today(), *lists[1:])) if lists else []
    except Exception:   # undated or odd rows: as stored
        ordered = [row for items in lists for row in items]
    titles = []
    for row in ordered:
        if isinstance(row, dict):
            for key in ("designation", "title", "position", "role", "job_title", "jobTitle"):
                value = row.get(key)
                if isinstance(value, str) and value.strip():
                    titles.append(value)
                    break
    return titles


def classify(industry: Any = None, job_title: Any = None, designations: Iterable[Any] = (), *, history: Iterable[str] = (),
             skills: Iterable[Any] = (), custom: Iterable[tuple[str, str]] = (), text: Any = None) -> str | None:
    """The sector of a candidate (see the module notes for the order); None when nothing names one. `custom`: (value, label) of the
    categories an administrator added, matched first."""
    custom = list(custom)
    titles = _texts([job_title, *(designations or [])])
    if titles and (sector := _sector_of(" ; ".join(titles), custom)):
        return sector
    jobs = _texts(list(history or []))   # most recent first
    if jobs and ((sector := _sector_of(jobs[0], custom)) or (sector := _sector_of(" ; ".join(jobs), custom))):
        return sector
    stated = " ".join(_texts(industry)) if not titles and not jobs else ""
    if stated and (sector := _sector_of(stated, custom)):
        return sector
    known = _texts(list(skills or []))
    if known and (sector := _sector_of(" ; ".join(known), custom)):
        return sector
    return _most_named(text, custom) if isinstance(text, str) and text.strip() else None


def _most_named(text: str, custom: Iterable[tuple[str, str]] = ()) -> str | None:
    """The sector whose words a resume's text names most often (the earlier rule on a tie); None when it names none."""
    words = re.sub(r"\s+", " ", text[:20000].lower())
    counts: dict[str, int] = {}
    for value, label in custom:
        pattern = _custom_pattern(label)
        if pattern is not None:
            counts[value] = len(pattern.findall(words))
    for sector, pattern in _PATTERNS:
        counts[sector] = len(pattern.findall(words))
    best = max(counts.items(), key=lambda item: item[1], default=(None, 0))
    return best[0] if best[1] else None


def oil_gas_evidence(industry: Any, history: Any, text: Any) -> bool:
    """Use explicit employer or industry evidence without turning trade words into industry labels."""
    return any(_oil_gas.search(value) for value in (
        " ".join(_texts(industry)),
        json.dumps(history or [], ensure_ascii=False),
        text[:100000] if isinstance(text, str) else "",
    ))


def title_category(title: str) -> str | None:
    """Group related titles in the summary while preserving the full designation."""
    if re.search(r"\bengineer(?:ing|s)?\b", title, re.I):
        return "Engineering"
    return _sector_of(title)


def _resume(ocr_data: Any) -> dict:
    resume = ocr_data.get("resume") if isinstance(ocr_data, dict) else None
    return resume if isinstance(resume, dict) else {}


# The administrator's own categories, read at most once a minute per process (a save must not pay a query each time).
_custom_cache: tuple[float, list[tuple[str, str]]] = (0.0, [])


def custom_categories(session: Session) -> list[tuple[str, str]]:
    global _custom_cache
    stamp, rows = _custom_cache
    if time.monotonic() - stamp < 60:
        return rows
    from app.db.models import FormOption
    found = session.execute(select(FormOption.value, FormOption.label).where(
        FormOption.category == CATEGORY, FormOption.is_active.is_(True)).order_by(FormOption.sort_order)).all()
    rows = [(value, label) for value, label in found if value not in SECTORS]
    _custom_cache = (time.monotonic(), rows)
    return rows


_INPUTS = ("ocr_data", "job_title", "designations", "work_history", "skills", "field_sources", "resume_text")


def _manual(candidate) -> bool:
    sources = candidate.field_sources
    return isinstance(sources, dict) and sources.get(MANUAL_KEY) == "manual"


def _wanted(candidate) -> bool:
    state = sa_inspect(candidate)
    sources = state.dict.get("field_sources")
    if isinstance(sources, dict) and sources.get(MANUAL_KEY) == "manual":
        return False
    if state.key is None:
        return True
    if state.unloaded & {"job_title", "designations"}:   # titles not in memory: leave it
        return False
    return any(get_history(candidate, name, passive=PASSIVE_NO_INITIALIZE).has_changes() for name in _INPUTS)


def _before_flush(session: Session, flush_context, instances) -> None:
    try:
        wanted = [candidate for candidate in (*session.new, *session.dirty)
                  if getattr(candidate, "__tablename__", None) == "crm_candidates" and candidate not in session.deleted and _wanted(candidate)]
        if not wanted:
            return
        with session.no_autoflush:
            custom = custom_categories(session)
            # the "set by a person" mark (a deferred column: read now for a stored candidate that has not loaded it)
            wanted = [candidate for candidate in wanted if not _manual(candidate)]
        for candidate in wanted:
            state = sa_inspect(candidate).dict   # deferred columns that are not loaded are simply absent: the rest decides
            resume = _resume(state.get("ocr_data"))
            sector = classify(resume.get("industry"), state.get("job_title") or resume.get("designation"), state.get("designations") or [],
                              history=job_titles(state.get("work_history") or [], resume.get("experience") or []),
                              skills=[*_texts(state.get("skills")), *_texts(resume.get("skills"))], custom=custom,
                              text=state.get("resume_text"))
            if oil_gas_evidence(resume.get("industry"), [state.get("work_history"), resume.get("experience")], state.get("resume_text")):
                sector = "Oil & Gas"
            if sector and sector != state.get("industry_sector"):
                candidate.industry_sector = sector
    except Exception:  # never fail the save that carried the change
        log.warning("Industry / sector not worked out for this save", exc_info=True)


def install() -> None:
    global _installed
    if _installed:
        return
    _installed = True
    event.listen(Session, "before_flush", _before_flush)
