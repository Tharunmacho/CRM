"""Migration 0067: To Do sheet lines gain an optional 'activity'. 0066 is already out, so this is a separate step: a database that ran 0066
as it was released keeps every line and gets the column; running it twice changes nothing; the downgrade takes the column away again."""
from sqlalchemy import inspect, text

from test_database_naming import _migrate, schema_database  # noqa: F401

RELEASED = "0066_todo_sheet_rows"
HEAD_REVISION = "0067_todo_sheet_activity"


def columns(engine) -> set[str]:
    return {column["name"] for column in inspect(engine).get_columns("todo_sheet_rows")}


def test_lines_written_before_the_activity_column_keep_working(schema_database):
    engine = schema_database
    _migrate(engine, RELEASED, fresh=True)
    assert "activity" not in columns(engine)
    with engine.begin() as connection:
        connection.execute(text("INSERT INTO auth_users (id, email, name, role, password_hash, active) VALUES ('u1', 'u1@x.test', 'U One', 'staff', 'x', true)"))
        connection.execute(text("INSERT INTO todo_sheet_rows (id, owner_id, work_date, section, client, purpose) VALUES ('r1', 'u1', '2026-12-01', 'admin', 'Care India', 'Update CRM')"))
    _migrate(engine, HEAD_REVISION)
    assert "activity" in columns(engine)
    with engine.connect() as connection:
        assert connection.execute(text("SELECT id, client, activity FROM todo_sheet_rows")).all() == [("r1", "Care India", None)]
    _migrate(engine, HEAD_REVISION)                                  # a second run is a no-op
    assert "activity" in columns(engine)


def test_downgrade_removes_only_the_column(schema_database):
    engine = schema_database
    _migrate(engine, HEAD_REVISION, fresh=True)
    _migrate(engine, RELEASED, downgrade=True)
    assert "activity" not in columns(engine)
    assert "todo_sheet_rows" in inspect(engine).get_table_names()
