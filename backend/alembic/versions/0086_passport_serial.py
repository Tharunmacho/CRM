"""Restore Passport remarks and number new register entries."""

from alembic import op

revision = "0086_passport_serial"
down_revision = "0085_candidate_sector"
branch_labels = None
depends_on = None


def upgrade():
    op.execute("""
        WITH original AS (
            SELECT id FROM todo_sheet_columns
            WHERE section = 'passport' AND lower(trim(name)) = 'remarks' AND deleted
              AND NOT EXISTS (
                  SELECT 1 FROM todo_sheet_columns
                  WHERE section = 'passport' AND lower(trim(name)) = 'remarks' AND NOT deleted
              )
            ORDER BY updated_at DESC NULLS LAST, id
            LIMIT 1
        )
        UPDATE todo_sheet_columns SET deleted = false
        WHERE id IN (SELECT id FROM original)
    """)
    op.execute("CREATE SEQUENCE todo_passport_serial START WITH 1429")
    op.execute("""
        SELECT setval('todo_passport_serial', GREATEST(1429, COALESCE(MAX(
            CASE WHEN (row.cells ->> col.id) ~ '^[0-9]{1,15}$'
                THEN (row.cells ->> col.id)::bigint END
        ) + 1, 1429)), false)
        FROM todo_sheet_rows AS row
        JOIN todo_sheet_columns AS col ON col.section = row.section
        WHERE row.section = 'passport' AND NOT col.deleted
          AND regexp_replace(lower(col.name), '[^a-z0-9]', '', 'g') = 'sno'
    """)


def downgrade():
    op.execute("DROP SEQUENCE todo_passport_serial")
