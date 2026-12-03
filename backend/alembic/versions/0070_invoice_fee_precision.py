"""Allow positive service fees within the existing currency column precision."""
from alembic import op

revision = "0070_invoice_fee_precision"
down_revision = "0069_todo_recruitment_columns"
branch_labels = None
depends_on = None


def upgrade():
    op.drop_constraint("ck_candidate_invoice_fee", "crm_candidate_invoices", type_="check")
    op.create_check_constraint("ck_candidate_invoice_fee", "crm_candidate_invoices", "service_fee IS NULL OR service_fee > 0")


def downgrade():
    op.drop_constraint("ck_candidate_invoice_fee", "crm_candidate_invoices", type_="check")
    op.create_check_constraint("ck_candidate_invoice_fee", "crm_candidate_invoices", "service_fee IS NULL OR service_fee BETWEEN 5000 AND 30000")
