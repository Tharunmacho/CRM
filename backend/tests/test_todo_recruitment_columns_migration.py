"""Migration 0069: the Recruitment Follow-up box starts with the client's four columns (Client / Vendor, Purpose / Task, To Whom to Contact,
Remarks) unless the Admin/MD already shaped that box; older lines are copied into them; running it twice and downgrading are safe."""
import json

from sqlalchemy import text

from test_database_naming import _migrate, schema_database  # noqa: F401

PREVIOUS = "0068_todo_sheet_columns"
HEAD_REVISION = "0069_todo_recruitment_columns"
NAMES = ["Client / Vendor", "Purpose / Task", "To Whom to Contact", "Remarks"]


def seed(engine):
    with engine.begin() as connection:
        connection.execute(text("INSERT INTO auth_users (id, email, name, role, password_hash, active) VALUES ('u1', 'u1@x.test', 'U One', 'staff', 'x', true)"))
        connection.execute(text("INSERT INTO todo_sheet_rows (id, owner_id, work_date, section, client, purpose, contact, remarks) VALUES "
                                "('r1', 'u1', '2026-12-01', 'recruitment', 'Al Ghurair, Dubai', 'Arrange air tickets', 'Sabarish', 'Confirm names'),"
                                "('r2', 'u1', '2026-12-01', 'admin', 'Office', 'Renew licence', '', '')"))


def columns(engine, section="recruitment"):
    with engine.connect() as connection:
        return connection.execute(text("SELECT id, name, kind, position, deleted, created_by_id FROM todo_sheet_columns WHERE section = :s ORDER BY position"), {"s": section}).all()


def test_the_recruitment_box_gets_the_four_columns_and_old_lines_are_copied(schema_database):
    engine = schema_database
    _migrate(engine, PREVIOUS, fresh=True)
    seed(engine)
    _migrate(engine, HEAD_REVISION)
    rows = columns(engine)
    assert [r.name for r in rows] == NAMES
    assert [r.kind for r in rows] == ["text", "longtext", "text", "longtext"]
    assert [r.position for r in rows] == [0, 1, 2, 3] and not any(r.deleted for r in rows)
    assert columns(engine, "admin") == []                                    # the other five boxes stay empty
    with engine.connect() as connection:
        cells = {row.id: row.cells for row in connection.execute(text("SELECT id, cells FROM todo_sheet_rows"))}
    by_name = {r.name: r.id for r in rows}
    assert cells["r1"] == {by_name["Client / Vendor"]: "Al Ghurair, Dubai", by_name["Purpose / Task"]: "Arrange air tickets",
                           by_name["To Whom to Contact"]: "Sabarish", by_name["Remarks"]: "Confirm names"}
    assert cells["r2"] is None
    _migrate(engine, HEAD_REVISION)                                          # a second run changes nothing
    assert [r.name for r in columns(engine)] == NAMES


def test_a_box_the_admin_already_shaped_is_left_alone_and_downgrade_removes_only_the_starters(schema_database):
    engine = schema_database
    _migrate(engine, PREVIOUS, fresh=True)
    with engine.begin() as connection:
        connection.execute(text("INSERT INTO todo_sheet_columns (id, section, name, kind, position, deleted) VALUES ('mine', 'recruitment', 'Budget (AED)', 'number', 0, false)"))
    _migrate(engine, HEAD_REVISION)
    assert [r.name for r in columns(engine)] == ["Budget (AED)"]
    _migrate(engine, PREVIOUS, downgrade=True)
    assert [r.name for r in columns(engine)] == ["Budget (AED)"]
    with engine.begin() as connection:
        connection.execute(text("DELETE FROM todo_sheet_columns"))
    _migrate(engine, HEAD_REVISION)
    assert [r.name for r in columns(engine)] == NAMES
    seed(engine)
    _migrate(engine, PREVIOUS, downgrade=True)
    assert columns(engine) == []
