"""Each person keeps ONE Custom report sheet: `custom_reports.is_primary` marks it, the person's other pages become earlier, read-only pages.

Backfill: per owner, the most recently updated page becomes the primary sheet. The boolean with a constant default is metadata-only on
PostgreSQL 11+, the UPDATE and the partial unique index touch one small table, so the step stays well inside the deploy health check
although every pending migration shares one transaction."""

from alembic import op
import sqlalchemy as sa

revision = "0079_custom_report_primary_sheet"
down_revision = "0078_custom_report_row_position"
branch_labels = None
depends_on = None


def upgrade():
    op.add_column("custom_reports", sa.Column(
        "is_primary", sa.Boolean(), nullable=False, server_default=sa.text("false"),
        comment="The person's one Custom report sheet (at most one per owner); the others are earlier, read-only pages.",
    ))
    op.execute(sa.text("""
        UPDATE custom_reports AS page SET is_primary = true
        FROM (
            SELECT DISTINCT ON (owner_id) id FROM custom_reports ORDER BY owner_id, updated_at DESC, id
        ) AS latest
        WHERE page.id = latest.id
    """))
    op.create_index("uq_custom_reports_owner_primary", "custom_reports", ["owner_id"], unique=True, postgresql_where=sa.text("is_primary"))


def downgrade():
    op.drop_index("uq_custom_reports_owner_primary", table_name="custom_reports")
    op.drop_column("custom_reports", "is_primary")
