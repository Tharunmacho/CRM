"""Industry / sector from a resume (services/industry_sector.py): the word rules and the save hook that fills an empty sector."""
from app.db import models as m
from app.services import form_options
from app.services.industry_sector import SECTORS, classify
from test_data_bank_search import add, bank  # noqa: F401  (bank is a fixture)
from test_database_naming import schema_database  # noqa: F401  (fixture)


def test_every_sector_is_a_seeded_option():
    seeded = {row["value"] for row in form_options.DEFAULT_OPTIONS if row["category"] == "industry_sector"}
    assert set(SECTORS) == seeded


def test_the_titles_come_first_then_the_jobs_the_industry_line_skills_and_resume_words():
    assert classify("Oil and Gas / Petrochemical", "Electrician") == "MEP"         # the title wins over the employers' industry line
    assert classify("Oil and Gas / Petrochemical", None) == "Oil & Gas"
    assert classify("Oil & Gas, Construction", None, []) == "Oil & Gas"            # no title at all: the industry line
    assert classify(None, "Gas Welder") == "Welders"                              # "gas" alone is not the oil and gas business
    assert classify(None, "Pipeline Fitter") == "Fitters"
    assert classify(None, "Drilling Rig Operator") == "Oil & Gas"
    assert classify(None, "Offshore Rigger") == "Oil & Gas"
    assert classify("", "Electrician Helper") == "MEP"
    assert classify(None, "Civil Engineer") == "Construction"
    assert classify(None, "Mechanical Engineer") == "Engineering"
    assert classify(None, "Staff Nurse") == "Healthcare"
    assert classify(None, "Commis Chef") == "Hospitality"
    assert classify(None, "Bar Captain - bar exp") == "Hospitality"
    assert classify(None, "Heavy Truck Driver") == "Drivers & Operators"
    assert classify(None, "Accountant") == "Finance & Accounts"
    assert classify(None, "Salesman") == "Sales & Marketing"
    assert classify(None, "Storekeeper") == "Logistics & Warehouse"
    assert classify(None, "General Helper") == "Mechanical Helpers"
    # the owner's further categories
    assert classify(None, "HR Executive") == "Admin & HR"
    assert classify(None, "CNC Operator") == "Precision Industry"
    assert classify(None, "Boiler Operator") == "Power plant"
    assert classify(None, "Wtp Incharge") == "Power plant"
    assert classify("Information Technology", "Software Developer") == "IT & Software"
    assert classify(None, "Structural Fabricator") == "Fabricator"
    assert classify(None, None, ["Welder"]) == "Welders"
    assert classify(None, "Welding Supervisor") == "Welders"
    assert classify(None, "Pipe Fitter") == "Fitters"
    assert classify(None, "Spray Painter") == "Spray painters"
    assert classify(None, "Sand Blaster") == "Sand blaster"
    # titles that name no trade still land somewhere
    assert classify("Oil & Gas, Construction", "Safety Officer") == "Safety & Security"
    assert classify(None, "DCS Operator") == "Chemical & Process"
    assert classify(None, "Shift Incharge") == "Management"
    # no title: the most recent job, then every job, then skills, then the resume's words
    assert classify(None, None, [], history=["CNC Operator", "Helper"]) == "Precision Industry"
    assert classify(None, None, [], history=["Data", "Helper"]) == "Mechanical Helpers"
    assert classify(None, None, [], skills=["MIG welding"]) == "Welders"
    assert classify(None, None, [], text="Worked at a hotel kitchen. Hotel experience, cooking.") == "Hospitality"
    assert classify(None, "Gasket maker") is None                                 # a word inside another word is not that word
    # an administrator's own category collects resumes by its words, before the built-in rules
    assert classify(None, "Marine Engineer", custom=[("Marine", "Marine")]) == "Marine"
    assert classify(None, "Electricians lead", custom=[("Electricians", "Electricians")]) == "Electricians"


def test_the_most_recent_job_comes_first():
    from app.services.industry_sector import job_titles
    rows = [{"designation": "Helper", "period": "2015 - 2017"}, {"designation": "CNC Operator", "period": "2019 - Present"}]
    assert job_titles(rows)[0] == "CNC Operator"


def test_a_resume_sets_the_sector_and_a_title_change_works_it_out_again(bank):
    from app.services import industry_sector
    industry_sector.install()   # app.db.session installs it in the app; this test builds its own session
    add(bank, 'read', ocr_data={"resume": {"industry": "Hotel & Restaurant"}})
    add(bank, 'titled', designations=['Electrician'], ocr_data={"resume": {"industry": "Oil & Gas"}})
    add(bank, 'plain')
    bank.commit()
    assert bank.get(m.Candidate, 'read').industry_sector == 'Hospitality'
    titled = bank.get(m.Candidate, 'titled')
    assert titled.industry_sector == 'Oil & Gas'              # industry is independent of the electrician's job title
    titled.designations = ['Rig Operator']   # (the job title itself follows the profile: job_title_sync)
    bank.commit()
    assert bank.get(m.Candidate, 'titled').industry_sector == 'Oil & Gas'
    plain = bank.get(m.Candidate, 'plain')
    assert plain.industry_sector is None
    plain.ocr_data = {"resume": {"industry": "Logistics"}}     # a resume read later
    bank.commit()
    assert bank.get(m.Candidate, 'plain').industry_sector == 'Logistics & Warehouse'
    plain.field_sources = {**(plain.field_sources or {}), "industrySector": "manual"}   # a person set it: never replaced
    plain.industry_sector = 'Hospitality'
    bank.commit()
    plain.designations = ['Electrician']
    bank.commit()
    assert bank.get(m.Candidate, 'plain').industry_sector == 'Hospitality'


def test_the_migration_backfill_uses_the_same_rules_as_the_service():
    import importlib.util
    from pathlib import Path
    from app.services import industry_sector
    path = Path(__file__).resolve().parents[1] / "alembic" / "versions" / "0084_industry_sector_more.py"
    spec = importlib.util.spec_from_file_location("industry_migration", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    assert module.RULES == industry_sector.RULES
    for industry, title in ((None, "Oil and Gas"), (None, "Electrician Helper"), ("Oil & Gas", "Electrician"), ("Oil & Gas", None), (None, "Software Developer")):
        assert module.classify(industry, title, []) == industry_sector.classify(industry, title)
    assert module.classify(None, None, [], history=["Welder"], custom=[("Marine", "Marine")]) == "Welders"
    assert module._most_named("hotel hotel cook", []) == industry_sector._most_named("hotel hotel cook", [])
    assert set(module.NEW_VALUES) | {"Oil & Gas", "Construction", "MEP", "Engineering", "Hospitality", "Healthcare", "Drivers & Operators",
                                     "Sales & Marketing", "Finance & Accounts", "Logistics & Warehouse", "Mechanical Helpers"} == set(industry_sector.SECTORS)


def test_oil_gas_needs_industry_evidence_not_a_trade_word():
    from app.services.industry_sector import oil_gas_evidence
    assert oil_gas_evidence(None, [{"company": "Saudi Aramco"}], None)
    assert oil_gas_evidence(None, [], "Operations at a petroleum refinery")
    assert not oil_gas_evidence(None, [{"designation": "Gas Welder"}], "Pipeline fitter and gas cutter")
