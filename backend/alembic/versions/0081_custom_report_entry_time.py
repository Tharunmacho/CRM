"""Custom report entries get an editable "Date & time": `custom_report_rows.entry_at`.

NULL means "when the entry was made" (`created_at`), so there is no backfill: adding a nullable column without a default is
metadata-only on PostgreSQL and stays well inside the deploy health check although every pending migration shares one transaction."""

from alembic import op

revision = "0081_custom_report_entry_time"
down_revision = "0080_candidate_industry_sector"
branch_labels = None
depends_on = None

COMMENT = "Date & time of the entry as its owner set it; NULL means when the entry was made (created_at)."


def upgrade():
    op.execute("ALTER TABLE custom_report_rows ADD COLUMN IF NOT EXISTS entry_at TIMESTAMP WITH TIME ZONE")
    op.execute(f"COMMENT ON COLUMN custom_report_rows.entry_at IS '{COMMENT}'")


def downgrade():
    op.execute("ALTER TABLE custom_report_rows DROP COLUMN IF EXISTS entry_at")
