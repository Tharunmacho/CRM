"""Add the MD's private Priority box and owner-scoped column definitions."""
from alembic import op
import sqlalchemy as sa

revision = "0075_todo_priority"
down_revision = "0074_candidate_intake_origin"
branch_labels = None
depends_on = None

TABLES = ("todo_sheet_rows", "todo_sheet_columns")
REGULAR = "'recruitment','admin','meetings','interviews','receivables','payables'"


def _allow_sections(sections):
    for table in TABLES:
        constraint = f"ck_{table}_section"
        op.drop_constraint(constraint, table, type_="check")
        op.create_check_constraint(constraint, table, f"section IN ({sections})")


def upgrade():
    op.add_column("todo_sheet_columns", sa.Column("owner_id", sa.String(), nullable=True))
    op.create_foreign_key("fk_todo_sheet_columns_owner", "todo_sheet_columns", "auth_users", ["owner_id"], ["id"], ondelete="CASCADE")
    op.create_index("ix_todo_sheet_columns_owner", "todo_sheet_columns", ["owner_id"])
    _allow_sections(f"{REGULAR},'priority'")
    op.create_check_constraint(
        "ck_todo_sheet_columns_priority_owner", "todo_sheet_columns", "(section = 'priority') = (owner_id IS NOT NULL)"
    )


def downgrade():
    bind = op.get_bind()
    if bind.scalar(sa.text("SELECT EXISTS (SELECT 1 FROM todo_sheet_rows WHERE section = 'priority')")) or bind.scalar(sa.text(
        "SELECT EXISTS (SELECT 1 FROM todo_sheet_columns WHERE section = 'priority' "
        "AND (created_by_id IS NOT NULL OR updated_by_id IS NOT NULL))"
    )):
        raise RuntimeError("Priority contains entries or customized columns.")
    op.execute("DELETE FROM todo_sheet_columns WHERE section = 'priority'")
    _allow_sections(REGULAR)
    op.drop_constraint("ck_todo_sheet_columns_priority_owner", "todo_sheet_columns", type_="check")
    op.drop_index("ix_todo_sheet_columns_owner", table_name="todo_sheet_columns")
    op.drop_constraint("fk_todo_sheet_columns_owner", "todo_sheet_columns", type_="foreignkey")
    op.drop_column("todo_sheet_columns", "owner_id")
