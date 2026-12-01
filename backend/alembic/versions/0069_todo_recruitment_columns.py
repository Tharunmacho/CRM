"""The Recruitment Follow-up box starts with the client's four columns: Client / Vendor, Purpose / Task, To Whom to Contact, Remarks.

Only when that box has never had a column (a box the Admin/MD already shaped is left exactly as it is). Lines written before columns existed
for that box keep their fixed fields and are also copied into the new columns, so they show in the table instead of 'Earlier entries'.
Running it twice changes nothing; the downgrade removes only the four starter columns it created (created_by empty) and their copied cells.
"""
import json
import uuid

import sqlalchemy as sa
from alembic import op

revision = "0069_todo_recruitment_columns"
down_revision = "0068_todo_sheet_columns"
branch_labels = None
depends_on = None

STARTERS = (("Client / Vendor", "text", "client"), ("Purpose / Task", "longtext", "purpose"), ("To Whom to Contact", "text", "contact"), ("Remarks", "longtext", "remarks"))


def upgrade():
    bind = op.get_bind()
    tables = set(sa.inspect(bind).get_table_names())
    if "todo_sheet_columns" not in tables:
        return
    if bind.execute(sa.text("SELECT count(*) FROM todo_sheet_columns WHERE section = 'recruitment'")).scalar():
        return
    ids = {}
    for position, (name, kind, field) in enumerate(STARTERS):
        ids[field] = str(uuid.uuid4())
        bind.execute(sa.text("INSERT INTO todo_sheet_columns (id, section, name, kind, position, deleted) VALUES (:id, 'recruitment', :name, :kind, :position, false)"),
                     {"id": ids[field], "name": name, "kind": kind, "position": position})
    if "todo_sheet_rows" in tables and "cells" in {c["name"] for c in sa.inspect(bind).get_columns("todo_sheet_rows")}:
        rows = bind.execute(sa.text("SELECT id, client, purpose, contact, remarks FROM todo_sheet_rows WHERE section = 'recruitment' AND cells IS NULL")).all()
        for row in rows:
            cells = {ids[field]: (getattr(row, field) or "") for _, _, field in STARTERS if (getattr(row, field) or "")}
            if cells:
                bind.execute(sa.text("UPDATE todo_sheet_rows SET cells = CAST(:cells AS jsonb) WHERE id = :id"), {"cells": json.dumps(cells), "id": row.id})


def downgrade():
    bind = op.get_bind()
    tables = set(sa.inspect(bind).get_table_names())
    if "todo_sheet_columns" not in tables:
        return
    starters = bind.execute(
        sa.text("SELECT id FROM todo_sheet_columns WHERE section = 'recruitment' AND created_by_id IS NULL AND name = ANY(:names)"),
        {"names": [name for name, _, _ in STARTERS]}).all()
    for (column_id,) in starters:
        if "todo_sheet_rows" in tables and "cells" in {c["name"] for c in sa.inspect(bind).get_columns("todo_sheet_rows")}:
            bind.execute(sa.text("UPDATE todo_sheet_rows SET cells = cells - CAST(:id AS text) WHERE cells ? CAST(:id AS text)"), {"id": column_id})
        bind.execute(sa.text("DELETE FROM todo_sheet_columns WHERE id = :id"), {"id": column_id})
