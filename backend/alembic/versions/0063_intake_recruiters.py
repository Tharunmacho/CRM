"""Assign connected intake accounts to recruiters."""
import sqlalchemy as sa
from alembic import op

revision = "0063_intake_recruiters"
down_revision = "0062_todo_organiser"
branch_labels = None
depends_on = None


def upgrade():
    for table in ("email_accounts", "whatsapp_channels"):
        if "recruiter_id" not in {c["name"] for c in sa.inspect(op.get_bind()).get_columns(table)}:
            op.add_column(table, sa.Column("recruiter_id", sa.String(36), sa.ForeignKey("auth_users.id", ondelete="SET NULL")))


def downgrade():
    for table in ("email_accounts", "whatsapp_channels"):
        op.drop_column(table, "recruiter_id")
