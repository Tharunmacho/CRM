"""To Do boxes get columns the Admin/MD defines (todo_sheet_columns) and lines get a JSON 'cells' value per column.

Additive only: the fixed columns of todo_sheet_rows (activity, client, purpose, contact, remarks) stay untouched, so every line written before
this revision is kept exactly as it was; the screen lists such lines read-only under 'Earlier entries'. Running it twice changes nothing.
"""
import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision = "0068_todo_sheet_columns"
down_revision = "0067_todo_sheet_activity"
branch_labels = None
depends_on = None

JSON = sa.JSON().with_variant(postgresql.JSONB(), "postgresql")


def upgrade():
    inspector = sa.inspect(op.get_bind())
    tables = set(inspector.get_table_names())
    if "todo_sheet_columns" not in tables:
        op.create_table(
            "todo_sheet_columns",
            sa.Column("id", sa.String(36), primary_key=True),
            sa.Column("section", sa.String(16), nullable=False),
            sa.Column("name", sa.String(80), nullable=False),
            sa.Column("kind", sa.String(10), nullable=False, server_default=sa.text("'text'")),
            sa.Column("options", JSON, comment="The choices of a dropdown column, in order."),
            sa.Column("position", sa.Integer(), nullable=False, server_default=sa.text("0")),
            sa.Column("deleted", sa.Boolean(), nullable=False, server_default=sa.text("false"), comment="Hidden from the sheet; the cell values stay on the lines."),
            sa.Column("created_by_id", sa.String(36), sa.ForeignKey("auth_users.id", ondelete="SET NULL")),
            sa.Column("updated_by_id", sa.String(36), sa.ForeignKey("auth_users.id", ondelete="SET NULL")),
            sa.Column("created_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False),
            sa.Column("updated_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False),
            sa.CheckConstraint("section IN ('recruitment','admin','meetings','interviews','receivables','payables')", name="ck_todo_sheet_columns_section"),
            sa.CheckConstraint("kind IN ('text','longtext','dropdown','date','number')", name="ck_todo_sheet_columns_kind"),
            comment="Columns of the six To Do boxes, created, renamed, reordered and deleted by the Admin/MD.",
        )
        op.create_index("ix_todo_sheet_columns_section", "todo_sheet_columns", ["section", "position"])
    if "todo_sheet_rows" in tables and "cells" not in {c["name"] for c in inspector.get_columns("todo_sheet_rows")}:
        op.add_column("todo_sheet_rows", sa.Column("cells", JSON, comment="The values of the section's own columns, keyed by todo_sheet_columns.id (text; a deleted column's values stay here, hidden)."))


def downgrade():
    inspector = sa.inspect(op.get_bind())
    tables = set(inspector.get_table_names())
    if "todo_sheet_rows" in tables and "cells" in {c["name"] for c in inspector.get_columns("todo_sheet_rows")}:
        op.drop_column("todo_sheet_rows", "cells")
    if "todo_sheet_columns" in tables:
        op.drop_table("todo_sheet_columns")
