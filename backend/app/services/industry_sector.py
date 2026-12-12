"""Industry / sector of a candidate, worked out from a resume when nobody chose one.

``classify`` (pure) maps the words of a resume's own "industry" line, or failing that the candidate's job title and preferred titles,
onto one value of the ``industry_sector`` option list (migration 0080). ``install()`` registers a session ``before_flush`` hook, after
job_title_sync's, that fills ``crm_candidates.industry_sector`` for a candidate created in the flush or whose resume output
(``ocr_data``) or job title changed, but only while the sector is empty: a sector a person chose is never replaced. Like the other
flush hooks it never fails a save.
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
    ("Oil & Gas", ("oil", "gas", "petroleum", "petrochemical", "refinery", "offshore", "onshore", "drilling", "rig", "pipeline", "lng", "upstream", "downstream")),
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
    """The sector of a candidate: the resume's own industry line first, then the job title and preferred titles; None when none says."""
    stated = industry if isinstance(industry, str) else " ".join(str(item) for item in industry) if isinstance(industry, list) else ""
    if stated.strip() and (sector := _sector_of(stated)):
        return sector
    titles = " ; ".join(str(item) for item in [job_title, *(designations or [])] if isinstance(item, str) and item.strip())
    return _sector_of(titles) if titles else None


def _resume(ocr_data: Any) -> dict:
    resume = ocr_data.get("resume") if isinstance(ocr_data, dict) else None
    return resume if isinstance(resume, dict) else {}


def _wanted(candidate) -> bool:
    state = sa_inspect(candidate)
    if state.dict.get("industry_sector"):
        return False
    if state.key is None:   # new: an attribute never set is "unloaded" on a pending object, and empty
        return True
    if "industry_sector" in state.unloaded:   # not loaded: the stored sector is unknown, so it is left alone
        return False
    return any(get_history(candidate, name, passive=PASSIVE_NO_INITIALIZE).has_changes() for name in ("ocr_data", "job_title", "designations"))


def _before_flush(session: Session, flush_context, instances) -> None:
    try:
        for candidate in (*session.new, *session.dirty):
            if getattr(candidate, "__tablename__", None) != "crm_candidates" or candidate in session.deleted or not _wanted(candidate):
                continue
            state = sa_inspect(candidate).dict
            resume = _resume(state.get("ocr_data"))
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
