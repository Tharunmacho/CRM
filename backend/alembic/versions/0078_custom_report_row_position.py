"""Custom report entries keep a manual order: the owner moves them up and down.

Adding a NOT NULL column with a constant default is metadata-only on PostgreSQL 11+, the backfill is one UPDATE over a small table
(each report's entries numbered 0, 1, 2, ... in the order they were written) and the index is built on that same small table, so the
step stays well inside the deploy health check even though every pending migration shares one transaction."""

from alembic import op
import sqlalchemy as sa

revision = "0078_custom_report_row_position"
down_revision = "0077_custom_display_fields"
branch_labels = None
depends_on = None


def upgrade():
    op.add_column("custom_report_rows", sa.Column(
        "position", sa.Integer(), nullable=False, server_default=sa.text("0"),
        comment="Manual order of the entry inside its report page (0 first).",
    ))
    op.execute(sa.text("""
        UPDATE custom_report_rows AS row SET position = numbered.position
        FROM (
            SELECT id, row_number() OVER (PARTITION BY report_id ORDER BY created_at, id) - 1 AS position
            FROM custom_report_rows
        ) AS numbered
        WHERE row.id = numbered.id AND row.position <> numbered.position
    """))
    op.create_index("ix_custom_report_rows_report_position", "custom_report_rows", ["report_id", "position"])


def downgrade():
    op.drop_index("ix_custom_report_rows_report_position", table_name="custom_report_rows")
    op.drop_column("custom_report_rows", "position")
