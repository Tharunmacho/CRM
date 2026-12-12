"""Migration 0079: each person's most recently updated page becomes their one Custom report sheet; a second sheet for the same person is
refused by the partial unique index; the downgrade takes the column and its index away again."""
import pytest
from sqlalchemy import inspect, text
from sqlalchemy.exc import IntegrityError

from test_database_naming import _migrate, schema_database  # noqa: F401

RELEASED = "0078_custom_report_row_position"
HEAD_REVISION = "0079_custom_report_primary_sheet"


def columns(engine) -> set[str]:
    return {column["name"] for column in inspect(engine).get_columns("custom_reports")}


def test_latest_updated_page_per_person_becomes_the_sheet(schema_database):
    engine = schema_database
    _migrate(engine, RELEASED, fresh=True)
    with engine.begin() as connection:
        connection.execute(text("""
            INSERT INTO auth_users (id, email, name, role, password_hash, active) VALUES
            ('u1', 'u1@x.test', 'U One', 'staff', 'x', true), ('u2', 'u2@x.test', 'U Two', 'admin', 'x', true)
        """))
        connection.execute(text("""
            INSERT INTO custom_reports (id, owner_id, title, created_at, updated_at) VALUES
            ('a', 'u1', 'Old', '2026-12-01', '2026-12-02'),
            ('b', 'u1', 'Latest', '2026-11-01', '2026-12-09'),
            ('c', 'u1', 'Middle', '2026-12-05', '2026-12-05'),
            ('d', 'u2', 'Only', '2026-12-01', '2026-12-01')
        """))
    _migrate(engine, HEAD_REVISION)
    with engine.connect() as connection:
        assert connection.execute(text("SELECT id, is_primary FROM custom_reports ORDER BY id")).all() == [
            ("a", False), ("b", True), ("c", False), ("d", True)]
        assert connection.execute(text("SELECT updated_at::date::text FROM custom_reports WHERE id = 'b'")).scalar() == "2026-12-09"
    with pytest.raises(IntegrityError), engine.begin() as connection:
        connection.execute(text("UPDATE custom_reports SET is_primary = true WHERE id = 'a'"))
    with engine.begin() as connection:  # earlier pages may be many
        connection.execute(text("INSERT INTO custom_reports (id, owner_id, title) VALUES ('e', 'u1', 'Another earlier')"))


def test_downgrade_removes_the_column_and_index(schema_database):
    engine = schema_database
    _migrate(engine, HEAD_REVISION, fresh=True)
    assert "uq_custom_reports_owner_primary" in {index["name"] for index in inspect(engine).get_indexes("custom_reports")}
    _migrate(engine, RELEASED, downgrade=True)
    assert "is_primary" not in columns(engine)
    assert "uq_custom_reports_owner_primary" not in {index["name"] for index in inspect(engine).get_indexes("custom_reports")}
