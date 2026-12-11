"""Migration 0078: custom report entries gain a manual order. Entries already written are numbered per report in the order they were
written; the downgrade takes the column and its index away again."""
from sqlalchemy import inspect, text

from test_database_naming import _migrate, schema_database  # noqa: F401

RELEASED = "0077_custom_display_fields"
HEAD_REVISION = "0078_custom_report_row_position"


def columns(engine) -> set[str]:
    return {column["name"] for column in inspect(engine).get_columns("custom_report_rows")}


def test_existing_entries_are_numbered_per_report_in_written_order(schema_database):
    engine = schema_database
    _migrate(engine, RELEASED, fresh=True)
    assert "position" not in columns(engine)
    with engine.begin() as connection:
        connection.execute(text("INSERT INTO auth_users (id, email, name, role, password_hash, active) VALUES ('u1', 'u1@x.test', 'U One', 'staff', 'x', true)"))
        connection.execute(text("INSERT INTO custom_reports (id, owner_id, title) VALUES ('p1', 'u1', 'One'), ('p2', 'u1', 'Two')"))
        connection.execute(text("""
            INSERT INTO custom_report_rows (id, report_id, cells, status, created_at, updated_at) VALUES
            ('a', 'p1', '{}', 'pending', '2026-12-03', '2026-12-09'),
            ('b', 'p1', '{}', 'pending', '2026-12-01', '2026-12-01'),
            ('c', 'p2', '{}', 'completed', '2026-12-02', '2026-12-02'),
            ('d', 'p1', '{}', 'pending', '2026-12-02', '2026-12-10')
        """))
    _migrate(engine, HEAD_REVISION)
    assert "position" in columns(engine)
    assert "ix_custom_report_rows_report_position" in {index["name"] for index in inspect(engine).get_indexes("custom_report_rows")}
    with engine.connect() as connection:
        assert connection.execute(text("SELECT id, position FROM custom_report_rows ORDER BY id")).all() == [("a", 2), ("b", 0), ("c", 0), ("d", 1)]
        updated = connection.execute(text("SELECT updated_at::date::text FROM custom_report_rows WHERE id = 'a'")).scalar()
    assert updated == "2026-12-09"  # the backfill leaves the entries' own times alone


def test_downgrade_removes_only_the_column(schema_database):
    engine = schema_database
    _migrate(engine, HEAD_REVISION, fresh=True)
    _migrate(engine, RELEASED, downgrade=True)
    assert "position" not in columns(engine)
    assert "custom_report_rows" in inspect(engine).get_table_names()
