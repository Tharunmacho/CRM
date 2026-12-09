"""Date candidate-level prescreening resumed independently of the last call."""
from alembic import op

revision = "0073_prescreen_reopened_at"
down_revision = "0072_candidate_job_title"
branch_labels = None
depends_on = None


def upgrade():
    op.execute("ALTER TABLE crm_candidates ADD COLUMN IF NOT EXISTS prescreen_reopened_at TIMESTAMPTZ")


def downgrade():
    op.execute("ALTER TABLE crm_candidates DROP COLUMN IF EXISTS prescreen_reopened_at")
