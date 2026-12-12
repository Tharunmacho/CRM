"""Industry / sector of a candidate, worked out from a resume when nobody chose one.

``classify`` (pure) maps the candidate's one job title, then their preferred titles, and only when those say nothing the resume's own
"industry" line, onto one value of the ``industry_sector`` option list (migration 0080). The title comes first because a resume's industry
line lists the industries of the employers (an electrician who worked at a refinery writes "Oil & Gas"), which filed far too many people
under Oil & Gas. ``install()`` registers a session ``before_flush`` hook, after job_title_sync's, that works the sector out again for a
candidate created in the flush or whose resume output (``ocr_data``), job title or preferred titles changed (the sector is always derived;
the screens offer no way to type one). When nothing names a sector the stored one is left as it is. Like the other flush hooks it never
fails a save.
"""
from __future__ import annotations

import logging
import re
from typing import Any, Iterable

from sqlalchemy import event
from sqlalchemy import inspect as sa_inspect
from sqlalchemy.orm import Session
from sqlalchemy.orm.attributes import PASSIVE_NO_INITIALIZE, get_history

log = logging.getLogger("industry_sector")
_installed = False

# The first rule whose word appears wins, so the specific sectors come before the broad ones (an "electrician helper" is MEP,
# a "civil engineer" is Construction, a plain "engineer" is Engineering).
RULES: list[tuple[str, tuple[str, ...]]] = [
    # Only words that mean the oil and gas business itself: not "gas" alone (a gas welder or gas cutter), not "pipeline" or "onshore".
    ("Oil & Gas", ("oil & gas", "oil and gas", "oil&gas", "oil field", "oilfield", "petroleum", "petrochemical", "refinery", "offshore", "drilling",
                   "rig", "derrick", "roustabout", "roughneck", "lng", "well testing", "wellhead")),
    ("Healthcare", ("hospital", "healthcare", "health care", "medical", "nurse", "nursing", "doctor", "physician", "pharmacist", "pharmacy", "clinic",
                    "caregiver", "lab technician", "laboratory", "radiographer", "dental", "paramedic", "physiotherapist")),
    ("Hospitality", ("hotel", "hospitality", "restaurant", "chef", "cook", "waiter", "waitress", "steward", "housekeeping", "housekeeper", "barista",
                     "catering", "bartender", "room attendant", "f&b", "commis", "kitchen", "bakery", "baker")),
    ("Finance & Accounts", ("accountant", "accounts", "accounting", "finance", "financial", "audit", "auditor", "banking", "cashier", "bookkeeper",
                            "bookkeeping", "payroll", "taxation")),
    ("Sales & Marketing", ("sales", "salesman", "marketing", "merchandiser", "business development", "retail", "promoter", "telecaller", "showroom")),
    ("Logistics & Warehouse", ("logistics", "warehouse", "storekeeper", "store keeper", "supply chain", "inventory", "shipping", "freight", "packer",
                               "picker", "courier", "dispatch")),
    ("Drivers & Operators", ("driver", "operator", "forklift", "crane", "excavator", "heavy equipment", "truck", "trailer", "jcb", "loader", "bus", "rigger")),
    ("MEP", ("mep", "hvac", "plumber", "plumbing", "electrician", "electrical", "ac technician", "air conditioning", "fire fighting", "firefighting",
             "fire alarm", "duct", "ductman", "chiller", "refrigeration")),
    ("Mechanical Helpers", ("helper", "labour", "labor", "labourer", "general worker", "cleaner")),
    ("Construction", ("construction", "mason", "carpenter", "steel fixer", "scaffolder", "scaffolding", "shuttering", "painter", "tile", "tiler",
                      "building", "foreman", "civil", "site supervisor", "plasterer", "surveyor")),
    ("Engineering", ("engineer", "engineering", "mechanical", "draughtsman", "draftsman", "autocad", "qa/qc", "qaqc", "quality control", "technician",
                     "fitter", "welder", "welding", "machinist", "fabricator", "millwright", "instrumentation", "maintenance")),
]
SECTORS = tuple(sector for sector, _ in RULES)
_PATTERNS = [(sector, re.compile(r"(?<![a-z])(?:" + "|".join(re.escape(word) for word in words) + r")(?![a-z])")) for sector, words in RULES]


def _sector_of(text: str) -> str | None:
    words = re.sub(r"\s+", " ", text.lower())
    for sector, pattern in _PATTERNS:
        if pattern.search(words):
            return sector
    return None


def classify(industry: Any = None, job_title: Any = None, designations: Iterable[Any] = ()) -> str | None:
    """The sector of a candidate: the job title and preferred titles. The resume's own industry line counts only for a candidate
    with no title at all: it lists the employers' industries, so a Safety Officer whose resume says "Oil & Gas, Construction" stays empty
    rather than being filed under Oil & Gas. None when nothing names a sector."""
    titles = [title for title in [job_title, *(designations or [])] if isinstance(title, str) and title.strip()]
    if titles:   # all titles together, by rule order: the catalogue title can be shorter ("Operator") than a preferred one ("Drilling Rig Operator")
        return _sector_of(" ; ".join(titles))
    stated = industry if isinstance(industry, str) else " ".join(str(item) for item in industry if isinstance(item, str)) if isinstance(industry, list) else ""
    return _sector_of(stated) if stated.strip() else None


def _resume(ocr_data: Any) -> dict:
    resume = ocr_data.get("resume") if isinstance(ocr_data, dict) else None
    return resume if isinstance(resume, dict) else {}


def _wanted(candidate) -> bool:
    state = sa_inspect(candidate)
    if state.key is None:
        return True
    if state.unloaded & {"job_title", "designations"}:   # the titles are not in memory: leave the stored sector
        return False
    return any(get_history(candidate, name, passive=PASSIVE_NO_INITIALIZE).has_changes() for name in ("ocr_data", "job_title", "designations"))


def _before_flush(session: Session, flush_context, instances) -> None:
    try:
        for candidate in (*session.new, *session.dirty):
            if getattr(candidate, "__tablename__", None) != "crm_candidates" or candidate in session.deleted or not _wanted(candidate):
                continue
            state = sa_inspect(candidate).dict
            resume = _resume(state.get("ocr_data"))   # not loaded (deferred): the titles alone decide; nothing found keeps the stored one
            sector = classify(resume.get("industry"), state.get("job_title") or resume.get("designation"), state.get("designations") or [])
            if sector:
                candidate.industry_sector = sector
    except Exception:  # never fail the save that carried the change
        log.warning("Industry / sector not worked out for this save", exc_info=True)


def install() -> None:
    global _installed
    if _installed:
        return
    _installed = True
    event.listen(Session, "before_flush", _before_flush)
