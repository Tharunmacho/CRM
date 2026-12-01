"""Migration 0064: an order no longer needs a generated reference.

Real PostgreSQL (isolated test database only). An order saved with a reference before the change keeps it; a new order is saved with
none; running the migration twice changes nothing; the downgrade gives a reference-less order a placeholder and puts NOT NULL back.
"""
from sqlalchemy import inspect, text

from test_database_naming import _migrate, schema_database  # noqa: F401

PREVIOUS = "0063_intake_recruiters"
HEAD_REVISION = "0064_order_ref_optional"


def seed_parents(connection):
    connection.execute(text("INSERT INTO crm_client_contacts (id, name) VALUES ('client', 'Client')"))
    connection.execute(text("INSERT INTO crm_employer_companies (id, client_id, name) VALUES ('company', 'client', 'Company')"))
    connection.execute(text("INSERT INTO crm_job_designations (id, title) VALUES ('job', 'Welder')"))


def ref_is_nullable(engine) -> bool:
    return {column["name"]: column for column in inspect(engine).get_columns("crm_job_orders")}["ref"]["nullable"]


def test_orders_save_without_a_reference_and_old_references_are_kept(schema_database):
    engine = schema_database
    _migrate(engine, PREVIOUS, fresh=True)
    assert ref_is_nullable(engine) is False
    with engine.begin() as connection:
        seed_parents(connection)
        connection.execute(text("INSERT INTO crm_job_orders (id, ref, company_id, designation_id, openings) VALUES ('old', 'ORD-2026-00007', 'company', 'job', 3)"))

    _migrate(engine, HEAD_REVISION)
    assert ref_is_nullable(engine) is True
    with engine.begin() as connection:
        connection.execute(text("INSERT INTO crm_job_orders (id, company_id, designation_id, openings) VALUES ('new-1', 'company', 'job', 1)"))
        connection.execute(text("INSERT INTO crm_job_orders (id, company_id, designation_id, openings) VALUES ('new-2', 'company', 'job', 1)"))  # several NULLs are allowed
        rows = dict(connection.execute(text("SELECT id, ref FROM crm_job_orders")).all())
    assert rows == {"old": "ORD-2026-00007", "new-1": None, "new-2": None}   # nothing was rewritten or deleted

    _migrate(engine, HEAD_REVISION)                                           # a second run is a no-op
    assert ref_is_nullable(engine) is True
    with engine.connect() as connection:
        assert connection.scalar(text("SELECT count(*) FROM crm_job_orders")) == 3


def test_downgrade_gives_a_missing_reference_a_placeholder_and_restores_not_null(schema_database):
    engine = schema_database
    _migrate(engine, HEAD_REVISION, fresh=True)
    with engine.begin() as connection:
        seed_parents(connection)
        connection.execute(text("INSERT INTO crm_job_orders (id, ref, company_id, designation_id, openings) VALUES ('kept', 'ORD-1', 'company', 'job', 1)"))
        connection.execute(text("INSERT INTO crm_job_orders (id, company_id, designation_id, openings) VALUES ('blank-1', 'company', 'job', 1)"))
        connection.execute(text("INSERT INTO crm_job_orders (id, company_id, designation_id, openings) VALUES ('blank-2', 'company', 'job', 1)"))

    _migrate(engine, PREVIOUS, downgrade=True)
    assert ref_is_nullable(engine) is False
    with engine.connect() as connection:
        rows = dict(connection.execute(text("SELECT id, ref FROM crm_job_orders")).all())
    assert rows["kept"] == "ORD-1"
    assert rows["blank-1"].startswith("ORD-") and rows["blank-2"].startswith("ORD-") and rows["blank-1"] != rows["blank-2"]

    _migrate(engine, "head")                                                  # and forward again
    assert ref_is_nullable(engine) is True
