"""The To Do gets a Passport box (right after Admin) for everybody, with the agency's passport-register headings as its starting columns.

The headings are the owner's Excel sheet: S.NO | DOR | NAME | PP NO | PP EXP DT | PP TYPE | COMPANY NAME | COUNTRY | REF | DOS | REMARKS.
S.No is the sheet's automatic serial column, so the ten others become shared (owner_id NULL) columns of the box, exactly like the columns an
Admin/MD adds to any other box: they can be renamed, reordered, deleted and added to afterwards. The seed runs only when the box has never had
a column, so running it twice changes nothing. Two small CHECK constraint swaps and at most ten inserts: well inside the deploy health check.
The downgrade removes the box's lines and columns and restores the earlier constraints.
"""
import json
import uuid

import sqlalchemy as sa
from alembic import op

revision = "0083_todo_passport_box"
down_revision = "0082_industry_sector_title_first"
branch_labels = None
depends_on = None

TABLES = ("todo_sheet_rows", "todo_sheet_columns")
BEFORE = "'recruitment','admin','meetings','interviews','receivables','payables','priority'"
AFTER = "'recruitment','admin','passport','meetings','interviews','receivables','payables','priority'"

# (name, kind, dropdown options) in the order of the owner's sheet.
STARTERS = (
    ("DOR", "date", None),
    ("Name", "text", None),
    ("PP No", "text", None),
    ("PP Exp Dt", "date", None),
    ("PP Type", "dropdown", ["ECR", "ECNR"]),
    ("Company Name", "text", None),
    ("Country", "text", None),
    ("Ref", "text", None),
    ("DOS", "date", None),
    ("Remarks", "longtext", None),
)


def _allow_sections(sections: str) -> None:
    for table in TABLES:
        constraint = f"ck_{table}_section"
        op.execute(f"ALTER TABLE {table} DROP CONSTRAINT IF EXISTS {constraint}")
        op.execute(f"ALTER TABLE {table} ADD CONSTRAINT {constraint} CHECK (section IN ({sections})) NOT VALID")
        op.execute(f"ALTER TABLE {table} VALIDATE CONSTRAINT {constraint}")


def upgrade():
    _allow_sections(AFTER)
    bind = op.get_bind()
    if bind.execute(sa.text("SELECT EXISTS (SELECT 1 FROM todo_sheet_columns WHERE section = 'passport')")).scalar():
        return
    insert = sa.text(
        "INSERT INTO todo_sheet_columns (id, section, owner_id, name, kind, options, position, deleted) "
        "VALUES (:id, 'passport', NULL, :name, :kind, CAST(:options AS jsonb), :position, false)"
    )
    bind.execute(insert, [
        {"id": str(uuid.uuid4()), "name": name, "kind": kind, "options": json.dumps(options) if options else None, "position": position}
        for position, (name, kind, options) in enumerate(STARTERS)
    ])


def downgrade():
    op.execute("DELETE FROM todo_sheet_rows WHERE section = 'passport'")
    op.execute("DELETE FROM todo_sheet_columns WHERE section = 'passport'")
    _allow_sections(BEFORE)
