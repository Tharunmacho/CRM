"""Store candidate sectors and identify resumes with Oil & Gas experience."""

from alembic import op
import sqlalchemy as sa

revision = "0085_candidate_sector"
down_revision = "0084_industry_sector_more"
branch_labels = None
depends_on = None

# Keep this backfill stable independently of future classifier changes.
OIL_GAS_EVIDENCE = r"(^|[^a-z0-9])(oil[[:space:]]*(&|and|/)[[:space:]]*gas|oil[ -]?fields?|petroleum|petrochemicals?|refiner(y|ies)|lng|wellheads?|offshore drilling|drilling rigs?|saudi aramco|adnoc|qatarenergy)([^a-z0-9]|$)"


def upgrade():
    op.add_column("crm_candidates", sa.Column("sector", sa.String(60), nullable=True))
    op.get_bind().execute(sa.text("""
        UPDATE crm_candidates SET industry_sector = 'Oil & Gas'
        WHERE industry_sector IS DISTINCT FROM 'Oil & Gas'
          AND COALESCE(field_sources ->> 'industrySector', '') <> 'manual'
          AND concat_ws(' ', ocr_data #>> '{resume,industry}', work_history::text,
                        ocr_data #>> '{resume,experience}', left(resume_text, 100000)) ~* :evidence
    """), {"evidence": OIL_GAS_EVIDENCE})


def downgrade():
    op.drop_column("crm_candidates", "sector")
