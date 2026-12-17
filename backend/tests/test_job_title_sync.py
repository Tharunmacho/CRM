"""The one job title per candidate, end to end on PostgreSQL: worked out on every save, shown on every candidate payload,
typed by staff (and then never replaced automatically) or cleared back to automatic, listed, filtered, sorted and exported."""
from datetime import timedelta
import importlib.util
import json
from pathlib import Path
from threading import Event

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from sqlalchemy import event, select, text
from sqlalchemy.orm import Session, sessionmaker

from app import cli
from app.api.routers import candidates as route, data
from app.core.deps import current_user
from app.db import models as m
from app.db.session import get_db
from app.services import job_title_sync
from app.services.candidate_search import Search, export_candidates, search_candidates
from app.services.job_titles import TITLES
from test_application_form import desk, url  # noqa: F401  (fixture)
from test_candidate_exports import bank_records
from test_candidate_workflows import db  # noqa: F401  (fixture)
from test_database_naming import schema_database  # noqa: F401  (fixture)

MIGRATION = Path(__file__).resolve().parents[1] / "alembic" / "versions" / "0072_candidate_job_title.py"
SOFTWARE_THEN_WELDER = [{"company": "Infotech", "designation": "Software Developer", "country": "India", "period": "2008 - 2018"},
                        {"company": "Gulf Steel", "designation": "Welder", "country": "UAE", "period": "2022 - Present"}]


def client(db, who="admin"):
    app = FastAPI()
    app.include_router(route.router)
    app.include_router(data.router)
    app.dependency_overrides[get_db] = lambda: db
    app.dependency_overrides[current_user] = lambda: db.get(m.User, who)
    return TestClient(app)


def migration():
    spec = importlib.util.spec_from_file_location("migration_0072_for_tests", MIGRATION)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def stored(db, candidate_id):
    db.expire_all()
    candidate = db.get(m.Candidate, candidate_id)
    return candidate.job_title, candidate.job_title_source


def shown(api, candidate_id):
    """The title on the profile, on the desk/bootstrap row and on the Data Bank row: always the same."""
    detail = api.get(f"/api/candidates/{candidate_id}").json()
    row = next(item for item in api.get("/api/bootstrap").json()["candidates"] if item["id"] == candidate_id)
    assert (row["jobTitle"], row["jobTitleSource"]) == (detail["jobTitle"], detail["jobTitleSource"])
    return detail["jobTitle"], detail["jobTitleSource"]


def create(api, phone, **body):
    response = api.post("/api/candidates", json={"name": f"Candidate {phone}", "phone": phone, **body})
    assert response.status_code == 201, response.text
    return response.json()


def patch(api, candidate_id, **body):
    response = api.patch(f"/api/candidates/{candidate_id}", json=body)
    assert response.status_code == 200, response.text
    return response.json()


def test_software_developer_then_welder_is_a_welder_through_the_api(db):
    api = client(db)
    created = create(api, "9000000101", workHistory=SOFTWARE_THEN_WELDER)
    assert (created["jobTitle"], created["jobTitleSource"]) == ("Welder", "experience")
    assert shown(api, created["id"]) == ("Welder", "experience")
    row = next(item for item in search_candidates(db, Search(), 0, 50)["items"] if item["id"] == created["id"])
    assert (row["jobTitle"], row["jobTitleSource"]) == ("Welder", "experience")


def test_a_staff_title_survives_every_later_change_until_it_is_cleared(db, monkeypatch, capsys):
    api = client(db)
    candidate_id = create(api, "9000000102", workHistory=SOFTWARE_THEN_WELDER)["id"]
    typed = patch(api, candidate_id, jobTitle="  pipe   fitter ")
    assert (typed["jobTitle"], typed["jobTitleSource"]) == ("Pipe Fitter", "manual")
    assert shown(api, candidate_id) == ("Pipe Fitter", "manual")
    audit = db.scalars(select(m.AuditEntry).where(m.AuditEntry.entity_id == candidate_id, m.AuditEntry.action == "Corrected candidate")).all()[-1]
    assert audit.meta["changed_fields"] == ["job_title"] and audit.meta["job_title"] == {"from": "Welder", "to": "Pipe Fitter", "typed": True}

    # Later edits of job preferred and work history...
    edited = patch(api, candidate_id, designations=["Electrician"], workHistory=[{"designation": "Mason", "period": "2024 - Present"}])
    assert (edited["jobTitle"], edited["jobTitleSource"]) == ("Pipe Fitter", "manual")
    # ...a later document read and every other input the hook watches...
    candidate = db.get(m.Candidate, candidate_id)
    candidate.ocr_data = {"resume": {"designation": "Plumber", "experience": [{"title": "Plumber", "start": "2025", "end": "present"}]}}
    candidate.resume_text, candidate.skills, candidate.source_claims = "PLUMBER\nPlumber at villas. Plumber.", ["Plumbing"], {"jobApplied": "Driver"}
    db.commit()
    assert stored(db, candidate_id) == ("Pipe Fitter", "manual")
    # ...the batch refresh, the CLI and the migration's backfill run again: all leave it.
    counts = job_title_sync.refresh_all(db, batch_size=1)
    assert counts["manual"] == 1 and counts["skipped"] == 0
    monkeypatch.setattr(cli, "SessionLocal", sessionmaker(bind=db.get_bind()))
    monkeypatch.setattr("sys.argv", ["app.cli", "refresh-job-titles", "--batch-size", "2"])
    assert cli.main() == 0
    assert "1 typed by staff (kept)" in capsys.readouterr().out
    with db.get_bind().begin() as connection:
        again = migration().backfill(connection, batch_size=1)
    assert again["manual"] == 1 and again["updated"] == 0 and "stopped" not in again
    assert stored(db, candidate_id) == ("Pipe Fitter", "manual")
    assert shown(api, candidate_id) == ("Pipe Fitter", "manual")

    # Clearing it ("" or null) returns the candidate to the automatic title at once: here the job preferred staff typed.
    cleared = patch(api, candidate_id, jobTitle="")
    assert (cleared["jobTitle"], cleared["jobTitleSource"]) == ("Electrician", "preferred")
    assert shown(api, candidate_id) == ("Electrician", "preferred")
    patch(api, candidate_id, jobTitle="WELDER")
    assert stored(db, candidate_id) == ("Welder", "manual")
    cleared = patch(api, candidate_id, jobTitle=None)
    assert (cleared["jobTitle"], cleared["jobTitleSource"]) == ("Electrician", "preferred")
    # Leaving jobTitle out changes nothing; clearing an automatic title is a no-op.
    assert patch(api, candidate_id, name="Renamed")["jobTitle"] == "Electrician"
    assert patch(api, candidate_id, jobTitle="")["jobTitleSource"] == "preferred"


def test_a_title_can_be_typed_on_create_and_takes_the_known_spelling(db):
    api = client(db)
    first = create(api, "9000000103", jobTitle="MEP Supervisor", workHistory=SOFTWARE_THEN_WELDER)
    assert (first["jobTitle"], first["jobTitleSource"]) == ("MEP Supervisor", "manual")
    second = create(api, "9000000104", jobTitle="mep supervisor")        # a title already in use: its spelling
    assert second["jobTitle"] == "MEP Supervisor"
    third = create(api, "9000000105", jobTitle="head chef")              # typed text is kept, only tidied
    assert (third["jobTitle"], third["jobTitleSource"]) == ("Head Chef", "manual")
    automatic = create(api, "9000000106", jobTitle="", workHistory=SOFTWARE_THEN_WELDER)
    assert (automatic["jobTitle"], automatic["jobTitleSource"]) == ("Welder", "experience")
    too_long = api.patch(f"/api/candidates/{first['id']}", json={"jobTitle": "x" * 121})
    assert too_long.status_code == 422
    assert stored(db, first["id"]) == ("MEP Supervisor", "manual")


def test_the_title_follows_the_profile_on_every_save_and_unrelated_saves_read_nothing(db):
    engine = db.get_bind()
    reads = []
    listener = lambda conn, cursor, statement, *args: reads.append(statement) if "FOR UPDATE OF c" in statement else None  # noqa: E731
    event.listen(engine, "before_cursor_execute", listener)
    try:
        candidate = m.Candidate(id="profile", ref="PROFILE", name="Profile", phone="9000000107", source=m.Source.walk_in, skills=["MIG welding"])
        db.add(candidate)
        db.commit()
        assert stored(db, "profile") == ("Welder", "skills")
        steps = [("resume_text", "Position applied for: Mason", ("Mason", "resume")),
                 ("ocr_data", {"resume": {"designation": "Electrician"}}, ("Electrician", "resume")),
                 ("source_claims", {"jobApplied": "Driver", "age": "31"}, ("Driver", "resume")),
                 ("work_history", [{"designation": "Plumber", "period": "2019 - Present"}], ("Plumber", "experience")),
                 ("designations", ["Head Chef"], ("Plumber", "experience")),
                 ("work_history", [{"designation": "Senior Plumbing Supervisor", "period": "2024 - Present"}],
                  ("Senior Plumbing Supervisor", "experience"))]
        for column, value, expected in steps:
            setattr(db.get(m.Candidate, "profile"), column, value)
            db.commit()
            assert stored(db, "profile") == expected, column
        before = len(reads)
        candidate = db.get(m.Candidate, "profile")
        candidate.name, candidate.current_city = "Profile Renamed", "Kochi"
        candidate.source_claims = {**candidate.source_claims, "age": "32"}    # another key of the same JSON: not an input
        db.commit()
        assert len(reads) == before
        assert stored(db, "profile") == ("Senior Plumbing Supervisor", "experience")
    finally:
        event.remove(engine, "before_cursor_execute", listener)


@pytest.mark.parametrize("source", [m.Source.email, m.Source.whatsapp])
def test_intake_source_change_and_late_cv_without_a_receipt_recompute_the_title(db, source):
    candidate = m.Candidate(id="email-review", ref="EMAIL-REVIEW", name="Review", phone="9000000127",
                            source=m.Source.walk_in, source_detail="Gulf Agency", designations=["Mason"],
                            ocr_data={"additional_documents": [{"resume": {"experience": [{"title": "Rigger", "end": "2024"}]}}]})
    db.add(candidate)
    db.commit()
    assert stored(db, candidate.id) == ("Rigger", "experience")
    candidate.source = source
    db.commit()
    assert stored(db, candidate.id) == ("Rigger", "experience")
    candidate.resume_text = "Work experience\nMason at Gulf Steel | 2025 - Present"
    db.commit()
    assert stored(db, candidate.id) == ("Mason", "experience")
    assert job_title_sync.set_title(db, candidate, "Pipe Fitter")
    candidate.resume_text = "Driver | 2025 - Present"
    db.commit()
    assert stored(db, candidate.id) == ("Pipe Fitter", "manual")


def test_a_title_typed_after_another_save_loaded_the_candidate_is_kept(db):
    api = client(db)
    candidate_id = create(api, "9000000108", workHistory=SOFTWARE_THEN_WELDER)["id"]
    engine = db.get_bind()
    db.commit()
    with Session(engine, expire_on_commit=False) as reader:
        stale = reader.get(m.Candidate, candidate_id)
        assert stale.job_title_source == "experience"
        with Session(engine) as person:          # meanwhile staff type a title and save it
            assert job_title_sync.set_title(person, person.get(m.Candidate, candidate_id), "Rigger")
            person.commit()
        stale.work_history = [{"designation": "Mason", "period": "2025 - Present"}]   # e.g. a late document read
        reader.commit()
        assert (stale.job_title, stale.job_title_source) == ("Rigger", "manual")     # its copy was brought up to date
    assert stored(db, candidate_id) == ("Rigger", "manual")


def test_the_cli_refresh_leaves_a_row_saved_after_it_read_it(db):
    # The refresh runs while people work: its UPDATE only writes a row whose updated_at is still the one it read.
    api = client(db)
    candidate_id = create(api, "9000000118", workHistory=SOFTWARE_THEN_WELDER)["id"]
    seen = db.scalar(text("SELECT updated_at FROM crm_candidates WHERE id = :id"), {"id": candidate_id})
    change = {"ids": [candidate_id], "titles": ["Cook"], "sources": ["skills"]}
    assert db.execute(text(job_title_sync.REFRESH_SQL), {**change, "seen": [seen - timedelta(seconds=1)]}).rowcount == 0
    assert db.execute(text(job_title_sync.REFRESH_SQL), {**change, "seen": [seen]}).rowcount == 1
    db.rollback()
    assert stored(db, candidate_id) == ("Welder", "experience")


def test_job_title_options_list_catalogue_and_titles_in_use_once_a_to_z(db):
    api = client(db)
    for phone, typed in (("9000000109", "Pipe Fitter"), ("9000000110", "Crane Signalman")):
        patch(api, create(api, phone)["id"], jobTitle=typed)
    assert create(api, "9000000111", jobTitle="pipe fitter")["jobTitle"] == "Pipe Fitter"
    create(api, "9000000116")
    create(api, "9000000117")
    # Spellings written without the typed-title rules (e.g. by hand in SQL): still listed once, in the spelling most use.
    db.execute(text("UPDATE crm_candidates SET job_title = 'PIPE FITTER', job_title_source = 'manual' WHERE phone LIKE '%9000000116'"))
    db.execute(text("UPDATE crm_candidates SET job_title = 'welder', job_title_source = 'manual' WHERE phone LIKE '%9000000117'"))
    db.commit()
    response = api.get("/api/candidates/job-title-options")
    assert response.status_code == 200
    titles = response.json()["titles"]
    assert set(TITLES) <= set(titles)
    assert len({title.casefold() for title in titles}) == len(titles)
    assert titles == sorted(titles, key=lambda title: (title.casefold(), title))
    assert "Pipe Fitter" in titles and "PIPE FITTER" not in titles and "welder" not in titles and "Crane Signalman" in titles


def test_data_bank_filters_sorts_searches_and_exports_the_job_title(db):
    api = client(db)
    welder = create(api, "9000000112", workHistory=SOFTWARE_THEN_WELDER)["id"]
    fitter = create(api, "9000000113", jobTitle="Pipe Fitter")["id"]
    chef = create(api, "9000000114", designations=["Head Chef"])["id"]
    none = create(api, "9000000115")["id"]

    def ids(**search):
        return [row["id"] for row in search_candidates(db, Search(bank=True, bank_context=True, **search), 0, 50)["items"]]

    assert ids(column_filters=json.dumps({"job_title": "WELD"})) == [welder]
    assert ids(column_filters=json.dumps({"job_title": "fit"})) == [fitter]
    assert ids(sort="job_title", direction="asc") == [chef, fitter, welder, none]
    assert ids(sort="job_title", direction="desc") == [welder, fitter, chef, none]
    assert ids(q="pipe fitter") == [fitter]
    rows = bank_records(export_candidates(db, Search(bank=True, sort="job_title", direction="asc")))
    assert [row["Job Title"] for row in rows] == ["Chef", "Pipe Fitter", "Welder", ""]
    assert rows[0]["Designation"] == "Head Chef"


def test_the_application_form_saves_and_clears_the_title(desk):
    saved = desk.client.put(url(), json={"screening": {"jobTitle": "steel fixer"}})
    assert saved.status_code == 200, saved.text
    screening = saved.json()["screening"]
    assert (screening["jobTitle"], screening["jobTitleSource"]) == ("Steel Fixer", "manual")
    with desk.sessions() as db:
        entry = db.scalars(select(m.AuditEntry).where(m.AuditEntry.action == "Updated application form")).all()[-1]
        assert "screening.jobTitle" in entry.meta["changed_fields"]
    kept = desk.client.put(url(), json={"screening": {"jobPreference": ["Mason"]}}).json()["screening"]
    assert (kept["jobTitle"], kept["jobTitleSource"]) == ("Steel Fixer", "manual")
    cleared = desk.client.put(url(), json={"screening": {"jobTitle": None}}).json()["screening"]
    assert (cleared["jobTitle"], cleared["jobTitleSource"]) == ("Mason", "preferred")
    read = desk.client.get(url()).json()["screening"]
    assert (read["jobTitle"], read["jobTitleSource"]) == ("Mason", "preferred")
    assert desk.client.put(url(), json={"screening": {"jobTitle": "x" * 121}}).status_code == 422


def test_the_background_fill_gives_missing_titles_only_and_keeps_staff_titles(db):
    # What the migration leaves behind when its 20-second fill runs out: candidates with no title and no source at all.
    api = client(db)
    missing = create(api, "9000000131", workHistory=SOFTWARE_THEN_WELDER)["id"]
    typed = create(api, "9000000132", workHistory=SOFTWARE_THEN_WELDER)["id"]
    patch(api, typed, jobTitle="Rigger")
    settled = create(api, "9000000133", workHistory=SOFTWARE_THEN_WELDER)["id"]
    db.execute(text("UPDATE crm_candidates SET job_title = NULL, job_title_source = NULL WHERE id = :id"), {"id": missing})
    # The missing-only pass leaves previously derived titles alone.
    db.execute(text("UPDATE crm_candidates SET job_title = 'Cook', job_title_source = 'skills' WHERE id = :id"), {"id": settled})
    db.commit()
    counts = job_title_sync.refresh_all(db, only_missing=True, batch_size=1)
    assert stored(db, missing) == ("Welder", "experience")
    assert stored(db, typed) == ("Rigger", "manual")
    assert stored(db, settled) == ("Cook", "skills")
    assert counts["manual"] == 0, "a staff title has a source, so the fill never even reads it"
    assert job_title_sync.refresh_all(db, only_missing=True)["updated"] == 0, "a second fill changes nothing"


def test_background_repairs_automatic_engineers_and_keeps_staff_api_edits(db):
    role = {"company": "Test employer", "title": "Eletrical Engineer", "start": "2025-05", "end": "Present"}
    history = [{"company": role["company"], "designation": role["title"], "period": "2025-05 - Present (1 year 2 months)"}]
    raw = {"resume": {"designation": "Driver", "experience": [role]}}
    candidates = [
        ("email", m.Source.email, "person_review:old", history, {}, "Engineer", "experience"),
        ("wa", m.Source.whatsapp, "Agency", [], raw, "Engineer", "resume"),
        ("receipt", m.Source.other, "whatsapp_message:old", [], {"additional_documents": [raw]}, "Engineer", "whatsapp"),
        ("headline", m.Source.email, None, [], {"resume": {"designation": role["title"]}}, "Engineer", "resume"),
        ("generic", m.Source.email, None, [], {"resume": {"designation": "Engineer"}}, "Engineer", "experience"),
        ("no-evidence", m.Source.email, None, [], {}, "Engineer", "experience"),
        ("typed", m.Source.whatsapp, None, [], raw, "Engineer", "manual"),
        ("walk-in", m.Source.walk_in, None, history, raw, "Engineer", "experience"),
        ("other-title", m.Source.email, None, history, raw, "Driver", "resume"),
        ("other-generic", m.Source.whatsapp, None, history, raw, "Supervisor", "experience"),
        ("no-specialty", m.Source.email, None, [], {"resume": {"designation": "Engineer"}}, "Civil Engineer", "experience"),
    ]
    # Reproduce stored rows directly so today's form and title save hooks cannot fill the OCR-only fixtures.
    db.execute(m.Candidate.__table__.insert(), [
        dict(id=candidate_id, ref=candidate_id, name="Synthetic candidate", phone="", owner_id="a",
             source=source, source_detail=detail, work_history=jobs, ocr_data=ocr, job_title=title, job_title_source=origin)
        for candidate_id, source, detail, jobs, ocr, title, origin in candidates
    ])
    db.commit()

    opts = dict(only_missing=True, repair_generic_intake=True, batch_size=2)
    counts = job_title_sync.refresh_all(db, **opts)
    assert (counts["read"], counts["updated"], counts["skipped"]) == (9, 6, 0)
    api = client(db, "a")
    for candidate_id in ("email", "wa", "receipt", "headline", "walk-in", "other-generic"):
        detail = api.get(f"/api/candidates/{candidate_id}").json()
        assert detail["jobTitle"] == "Electrical Engineer"
        assert detail["jobTitleSource"] == ("resume" if candidate_id == "headline" else "experience")
        if candidate_id == "wa":
            assert detail["workHistory"] == []
    for candidate_id, *_, title, origin in candidates[4:]:
        if candidate_id not in ("walk-in", "other-generic"):
            assert stored(db, candidate_id) == (title, origin)

    typed = patch(api, "wa", jobTitle="Engineer")
    assert (typed["jobTitle"], typed["jobTitleSource"]) == ("Engineer", "manual")
    patch(api, "wa", workHistory=history)
    again = job_title_sync.refresh_all(db, **opts)
    assert (again["read"], again["updated"]) == (8, 0)
    detail = api.get("/api/candidates/wa").json()
    assert (detail["jobTitle"], detail["jobTitleSource"]) == ("Engineer", "manual")


def test_startup_repairs_generic_manager_with_specific_or_verified_dated_work(db):
    candidates = [
        ("auto-manager", m.Source.walk_in, "preferred", [{"designation": "Operations Manager"}], {}),
        ("staff-manager", m.Source.walk_in, "manual", [{"designation": "Operations Manager"}], {}),
        ("unrelated-manager", m.Source.walk_in, "preferred", [{"designation": "Electrician", "period": "2024 - Present"}], {}),
        ("whatsapp-manager", m.Source.whatsapp, "experience", [],
         {"resume": {"pages": [{"text": "Work history\nPipe Fitter | 2024 - Present"}]}}),
        ("undated-manager", m.Source.whatsapp, "experience", [{"designation": "Electrician"}], {}),
        ("unknown-manager", m.Source.walk_in, "experience", [], {}),
    ]
    db.execute(m.Candidate.__table__.insert(), [
        dict(id=candidate_id, ref=candidate_id, name="Synthetic candidate", phone="", source=channel,
             job_title="Manager", job_title_source=origin, designations=["Manager"], work_history=history, ocr_data=ocr)
        for candidate_id, channel, origin, history, ocr in candidates
    ])
    db.commit()

    options = dict(only_missing=True, repair_generic_intake=True, batch_size=2)
    assert job_title_sync.refresh_all(db, **options)["updated"] == 3
    assert stored(db, "auto-manager") == ("Operations Manager", "experience")
    assert stored(db, "staff-manager") == ("Manager", "manual")
    assert stored(db, "unrelated-manager") == ("Electrician", "experience")
    assert stored(db, "whatsapp-manager") == ("Pipe Fitter", "experience")
    assert stored(db, "undated-manager") == ("Manager", "experience")
    assert stored(db, "unknown-manager") == ("Manager", "experience")
    assert job_title_sync.refresh_all(db, **options)["updated"] == 0


def test_startup_revisits_previously_scanned_intakes_and_repairs_named_specialties(db):
    # The saved form has the current role. The older primary CV and the same-period generic OCR copy also reach the parser.
    history = [{"designation": "Design Engineer", "period": "May 2024 - Present"}]
    ocr = {"resume": {"designation": "Engineer", "experience": [{"title": "Civil Engineer", "end": "2022"}]},
           "additional_documents": [{"resume": {"experience": [{"title": "Engineer", "start": "May 2024", "end": "Present"}]}}]}
    profiles = [
        ("design-email", m.Source.email, history, ocr, "Engineer", "Design Engineer"),
        ("design-wa", m.Source.whatsapp, history, ocr, "Engineer", "Design Engineer"),
    ]
    for old_title, specialty in [("Civil Engineer", "Civil Design Engineer"), ("Mechanical Engineer", "Mechanical Design Engineer"),
                                 ("Electrical Engineer", "Electrical Design Engineer"), ("Equipment Operator", "Forklift Operator"),
                                 ("Machinist", "CNC Operator"), ("Operator", "Control Room Operator")]:
        retained = {"additional_documents": [{"resume": {"experience": [{"title": specialty, "start": "2025", "end": "Present"}]}}]}
        profiles.append((old_title.replace(" ", "-"), m.Source.whatsapp, [{"designation": "Driver", "period": "2017 - 2020"}],
                         retained, old_title, specialty))
    db.execute(m.Candidate.__table__.insert(), [
        dict(id=identifier, ref=identifier, name=identifier, phone="", source=channel, work_history=jobs,
             ocr_data=documents, job_title=old_title, job_title_source="experience")
        for identifier, channel, jobs, documents, old_title, _ in profiles
    ])
    db.commit()
    opts = dict(only_missing=True, repair_generic_intake=True, batch_size=1)
    fixed = job_title_sync.refresh_all(db, **opts)
    assert (fixed["read"], fixed["updated"], fixed["skipped"]) == (len(profiles), len(profiles), 0)
    for identifier, *_, specialty in profiles:
        assert stored(db, identifier) == (specialty, "experience")
    assert job_title_sync.refresh_all(db, **opts)["updated"] == 0


def test_startup_compares_employers_on_same_date_before_refining_the_saved_role(db):
    profiles = []
    for key in ("company", "employer", "organization", "organisation", "company_name"):
        for same in (True, False):
            identifier = f"{key}-{'same' if same else 'different'}"
            # A matching employer can disambiguate a single start date. Different employers can share a whole period.
            period = "May 2024" if same else "May 2024 - Present"
            history = [{"company": "First employer", "designation": "Engineer", "period": period}]
            role = {key: "First employer" if same else "Other employer", "title": "Design Engineer", "period": period}
            document = {"resume": {"experience": [role]}}
            ocr = document if same else {"additional_documents": [document]}
            profiles.append(dict(id=identifier, ref=identifier, name=identifier, phone="", source=m.Source.email,
                                 work_history=history, ocr_data=ocr, job_title="Engineer", job_title_source="experience"))
    db.execute(m.Candidate.__table__.insert(), profiles)
    db.commit()

    counts = job_title_sync.refresh_all(db, only_missing=True, repair_generic_intake=True, batch_size=2)
    assert (counts["read"], counts["updated"], counts["unchanged"]) == (10, 5, 5)
    for profile in profiles:
        expected = "Design Engineer" if profile["id"].endswith("-same") else "Engineer"
        assert stored(db, profile["id"]) == (expected, "experience")


@pytest.mark.parametrize("fail_repair", [False, True], ids=["commit", "rollback"])
def test_one_background_worker_waits_for_old_fill_and_releases_both_locks(schema_database, monkeypatch, caplog, fail_repair):
    calls = []

    def refresh(session, **options):
        calls.append(options)
        if fail_repair:
            raise RuntimeError("synthetic repair failure")
        return {"updated": 0}

    monkeypatch.setattr(job_title_sync, "refresh_all", refresh)
    sessions = sessionmaker(bind=schema_database)
    waiting = Event()

    def observe_lock(_conn, _cursor, statement, *_args):
        if "SELECT pg_advisory_xact_lock(" in statement:
            waiting.set()

    event.listen(schema_database, "before_cursor_execute", observe_lock)
    try:
        with schema_database.connect() as previous:   # a rolling deploy overlaps the old Engineer-only pass
            assert previous.scalar(text("SELECT pg_try_advisory_lock(:key)"), {"key": job_title_sync.FILL_LOCK_KEY})
            try:
                elected = job_title_sync.fill_missing_in_background(schema_database, sessions)
                assert waiting.wait(10), "the elected new worker must wait for the previous version"
                peer = job_title_sync.fill_missing_in_background(schema_database, sessions)
                peer.join(10)
                assert not peer.is_alive(), "a second new worker must leave while the elected worker waits"
                assert elected.is_alive() and calls == []
            finally:
                assert previous.scalar(text("SELECT pg_advisory_unlock(:key)"), {"key": job_title_sync.FILL_LOCK_KEY})
            elected.join(10)
            assert not elected.is_alive()
            assert calls == [{"only_missing": True, "repair_generic_intake": True, "pause": 0.05}]
            if fail_repair:
                assert any(record.exc_info and str(record.exc_info[1]) == "synthetic repair failure" for record in caplog.records)
            # Probe from the still-checked-out old connection, which cannot be the elected worker's pooled connection.
            for key in (job_title_sync.SPECIALTY_FILL_LOCK_KEY, job_title_sync.FILL_LOCK_KEY):
                assert previous.scalar(text("SELECT pg_try_advisory_xact_lock(:key)"), {"key": key})
    finally:
        event.remove(schema_database, "before_cursor_execute", observe_lock)


def test_the_api_starts_the_background_fill_after_start_up_but_never_in_tests():
    source = (Path(__file__).resolve().parents[1] / "app" / "main.py").read_text(encoding="utf-8")
    assert 'if engine.dialect.name == "postgresql" and not os.environ.get("PYTEST_CURRENT_TEST"):\n                job_title_sync.fill_missing_in_background()' in source
    assert migration().BUDGET_SECONDS <= 30, "the migration's own fill must stay inside the health check's grace period"
