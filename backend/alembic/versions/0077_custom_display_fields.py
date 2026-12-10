"""Save which built-in fields each custom report displays."""

from alembic import op
import sqlalchemy as sa
from sqlalchemy.dialects.postgresql import JSONB

revision = "0077_custom_display_fields"
down_revision = "0076_custom_reports"
branch_labels = None
depends_on = None


def upgrade():
    op.add_column("custom_reports", sa.Column("display_fields", JSONB, nullable=False, server_default=sa.text("'[]'::jsonb")))


def downgrade():
    op.drop_column("custom_reports", "display_fields")
