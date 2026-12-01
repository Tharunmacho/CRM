"""Add the Daily Management Organizer table (new table only; nothing existing is changed)."""
import sqlalchemy as sa
from alembic import op

revision = "0066_todo_sheet_rows"
down_revision = "0065_retire_candidate_ids"
branch_labels = None
depends_on = None

ACTIVITY_COMMENT = "One of the module's own specific activities (Client requirements, Invoices, ...); empty when not chosen."


def upgrade():
    inspector = sa.inspect(op.get_bind())
    if "todo_sheet_rows" in inspector.get_table_names():
        # a database that already ran an earlier draft of this revision: add only the column that came later
        if "activity" not in {c["name"] for c in inspector.get_columns("todo_sheet_rows")}:
            op.add_column("todo_sheet_rows", sa.Column("activity", sa.String(60), comment=ACTIVITY_COMMENT))
        return
    op.create_table(
        "todo_sheet_rows",
        sa.Column("id", sa.String(36), primary_key=True),
        sa.Column("owner_id", sa.String(36), sa.ForeignKey("auth_users.id", ondelete="CASCADE"), nullable=False),
        sa.Column("work_date", sa.Date(), nullable=False, comment="The agency-time day this line belongs to (where it was first written)."),
        sa.Column("section", sa.String(16), nullable=False),
        sa.Column("activity", sa.String(60), comment=ACTIVITY_COMMENT),
        sa.Column("client", sa.String(300), nullable=False, server_default=sa.text("''"), comment="Client / Vendor."),
        sa.Column("purpose", sa.String(1000), nullable=False, server_default=sa.text("''"), comment="Purpose / Task."),
        sa.Column("contact", sa.String(300), nullable=False, server_default=sa.text("''"), comment="To whom to contact."),
        sa.Column("remarks", sa.Text(), nullable=False, server_default=sa.text("''")),
        sa.Column("status", sa.String(10), nullable=False, server_default=sa.text("'pending'")),
        sa.Column("position", sa.Integer(), nullable=False, server_default=sa.text("0"), comment="Order of the line inside its section and day."),
        sa.Column("created_by_id", sa.String(36), sa.ForeignKey("auth_users.id", ondelete="SET NULL")),
        sa.Column("updated_by_id", sa.String(36), sa.ForeignKey("auth_users.id", ondelete="SET NULL")),
        sa.Column("completed_at", sa.DateTime(timezone=True), comment="When the line was last marked Completed; empty while Pending."),
        sa.Column("completed_by_id", sa.String(36), sa.ForeignKey("auth_users.id", ondelete="SET NULL")),
        sa.Column("created_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False),
        sa.Column("updated_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False),
        sa.CheckConstraint("section IN ('recruitment','admin','meetings','interviews','receivables','payables')", name="ck_todo_sheet_rows_section"),
        sa.CheckConstraint("status IN ('pending','completed')", name="ck_todo_sheet_rows_status"),
        comment="Daily Management Organizer lines: client or vendor, task, contact and remarks per person, day and section, with Pending or Completed.",
    )
    op.create_index("ix_todo_sheet_rows_owner_day", "todo_sheet_rows", ["owner_id", "work_date"])
    op.create_index("ix_todo_sheet_rows_day", "todo_sheet_rows", ["work_date"])


def downgrade():
    op.drop_table("todo_sheet_rows")
