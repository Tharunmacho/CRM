"""To Do sheet lines get their module's specific activity (Client requirements, Invoices, ...): one new nullable column, nothing else changes."""
import sqlalchemy as sa
from alembic import op

revision = "0067_todo_sheet_activity"
down_revision = "0066_todo_sheet_rows"
branch_labels = None
depends_on = None

COMMENT = "One of the module's own specific activities (Client requirements, Invoices, ...); empty when not chosen."


def upgrade():
    inspector = sa.inspect(op.get_bind())
    if "todo_sheet_rows" not in inspector.get_table_names():
        return
    if "activity" not in {column["name"] for column in inspector.get_columns("todo_sheet_rows")}:
        op.add_column("todo_sheet_rows", sa.Column("activity", sa.String(60), comment=COMMENT))


def downgrade():
    inspector = sa.inspect(op.get_bind())
    if "todo_sheet_rows" in inspector.get_table_names() and "activity" in {column["name"] for column in inspector.get_columns("todo_sheet_rows")}:
        op.drop_column("todo_sheet_rows", "activity")
