"""Preserve candidate intake provenance when the Agency field holds a name."""
from alembic import op

revision = "0074_candidate_intake_origin"
down_revision = "0073_prescreen_reopened_at"
branch_labels = None
depends_on = None


def upgrade():
    op.execute("ALTER TABLE crm_candidates ADD COLUMN IF NOT EXISTS intake_origin VARCHAR(255)")


def downgrade():
    op.execute("ALTER TABLE crm_candidates DROP COLUMN IF EXISTS intake_origin")
