"""Create employee-owned customizable report pages."""

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects.postgresql import JSONB

revision = "0076_custom_reports"
down_revision = "0075_todo_priority"
branch_labels = None
depends_on = None


def upgrade():
    op.create_table(
        "custom_reports",
        sa.Column("id", sa.String(36), primary_key=True),
        sa.Column("owner_id", sa.String(36), sa.ForeignKey("auth_users.id", ondelete="RESTRICT"), nullable=False),
        sa.Column("title", sa.String(120), nullable=False),
        sa.Column("columns", JSONB, server_default=sa.text("'[]'::jsonb"), nullable=False),
        sa.Column("created_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False),
        sa.Column("updated_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False),
        comment="Employee-owned custom report pages with ordered column definitions.",
    )
    op.create_index("ix_custom_reports_owner_id", "custom_reports", ["owner_id"])
    op.create_table(
        "custom_report_rows",
        sa.Column("id", sa.String(36), primary_key=True),
        sa.Column("report_id", sa.String(36), sa.ForeignKey("custom_reports.id", ondelete="CASCADE"), nullable=False),
        sa.Column("cells", JSONB, nullable=False),
        sa.Column("status", sa.String(12), nullable=False),
        sa.Column("created_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False),
        sa.Column("updated_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False),
        sa.CheckConstraint("status IN ('pending', 'completed')", name="ck_custom_report_rows_status"),
        comment="Work entries in custom report pages, with values keyed by stable column IDs.",
    )
    op.create_index("ix_custom_report_rows_report_updated", "custom_report_rows", ["report_id", "updated_at", "id"])


def downgrade():
    if op.get_bind().scalar(sa.text("SELECT EXISTS (SELECT 1 FROM custom_reports)")):
        raise RuntimeError("Custom report pages exist.")
    op.drop_table("custom_report_rows")
    op.drop_table("custom_reports")
