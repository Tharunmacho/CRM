"""Industry / sector worked out again for every candidate with the corrected rules (services/industry_sector.py).

0080 trusted a resume's industry line before the job title; that line lists the employers' industries, so 148 resumes were filed under
Oil & Gas. The rules now take the job title first and use only words that mean the oil and gas business. Every candidate's sector is
derived (the screens offer no way to type one), so all of them are worked out again; one that names no sector becomes empty. One read of
three small values per candidate and one UPDATE, so the step stays well inside the deploy health check."""

import json
import re
from typing import Any, Iterable

from alembic import op
import sqlalchemy as sa

revision = "0082_industry_sector_title_first"
down_revision = "0081_custom_report_entry_time"
branch_labels = None
depends_on = None

# A frozen copy of services/industry_sector (a migration never imports application code); a test keeps them equal.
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
_PATTERNS = [(sector, re.compile(r"(?<![a-z])(?:" + "|".join(re.escape(word) for word in words) + r")(?![a-z])")) for sector, words in RULES]


def _sector_of(text: str) -> str | None:
    words = re.sub(r"\s+", " ", text.lower())
    return next((sector for sector, pattern in _PATTERNS if pattern.search(words)), None)


def classify(industry: Any = None, job_title: Any = None, designations: Iterable[Any] = ()) -> str | None:
    """The sector of a candidate: the job title and preferred titles. The resume's own industry line counts only for a candidate
    with no title at all: it lists the employers' industries, so a Safety Officer whose resume says "Oil & Gas, Construction" stays empty
    rather than being filed under Oil & Gas. None when nothing names a sector."""
    titles = [title for title in [job_title, *(designations or [])] if isinstance(title, str) and title.strip()]
    if titles:   # all titles together, by rule order: the catalogue title can be shorter ("Operator") than a preferred one ("Drilling Rig Operator")
        return _sector_of(" ; ".join(titles))
    stated = industry if isinstance(industry, str) else " ".join(str(item) for item in industry if isinstance(item, str)) if isinstance(industry, list) else ""
    return _sector_of(stated) if stated.strip() else None



def upgrade():
    bind = op.get_bind()
    rows = bind.execute(sa.text(
        "SELECT id, industry_sector, ocr_data #> '{resume,industry}' AS industry, COALESCE(job_title, ocr_data #>> '{resume,designation}') AS title, "
        "designations FROM crm_candidates")).all()
    changed = [{"id": row.id, "sector": sector} for row in rows
               for sector in (classify(row.industry, row.title, row.designations if isinstance(row.designations, list) else []),)
               if sector != row.industry_sector]
    if changed:
        bind.execute(sa.text(
            "UPDATE crm_candidates AS c SET industry_sector = v.sector FROM jsonb_to_recordset(CAST(:rows AS jsonb)) AS v(id varchar, sector varchar) "
            "WHERE c.id = v.id"), {"rows": json.dumps(changed)})


def downgrade():
    pass  # the sectors 0080 worked out were the wrong ones; going back keeps the corrected values
