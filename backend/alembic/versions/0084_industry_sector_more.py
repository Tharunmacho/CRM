"""Industry / sector: the owner's further categories, and every candidate filed again so none is left without one.

Adds Admin & HR, Precision Industry, Power plant, IT & Software, Fabricator, Welders, Fitters, Spray painters and Sand blaster (the
owner's list), and Safety & Security, Chemical & Process and Management, which take the resumes no trade names (a safety officer, a DCS
operator, a shift incharge). Then every candidate's sector is worked out again with the rules of services/industry_sector: the job title,
the most recent job, every job, the resume's industry line (only without any title), the skills, and last the resume's own words. A
sector a person set (field_sources.industrySector = 'manual') is kept, and so is a stored one when nothing names a sector now. The
administrator's own categories (Users > Agency settings) are matched by their words first. One read of small values per candidate (the
resume text only for those still without a sector) and one UPDATE, inside the deploy health check."""

import json
import re
from typing import Any, Iterable

from alembic import op
import sqlalchemy as sa

revision = "0084_industry_sector_more"
down_revision = "0083_todo_passport_box"
branch_labels = None
depends_on = None

NEW_VALUES = ("Admin & HR", "Precision Industry", "Power plant", "IT & Software", "Fabricator", "Welders", "Fitters", "Spray painters",
              "Sand blaster", "Safety & Security", "Chemical & Process", "Management")
# Seeded after the eleven of 0080 (their sort orders 10..110), in this order.
SEEDS = [("industry_sector", [(value, value, None, None) for value in NEW_VALUES])]
FIRST_POSITION = 12

# A frozen copy of services/industry_sector (a migration never imports application code); a test keeps them equal.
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




def job_titles(*lists: Any) -> list[str]:
    """The titles of the jobs, as stored (the service orders them by date; a CV already lists the latest job first)."""
    titles = []
    for rows in lists:
        for row in rows if isinstance(rows, list) else []:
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




def upgrade():
    bind = op.get_bind()
    insert = sa.text(
        "INSERT INTO crm_form_options (id, category, value, label, hint, tone, sort_order, is_system) "
        "VALUES (gen_random_uuid()::text, :category, :value, :label, :hint, :tone, :sort_order, true) ON CONFLICT (category, value) DO NOTHING")
    for category, rows in SEEDS:
        for position, (value, label, hint, tone) in enumerate(rows, start=FIRST_POSITION):
            bind.execute(insert, {"category": category, "value": value, "label": label, "hint": hint, "tone": tone, "sort_order": position * 10})
    custom = [(row.value, row.label) for row in bind.execute(sa.text(
        "SELECT value, label FROM crm_form_options WHERE category = 'industry_sector' AND is_active ORDER BY sort_order")).all()
        if row.value not in SECTORS]

    rows = bind.execute(sa.text(
        "SELECT id, industry_sector, ocr_data #> '{resume,industry}' AS industry, COALESCE(job_title, ocr_data #>> '{resume,designation}') AS title, "
        "designations, work_history, ocr_data #> '{resume,experience}' AS experience, skills, ocr_data #> '{resume,skills}' AS resume_skills "
        "FROM crm_candidates WHERE COALESCE(field_sources ->> 'industrySector', '') <> 'manual'")).all()
    found, missing = {}, []
    for row in rows:
        sector = classify(row.industry, row.title, row.designations if isinstance(row.designations, list) else [],
                          history=job_titles(row.work_history, row.experience),
                          skills=[*_texts(row.skills), *_texts(row.resume_skills)], custom=custom)
        if sector:
            found[row.id] = sector
        else:
            missing.append(row.id)
    if missing:   # the resume's own words, read only for these
        for row in bind.execute(sa.text("SELECT id, left(resume_text, 20000) AS text FROM crm_candidates WHERE id = ANY(:ids)"),
                                {"ids": missing}).all():
            if row.text and (sector := _most_named(row.text, custom)):
                found[row.id] = sector
    stored = {row.id: row.industry_sector for row in rows}
    changed = [{"id": key, "sector": sector} for key, sector in found.items() if sector != stored.get(key)]
    if changed:
        bind.execute(sa.text(
            "UPDATE crm_candidates AS c SET industry_sector = v.sector FROM jsonb_to_recordset(CAST(:rows AS jsonb)) AS v(id varchar, sector varchar) "
            "WHERE c.id = v.id"), {"rows": json.dumps(changed)})


def downgrade():
    # Sectors filed under the new categories go back to empty; the categories themselves are removed.
    bind = op.get_bind()
    bind.execute(sa.text("UPDATE crm_candidates SET industry_sector = NULL WHERE industry_sector = ANY(:values)"), {"values": list(NEW_VALUES)})
    bind.execute(sa.text("DELETE FROM crm_form_options WHERE category = 'industry_sector' AND value = ANY(:values)"), {"values": list(NEW_VALUES)})
