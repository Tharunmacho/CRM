"""Recover stored Passport remarks and accept workbook remark text."""

from alembic import op

revision = "0087_passport_remarks"
down_revision = "0086_passport_serial"
branch_labels = None
depends_on = None


def upgrade():
    op.execute("""
        WITH original AS (
            SELECT id FROM todo_sheet_columns
            WHERE section = 'passport' AND lower(trim(name)) = 'remarks' AND deleted
            ORDER BY updated_at DESC NULLS LAST, id
            LIMIT 1
        )
        UPDATE todo_sheet_rows AS row
        SET cells = jsonb_set(row.cells, ARRAY[live.id::text], row.cells -> original.id)
        FROM todo_sheet_columns AS live CROSS JOIN original
        WHERE row.section = 'passport'
          AND live.section = 'passport' AND lower(trim(live.name)) = 'remarks' AND NOT live.deleted
          AND COALESCE(trim(row.cells ->> live.id), '') = ''
          AND COALESCE(trim(row.cells ->> original.id), '') <> ''
    """)
    op.execute("""
        UPDATE todo_sheet_columns SET kind = 'longtext'
        WHERE section = 'passport' AND lower(trim(name)) = 'remarks' AND NOT deleted
    """)


def downgrade():
    pass  # Recovered remarks are user data.
