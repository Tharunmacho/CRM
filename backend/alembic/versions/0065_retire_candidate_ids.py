"""Stop generating candidate IDs: only the Traveller number is shown, and it is no longer stored.

The agency wants no generated ID except the Traveller number on the Travelled screen.  So:

* ``crm_candidates.care_id`` (the Data Bank ID, ``CI-078``): the BEFORE INSERT trigger ``crm_candidates_assign_care_id`` that numbered
  every new candidate is dropped, so a new candidate has no Data Bank ID.  The column, its unique index, its format check, the
  immutability trigger, the counter table ``crm_candidate_id_counters`` and every existing value stay exactly as they are
  (nothing is deleted, no column is dropped); no screen or export reads it any more.  The trigger FUNCTION ``crm_assign_care_id`` is kept
  so the downgrade can put the trigger back.
* ``crm_candidates.traveller_id`` and ``crm_traveller_id_counters``: kept, but nothing writes them any more.  The Traveller number is the
  candidate's rank by date of travel, worked out when the Travelled list is read (``app.services.traveller_id``), so it is always
  ``CI 01`` .. ``CI N`` for N travelled candidates.  Existing values are only a tie-break between two people with the same travel date.
* ``crm_candidates.ref`` (``CND-...``) stays NOT NULL and unique as the internal key; new rows get an opaque random key, and no
  sequence is used any more (``crm_candidate_reference_seq`` stays in the database, unused).

Idempotent (``DROP TRIGGER IF EXISTS``).  Downgrade puts the numbering trigger back when its function exists.
"""
from alembic import op

revision = "0065_retire_candidate_ids"
down_revision = "0064_order_ref_optional"
branch_labels = None
depends_on = None


def upgrade():
    op.execute("DROP TRIGGER IF EXISTS crm_candidates_assign_care_id ON crm_candidates")
    op.execute("COMMENT ON COLUMN crm_candidates.care_id IS 'RETIRED: the Data Bank ID (CI-001 ...) is no longer generated or shown; old values are kept as they were.'")
    op.execute("COMMENT ON COLUMN crm_candidates.traveller_id IS 'LEGACY: no longer written. The Traveller number (CI 01 .. CI N) is the rank by date of travel, worked out when the Travelled list is read; this value is only a tie-break between equal travel dates.'")
    op.execute("COMMENT ON COLUMN crm_candidates.ref IS 'Internal key of the row (never shown). New rows get an opaque random key.'")


def downgrade():
    op.execute("""
        DO $$
        BEGIN
            IF EXISTS (SELECT 1 FROM pg_proc WHERE proname = 'crm_assign_care_id') THEN
                DROP TRIGGER IF EXISTS crm_candidates_assign_care_id ON crm_candidates;
                CREATE TRIGGER crm_candidates_assign_care_id BEFORE INSERT ON crm_candidates
                    FOR EACH ROW EXECUTE FUNCTION crm_assign_care_id();
            END IF;
        END $$
    """)
