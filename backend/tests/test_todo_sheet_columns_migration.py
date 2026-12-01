"""Migration 0068: To Do boxes get user-defined columns. It only ADDS (a table and a nullable JSON column): every line written before it keeps its fixed
fields untouched, running it twice changes nothing, and the downgrade takes away only what it added."""
from sqlalchemy import inspect, text

from test_database_naming import _migrate, schema_database  # noqa: F401

PREVIOUS = "0067_todo_sheet_activity"
HEAD_REVISION = "0068_todo_sheet_columns"


def row_columns(engine) -> set[str]:
    return {column["name"] for column in inspect(engine).get_columns("todo_sheet_rows")}


def test_lines_written_before_the_columns_existed_are_kept_untouched(schema_database):
    engine = schema_database
    _migrate(engine, PREVIOUS, fresh=True)
    assert "cells" not in row_columns(engine) and "todo_sheet_columns" not in inspect(engine).get_table_names()
    with engine.begin() as connection:
        connection.execute(text("INSERT INTO auth_users (id, email, name, role, password_hash, active) VALUES ('u1', 'u1@x.test', 'U One', 'staff', 'x', true)"))
        connection.execute(text("INSERT INTO todo_sheet_rows (id, owner_id, work_date, section, activity, client, purpose, contact, remarks, status) "
                                "VALUES ('r1', 'u1', '2026-12-01', 'admin', 'CRM', 'Care India', 'Update CRM', 'Anand', 'Weekly', 'completed')"))
    _migrate(engine, HEAD_REVISION)
    assert "cells" in row_columns(engine) and "todo_sheet_columns" in inspect(engine).get_table_names()
    with engine.connect() as connection:
        assert connection.execute(text("SELECT id, activity, client, purpose, contact, remarks, status, cells FROM todo_sheet_rows")).all() == [
            ("r1", "CRM", "Care India", "Update CRM", "Anand", "Weekly", "completed", None)]
        assert connection.execute(text("SELECT count(*) FROM todo_sheet_columns")).scalar() == 0      # nothing is preset
    _migrate(engine, HEAD_REVISION)                                                                 # a second run is a no-op
    assert "cells" in row_columns(engine)


def test_downgrade_removes_only_what_it_added(schema_database):
    engine = schema_database
    _migrate(engine, HEAD_REVISION, fresh=True)
    _migrate(engine, PREVIOUS, downgrade=True)
    assert "cells" not in row_columns(engine) and "activity" in row_columns(engine)
    assert "todo_sheet_columns" not in inspect(engine).get_table_names() and "todo_sheet_rows" in inspect(engine).get_table_names()
