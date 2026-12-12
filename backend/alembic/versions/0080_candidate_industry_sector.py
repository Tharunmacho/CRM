"""Industry / sector of a candidate: `crm_candidates.industry_sector` and its admin-managed option list (`industry_sector`).

A nullable VARCHAR column is metadata-only and the seed is eleven rows into a small table, so the step stays well inside the deploy
health check although every pending migration shares one transaction. Re-running is harmless (IF NOT EXISTS, ON CONFLICT DO NOTHING):
an administrator's later edits to the list are kept."""

import json
import re
import uuid

from alembic import op
import sqlalchemy as sa

revision = "0080_candidate_industry_sector"
down_revision = "0079_custom_report_primary_sheet"
branch_labels = None
depends_on = None

# A copy of the service seed (a migration never imports application code); a test keeps them equal.
SEEDS = [
    ("industry_sector", [(v, v, None, None) for v in (
        "Oil & Gas", "Construction", "MEP", "Engineering", "Hospitality", "Healthcare", "Drivers & Operators",
        "Sales & Marketing", "Finance & Accounts", "Logistics & Warehouse", "Mechanical Helpers")]),
]


# A frozen copy of services/industry_sector.RULES (a migration never imports application code); a test keeps them equal.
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
_PATTERNS = [(sector, re.compile(r"(?<![a-z])(?:" + "|".join(re.escape(word) for word in words) + r")(?![a-z])")) for sector, words in RULES]


def _sector_of(text):
    words = re.sub(r"\s+", " ", text.lower())
    return next((sector for sector, pattern in _PATTERNS if pattern.search(words)), None)


def classify(industry, job_title, designations):
    stated = industry if isinstance(industry, str) else " ".join(str(item) for item in industry) if isinstance(industry, list) else ""
    if stated.strip() and (sector := _sector_of(stated)):
        return sector
    titles = " ; ".join(str(item) for item in [job_title, *(designations or [])] if isinstance(item, str) and item.strip())
    return _sector_of(titles) if titles else None


def upgrade():
    op.execute("ALTER TABLE crm_candidates ADD COLUMN IF NOT EXISTS industry_sector VARCHAR(60)")
    op.execute("COMMENT ON COLUMN crm_candidates.industry_sector IS 'Industry / sector the candidate works in; a value of the industry_sector form option list (admins add more).'")
    bind = op.get_bind()
    insert = sa.text(
        "INSERT INTO crm_form_options (id, category, value, label, hint, tone, sort_order, is_system) "
        "VALUES (:id, :category, :value, :label, :hint, :tone, :sort_order, true) ON CONFLICT (category, value) DO NOTHING")
    for category, rows in SEEDS:
        for position, (value, label, hint, tone) in enumerate(rows, start=1):
            bind.execute(insert, {"id": str(uuid.uuid4()), "category": category, "value": value, "label": label,
                                  "hint": hint, "tone": tone, "sort_order": position * 10})

    # Backfill: every candidate already in the CRM gets the sector their stored resume or job titles name (one read of three small
    # values per candidate, one UPDATE), so the Data Bank's Industry filter lists the resumes that are there today.
    rows = bind.execute(sa.text(
        "SELECT id, ocr_data #> '{resume,industry}' AS industry, COALESCE(job_title, ocr_data #>> '{resume,designation}') AS title, designations "
        "FROM crm_candidates WHERE industry_sector IS NULL")).all()
    found = [(row.id, sector) for row in rows
             for sector in (classify(row.industry, row.title, row.designations if isinstance(row.designations, list) else []),) if sector]
    if found:
        bind.execute(sa.text(
            "UPDATE crm_candidates AS c SET industry_sector = v.sector FROM jsonb_to_recordset(CAST(:rows AS jsonb)) AS v(id varchar, sector varchar) "
            "WHERE c.id = v.id AND c.industry_sector IS NULL"), {"rows": json.dumps([{"id": i, "sector": s} for i, s in found])})


def downgrade():
    op.execute("DELETE FROM crm_form_options WHERE category = 'industry_sector'")
    op.execute("ALTER TABLE crm_candidates DROP COLUMN IF EXISTS industry_sector")
