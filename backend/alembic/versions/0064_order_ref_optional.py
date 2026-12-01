"""Orders no longer get a generated reference: make ``crm_job_orders.ref`` optional.

Non-destructive and idempotent: the column, its values and its unique index stay (old rows keep what they were given, and
nothing reads it any more); only NOT NULL is lifted so a new order is saved without one.  Downgrade gives any order without a
reference a placeholder built from its id, then puts NOT NULL back.
"""
import sqlalchemy as sa
from alembic import op

revision = "0064_order_ref_optional"
down_revision = "0063_intake_recruiters"
branch_labels = None
depends_on = None


def _nullable() -> bool:
    columns = {c["name"]: c for c in sa.inspect(op.get_bind()).get_columns("crm_job_orders")}
    return bool(columns["ref"]["nullable"])


def upgrade():
    if not _nullable():
        op.alter_column("crm_job_orders", "ref", existing_type=sa.String(40), nullable=True)


def downgrade():
    if _nullable():
        op.execute("UPDATE crm_job_orders SET ref = 'ORD-' || substr(replace(id, '-', ''), 1, 30) WHERE ref IS NULL")
        op.alter_column("crm_job_orders", "ref", existing_type=sa.String(40), nullable=False)
