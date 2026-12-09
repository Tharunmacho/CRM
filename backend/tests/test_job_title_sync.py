"""The one job title per candidate, end to end on PostgreSQL: worked out on every save, shown on every candidate payload,
typed by staff (and then never replaced automatically) or cleared back to automatic, listed, filtered, sorted and exported."""
from datetime import timedelta
import importlib.util
from io import BytesIO
import json
from pathlib import Path
from xml.etree import ElementTree
from zipfile import ZipFile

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
                 ("designations", ["Head Chef"], ("Chef", "preferred"))]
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
        assert stored(db, "profile") == ("Chef", "preferred")
    finally:
        event.remove(engine, "before_cursor_execute", listener)


@pytest.mark.parametrize("source", [m.Source.email, m.Source.whatsapp])
def test_intake_source_change_and_late_cv_without_a_receipt_recompute_the_title(db, source):
    candidate = m.Candidate(id="email-review", ref="EMAIL-REVIEW", name="Review", phone="9000000127",
                            source=m.Source.walk_in, source_detail="Gulf Agency", designations=["Mason"],
                            ocr_data={"additional_documents": [{"resume": {"experience": [{"title": "Rigger", "end": "2024"}]}}]})
    db.add(candidate)
    db.commit()
    assert stored(db, candidate.id) == ("Mason", "preferred")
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
        return [row["id"] for row in search_candidates(db, Search(**search), 0, 50)["items"]]

    assert ids(column_filters=json.dumps({"job_title": "WELD"})) == [welder]
    assert ids(column_filters=json.dumps({"job_title": "fit"})) == [fitter]
    assert ids(sort="job_title", direction="asc") == [chef, fitter, welder, none]
    assert ids(sort="job_title", direction="desc") == [welder, fitter, chef, none]
    assert ids(q="pipe fitter") == [fitter]
    with ZipFile(BytesIO(export_candidates(db, Search(sort="job_title", direction="asc")))) as archive:
        sheet = ElementTree.fromstring(archive.read("xl/worksheets/sheet1.xml"))
    rows = [["".join(cell.itertext()) for cell in row.findall("{*}c")] for row in sheet.findall("{*}sheetData/{*}row")]
    header = rows[0]
    assert header.index("Job title") == header.index("Designation") + 1
    assert [row[header.index("Job title")] for row in rows[1:]] == ["Chef", "Pipe Fitter", "Welder", ""]
    assert rows[1][header.index("Designation")] == "Head Chef"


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


def test_background_repairs_automatic_intake_engineers_and_keeps_staff_api_edits(db):
    role = {"company": "Test employer", "title": "Eletrical Engineer", "start": "2025-05", "end": "Present"}
    history = [{"company": role["company"], "designation": role["title"], "period": "2025-05 - Present (1 year 2 months)"}]
    raw = {"resume": {"designation": "Driver", "experience": [role]}}
    candidates = [
        ("email", m.Source.email, "person_review:old", history, {}, "Engineer", "experience"),
        ("wa", m.Source.whatsapp, "Agency", [], raw, "Engineer", "resume"),
        ("receipt", m.Source.other, "whatsapp_message:old", [], {"additional_documents": [raw]}, "Engineer", "whatsapp"),
        ("headline", m.Source.email, None, [], {"resume": {"designation": role["title"]}}, "Engineer", "resume"),
        ("generic", m.Source.email, None, [], {"resume": {"designation": "Engineer"}}, "Engineer", "resume"),
        ("no-evidence", m.Source.email, None, [], {}, "Engineer", "experience"),
        ("typed", m.Source.whatsapp, None, [], raw, "Engineer", "manual"),
        ("walk-in", m.Source.walk_in, None, history, raw, "Engineer", "experience"),
        ("other-title", m.Source.email, None, history, raw, "Driver", "resume"),
    ]
    # Reproduce stored rows directly so today's form and title save hooks cannot fill the OCR-only fixtures.
    db.execute(m.Candidate.__table__.insert(), [
        dict(id=candidate_id, ref=candidate_id, name="Synthetic candidate", phone="", owner_id="a",
             source=source, source_detail=detail, work_history=jobs, ocr_data=ocr, job_title=title, job_title_source=origin)
        for candidate_id, source, detail, jobs, ocr, title, origin in candidates
    ])
    db.commit()

    opts = dict(only_missing=True, include_intake_engineers=True, batch_size=2)
    counts = job_title_sync.refresh_all(db, **opts)
    assert (counts["read"], counts["updated"], counts["skipped"]) == (6, 4, 0)
    api = client(db, "a")
    for candidate_id in ("email", "wa", "receipt", "headline"):
        detail = api.get(f"/api/candidates/{candidate_id}").json()
        assert detail["jobTitle"] == "Electrical Engineer"
        assert detail["jobTitleSource"] == ("resume" if candidate_id == "headline" else "experience")
        if candidate_id == "wa":
            assert detail["workHistory"] == []
    for candidate_id, *_, title, origin in candidates[4:]:
        assert stored(db, candidate_id) == (title, origin)

    typed = patch(api, "wa", jobTitle="Engineer")
    assert (typed["jobTitle"], typed["jobTitleSource"]) == ("Engineer", "manual")
    patch(api, "wa", workHistory=history)
    again = job_title_sync.refresh_all(db, **opts)
    assert (again["read"], again["updated"]) == (2, 0)
    detail = api.get("/api/candidates/wa").json()
    assert (detail["jobTitle"], detail["jobTitleSource"]) == ("Engineer", "manual")


def test_the_background_fill_runs_in_one_process_at_a_time_and_never_raises(db, schema_database, monkeypatch):
    calls = []
    monkeypatch.setattr(job_title_sync, "refresh_all", lambda session, **options: calls.append(options) or
                        {"read": 0, "updated": 0, "manual": 0, "unchanged": 0, "skipped": 0})
    sessions = sessionmaker(bind=schema_database)
    with schema_database.connect() as other:   # another server already filling: this one leaves it
        assert other.scalar(text("SELECT pg_try_advisory_lock(:key)"), {"key": job_title_sync.FILL_LOCK_KEY})
        job_title_sync.fill_missing_in_background(schema_database, sessions).join(10)
        assert calls == []
        other.scalar(text("SELECT pg_advisory_unlock(:key)"), {"key": job_title_sync.FILL_LOCK_KEY})
        other.commit()
    job_title_sync.fill_missing_in_background(schema_database, sessions).join(10)
    assert calls == [{"only_missing": True, "include_intake_engineers": True, "pause": 0.05}]
    with schema_database.connect() as after:   # and it let go of the lock
        assert after.scalar(text("SELECT pg_try_advisory_lock(:key)"), {"key": job_title_sync.FILL_LOCK_KEY})
        after.scalar(text("SELECT pg_advisory_unlock(:key)"), {"key": job_title_sync.FILL_LOCK_KEY})
        after.commit()
    monkeypatch.setattr(job_title_sync, "refresh_all", lambda session, **options: 1 / 0)
    job_title_sync.fill_missing_in_background(schema_database, sessions).join(10)   # a failure is logged, never raised


def test_the_api_starts_the_background_fill_after_start_up_but_never_in_tests():
    source = (Path(__file__).resolve().parents[1] / "app" / "main.py").read_text(encoding="utf-8")
    assert 'if engine.dialect.name == "postgresql" and not os.environ.get("PYTEST_CURRENT_TEST"):\n                job_title_sync.fill_missing_in_background()' in source
    assert migration().BUDGET_SECONDS <= 30, "the migration's own fill must stay inside the health check's grace period"
