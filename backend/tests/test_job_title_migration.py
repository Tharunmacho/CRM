"""Migration 0072: the job title columns, the backfill of every existing candidate (odd JSON included), and the round trip.

It runs at start-up on production, so the backfill must never fail the migration: odd rows give no title, a failing
statement is rolled back to its savepoint and the backfill stops, and a time limit stops it too."""
from datetime import datetime, timezone
import importlib.util
import json
from pathlib import Path
from unittest.mock import MagicMock, Mock

import pytest
from sqlalchemy import inspect, text
from sqlalchemy.orm import Session

from app.db.models import MailAccount, MailAttachment, MailMessage, WhatsAppChannel, WhatsAppMessage
from test_database_naming import _migrate, schema_database  # noqa: F401  (fixture)

BEFORE, AFTER = "0071_issued_invoice_revision", "0072_candidate_job_title"
MIGRATION = Path(__file__).resolve().parents[1] / "alembic" / "versions" / f"{AFTER}.py"
STAMP = datetime(2026, 12, 1, tzinfo=timezone.utc)
SOFTWARE_THEN_WELDER = [{"company": "Infotech", "designation": "Software Developer", "period": "2008 - 2018"},
                        {"company": "Gulf Steel", "designation": "Welder", "period": "2022 - Present"}]

# id -> (columns, expected title, expected source)
ROWS = {
    "user-case": ({"work_history": SOFTWARE_THEN_WELDER}, "Welder", "experience"),
    "preferred": ({"designations": ["Head Chef"], "field_sources": {"screening.jobPreference": "manual"}}, "Chef", "preferred"),
    "ocr-resume": ({"ocr_data": {"resume": {"designation": "Software Developer", "experience": [
        {"title": "Software Developer", "start": "2008", "end": "2018"}, {"title": "Pipe Fitter", "start": "2021", "end": "present"}]}}},
        "Fitter", "experience"),
    "claims": ({"source_claims": {"jobApplied": "Driver"}}, "Driver", "resume"),
    "historical-email": ({"source": "email", "source_detail": "person_review:old", "designations": ["Mason"],
                          "work_history": [{"designation": "Rigger", "end": "2024"}]}, "Rigger", "experience"),
    "email-agency-manual": ({"source": "email", "source_detail": "Gulf Agency", "designations": ["Mason"],
                             "field_sources": {"screening.jobPreference": "manual"},
                             "work_history": [{"title": "Driver", "end": "2024"}]}, "Driver", "experience"),
    "wa-reviewed": ({"source": "whatsapp", "source_detail": "person_review:old", "skills": ["Welding"],
                     "ocr_data": {"resume": {"designation": "Driver", "pages": [{"text": "Welder | 2019 to 2024"}]}}},
                    "Welder", "experience"),
    "merged-email": ({
        "source_detail": "email_message:mail-subject", "work_history": [{"title": "Mason", "end": "2021"}],
        "ocr_data": {"resume": {"experience": [{"title": "Painter", "end": "2020"}]}, "additional_documents": [
            None, {"resume": {"experience": "Welder"}},
            {"resume": {"experience": [{"jobTitle": "Rigger", "endDate": "2024"}]}},
            {"resume": {"designation": "Chef", "experience": [{"title": "Driver", "end": "2019"}]}},
        ]},
    }, "Rigger", "experience"),
    "email-subject": ({"source_detail": "email_message:mail-subject"}, None, None),
    "email-file": ({"source_detail": "email_message:mail-file"}, None, None),
    "whatsapp-file": ({"source_detail": "whatsapp_message:wa-file"}, None, None),
    "resume-text": ({"resume_text": "CURRICULUM VITAE\nPosition applied for: Mason\nPhone 9000000001"}, "Mason", "resume"),
    "skills": ({"skills": ["MIG welding"]}, "Welder", "skills"),
    "nothing": ({}, None, None),
    # Odd shapes: never a failure, never a made-up title.
    "odd-history-text": ({"work_history": "Welder at ACME 2010-2012"}, None, None),
    "odd-history-items": ({"work_history": [1, None, ["x"], {"designation": 5, "period": 2020}]}, None, None),
    "odd-ocr-array": ({"ocr_data": [1, 2, 3]}, None, None),
    "odd-ocr-text": ({"ocr_data": "resume"}, None, None),
    "odd-ocr-null": ({"ocr_data": None, "work_history": None}, None, None),
    "odd-experience-object": ({"ocr_data": {"resume": {"experience": {"title": "Welder"}, "designation": 12}}}, None, None),
    "odd-designations": ({"designations": {"a": "b"}, "field_sources": [], "source_claims": "jobApplied"}, None, None),
    "odd-pointer": ({"source_detail": "email_message:"}, None, None),
}
JSON_COLUMNS = ("designations", "skills", "work_history", "ocr_data", "field_sources", "source_claims")


def migration():
    spec = importlib.util.spec_from_file_location("migration_0072_for_tests", MIGRATION)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def seed(engine):
    with Session(engine) as db:   # the intake tables are the same before and after 0072
        db.add(MailAccount(id="account", address="inbox@example.test", provider="imap", auto_ingest=True, sync_state={}))
        db.add(WhatsAppChannel(phone_number_id="business", enabled=True))
        db.flush()
        db.add_all([MailMessage(id="mail-subject", account_id="account", provider_message_id="p1", received_at=STAMP,
                                subject="CV for the post of Electrician"),
                    MailMessage(id="mail-file", account_id="account", provider_message_id="p2", received_at=STAMP, subject="Fwd: documents")])
        db.flush()
        db.add(MailAttachment(message_id="mail-file", file_name="Scaffolder_CV.pdf", content_hash="h", object_key="k", size_kb=1))
        db.add(WhatsAppMessage(id="wa-file", provider_message_id="w1", phone_number_id="business", sender_number="919999999999",
                               message_type="document", received_at=STAMP, status="received", file_name="Electrician CV.pdf"))
        db.commit()
    with engine.begin() as connection:
        for number, (identifier, (columns, _title, _source)) in enumerate(ROWS.items()):
            values = {"id": identifier, "ref": identifier.upper(), "name": identifier, "phone": f"90000{number:05}", "source": "walk_in",
                      **{key: json.dumps(value) for key, value in columns.items() if key in JSON_COLUMNS},
                      **{key: value for key, value in columns.items() if key not in JSON_COLUMNS}}
            names = ", ".join(values)
            placeholders = ", ".join(f"CAST(:{key} AS jsonb)" if key in JSON_COLUMNS else f":{key}" for key in values)
            connection.execute(text(f"INSERT INTO crm_candidates ({names}) VALUES ({placeholders})"), values)


def titles(engine):
    with engine.connect() as connection:
        return {row.id: (row.job_title, row.job_title_source)
                for row in connection.execute(text("SELECT id, job_title, job_title_source FROM crm_candidates"))}


def schema(engine):
    catalog = inspect(engine)
    columns = {column["name"]: column for column in catalog.get_columns("crm_candidates")}
    return (columns.get("job_title"), columns.get("job_title_source"),
            "ix_crm_candidates_job_title_lower" in {index["name"] for index in catalog.get_indexes("crm_candidates")},
            "ck_crm_candidates_job_title_source" in {item["name"] for item in catalog.get_check_constraints("crm_candidates")})


def test_upgrade_fills_every_title_tolerates_odd_rows_and_round_trips(schema_database):
    engine = schema_database
    _migrate(engine, BEFORE)
    seed(engine)
    with engine.connect() as connection:
        stamps = dict(connection.execute(text("SELECT id, updated_at FROM crm_candidates")).all())

    _migrate(engine, "head")
    title, source, indexed, checked = schema(engine)
    assert title["nullable"] and source["nullable"] and indexed and checked
    assert "typed by staff" in title["comment"] and "manual" in source["comment"]
    assert titles(engine) == {identifier: (expected, origin) for identifier, (_columns, expected, origin) in ROWS.items()}
    with engine.connect() as connection:   # the backfill is not an edit: nobody's "last updated" moves
        assert dict(connection.execute(text("SELECT id, updated_at FROM crm_candidates")).all()) == stamps

    module = migration()
    with engine.begin() as connection:
        connection.execute(text("UPDATE crm_candidates SET job_title = 'Boilermaker', job_title_source = 'manual' WHERE id = 'user-case'"))
        connection.execute(text("UPDATE crm_candidates SET skills = '[]' WHERE id = 'skills'"))   # behind the hook's back
        counts = module.backfill(connection, batch_size=3)
    # Idempotent and manual-safe: the staff title is kept, only the row whose inputs changed is written (to "no title").
    assert counts == {"read": len(ROWS), "updated": 1, "manual": 1, "unchanged": len(ROWS) - 2, "skipped": 0}
    after = titles(engine)
    assert after["user-case"] == ("Boilermaker", "manual") and after["skills"] == (None, None)
    with engine.begin() as connection:
        assert module.backfill(connection)["updated"] == 0

    _migrate(engine, BEFORE, downgrade=True)
    assert schema(engine) == (None, None, False, False)
    assert set(titles_before_columns(engine)) == set(ROWS)
    _migrate(engine, "head")
    again = titles(engine)
    assert again["user-case"] == ("Welder", "experience") and again["odd-ocr-array"] == (None, None)


def titles_before_columns(engine):
    with engine.connect() as connection:
        return [row.id for row in connection.execute(text("SELECT id FROM crm_candidates"))]


@pytest.mark.parametrize(("budget", "caller_ms", "timeout_changes", "batches"), [
    (20, 0, ["20000", "0", "12000", "0"], 2),
    (20, 15000, ["12000", "15000"], 2),
    (20, 5000, [], 2),
    (None, 0, [], 2),
    (0, 0, [], 1),
])
def test_backfill_uses_remaining_budget_and_preserves_shorter_timeouts(monkeypatch, budget, caller_ms, timeout_changes, batches):
    module = migration()
    clock = Mock(return_value=100.0)
    monkeypatch.setattr(module, "time", Mock(monotonic=clock))
    bind = MagicMock()
    bind.scalar.return_value = caller_ms
    limits, changes = [], []

    def execute(statement, params):
        if "timeout" in params:
            changes.append(params["timeout"])
            return
        limits.append(params["limit"])
        result = Mock()
        rows = [{"id": "first", "job_title_source": "manual"}] if len(limits) == 1 else []
        result.mappings.return_value.all.return_value = rows
        clock.return_value = 108.0
        return result

    bind.execute.side_effect = execute
    counts = module.backfill(bind, budget_seconds=budget)
    assert changes == timeout_changes and limits == [32] * batches
    assert counts["manual"] == 1 and counts.get("stopped") == ("time limit" if budget == 0 else None)


def test_a_failing_statement_or_the_time_limit_stops_the_backfill_without_failing(schema_database, monkeypatch):
    engine = schema_database
    _migrate(engine, BEFORE)
    seed(engine)
    _migrate(engine, "head")
    module = migration()
    with engine.begin() as connection:
        connection.execute(text("SET LOCAL statement_timeout = '1min'"))
        connection.execute(text("UPDATE crm_candidates SET job_title = NULL, job_title_source = NULL"))
        stopped = module.backfill(connection, batch_size=2, budget_seconds=0)
        assert stopped["stopped"] == "time limit" and stopped["read"] == 2
        monkeypatch.setattr(module, "UPDATE_SQL", "UPDATE crm_candidates SET job_title = 'x' WHERE no_such_column")
        failed = module.backfill(connection, batch_size=50)
        assert failed["stopped"] == "a write failed" and failed["updated"] == 0
        assert connection.scalar(text("SHOW statement_timeout")) == "1min"
        # Without server cancellation this finishes with an empty result and no stop reason.
        monkeypatch.setattr(module, "PROFILE_SQL", "SELECT c.id FROM (SELECT 'slow' AS id FROM pg_sleep(2) OFFSET 1) c")
        timed_out = module.backfill(connection, budget_seconds=0.2)
        assert timed_out["stopped"] == "time limit" and timed_out["read"] == 0
        assert connection.scalar(text("SHOW statement_timeout")) == "1min"
        monkeypatch.setattr(module, "PROFILE_SQL", "SELECT broken FROM nowhere")
        assert module.backfill(connection)["stopped"] == "a read failed"
        # Each failure was rolled back to its own savepoint: the migration's transaction is still usable.
        assert connection.execute(text("SELECT count(*) FROM crm_candidates WHERE job_title IS NOT NULL")).scalar() == 2
    # The real upgrade with a backfill that cannot read: logged, and the columns, the CHECK and the index are still created.
    _migrate(engine, BEFORE, downgrade=True)
    with engine.begin() as connection:
        connection.execute(text("ALTER TABLE crm_candidates RENAME COLUMN ocr_data TO ocr_data_hidden"))
    _migrate(engine, "0072_candidate_job_title")
    title, source, indexed, checked = schema(engine)
    assert title and source and indexed and checked
    assert set(titles(engine).values()) == {(None, None)}
    with engine.begin() as connection:
        connection.execute(text("ALTER TABLE crm_candidates RENAME COLUMN ocr_data_hidden TO ocr_data"))
    _migrate(engine, "head")
    from app.services.job_title_sync import refresh_all     # the CLI's refresh fills them afterwards
    with engine.begin() as connection:
        connection.execute(text("UPDATE crm_candidates SET job_title = 'Welder', job_title_source = 'email' WHERE id = 'email-subject'"))
        connection.execute(text("UPDATE crm_candidates SET job_title = 'Welder', job_title_source = 'whatsapp' WHERE id = 'whatsapp-file'"))
    with Session(engine) as db:
        assert refresh_all(db)["updated"] == 2 + sum(1 for _columns, expected, _source in ROWS.values() if expected)
    assert titles(engine)["email-subject"] == (None, None)
    assert titles(engine)["whatsapp-file"] == (None, None)
    assert titles(engine)["wa-reviewed"] == ("Welder", "experience")
    assert titles(engine)["merged-email"] == ("Rigger", "experience")
    assert titles(engine)["historical-email"] == ("Rigger", "experience")
    assert titles(engine)["email-agency-manual"] == ("Driver", "experience")
