"""Industry / sector from a resume (services/industry_sector.py): the word rules and the save hook that fills an empty sector."""
from app.db import models as m
from app.services import form_options
from app.services.industry_sector import SECTORS, classify
from test_data_bank_search import add, bank  # noqa: F401  (bank is a fixture)
from test_database_naming import schema_database  # noqa: F401  (fixture)


def test_every_sector_is_a_seeded_option():
    seeded = {row["value"] for row in form_options.DEFAULT_OPTIONS if row["category"] == "industry_sector"}
    assert set(SECTORS) == seeded


def test_the_resume_industry_line_comes_first_then_the_titles():
    assert classify("Oil and Gas / Petrochemical", "Electrician") == "Oil & Gas"
    assert classify(None, "Electrician") == "MEP"
    assert classify("", "Electrician Helper") == "MEP"
    assert classify(None, "Civil Engineer") == "Construction"
    assert classify(None, "Mechanical Engineer") == "Engineering"
    assert classify(None, "Staff Nurse") == "Healthcare"
    assert classify(None, "Commis Chef") == "Hospitality"
    assert classify(None, "Heavy Truck Driver") == "Drivers & Operators"
    assert classify(None, "Accountant") == "Finance & Accounts"
    assert classify(None, "Salesman") == "Sales & Marketing"
    assert classify(None, "Storekeeper") == "Logistics & Warehouse"
    assert classify(None, "General Helper") == "Mechanical Helpers"
    assert classify(None, None, ["Welder"]) == "Engineering"
    assert classify("Information Technology", "Software Developer") is None      # nothing to say: left empty
    assert classify(None, "Gasket maker") is None                                 # a word inside another word is not that word


def test_a_new_resume_fills_an_empty_sector_but_never_replaces_a_chosen_one(bank):
    from app.services import industry_sector
    industry_sector.install()   # app.db.session installs it in the app; this test builds its own session
    add(bank, 'read', ocr_data={"resume": {"industry": "Hotel & Restaurant"}})
    add(bank, 'chosen', industry_sector='Construction', ocr_data={"resume": {"industry": "Oil & Gas"}})
    add(bank, 'plain')
    bank.commit()
    assert bank.get(m.Candidate, 'read').industry_sector == 'Hospitality'
    assert bank.get(m.Candidate, 'chosen').industry_sector == 'Construction'
    plain = bank.get(m.Candidate, 'plain')
    assert plain.industry_sector is None
    plain.ocr_data = {"resume": {"industry": "Logistics"}}     # a resume read later
    bank.commit()
    assert bank.get(m.Candidate, 'plain').industry_sector == 'Logistics & Warehouse'


def test_the_migration_backfill_uses_the_same_rules_as_the_service():
    import importlib.util
    from pathlib import Path
    from app.services import industry_sector
    path = Path(__file__).resolve().parents[1] / "alembic" / "versions" / "0080_candidate_industry_sector.py"
    spec = importlib.util.spec_from_file_location("industry_migration", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    assert module.RULES == industry_sector.RULES
    for text in ("Oil and Gas", "Electrician Helper", "Civil Engineer", "Software Developer"):
        assert module.classify(None, text, []) == industry_sector.classify(None, text)
