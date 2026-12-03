"""Allow an explicitly requested revision of an issued invoice."""
from alembic import op

revision = "0071_issued_invoice_revision"
down_revision = "0070_invoice_fee_precision"
branch_labels = None
depends_on = None


def upgrade():
    op.execute("""CREATE OR REPLACE FUNCTION crm_keep_issued_invoice() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
          IF OLD.status IS DISTINCT FROM 'issued' THEN
            RETURN NEW;
          END IF;
          IF NEW.number IS DISTINCT FROM OLD.number OR NEW.issued_at IS DISTINCT FROM OLD.issued_at
             OR NEW.status IS DISTINCT FROM OLD.status THEN
            RAISE EXCEPTION 'Issued invoice number, status and issue time cannot be changed';
          END IF;

          -- Preserve ON DELETE SET NULL for an attachment removed independently.
          IF NEW.service_fee IS DISTINCT FROM OLD.service_fee OR NEW.snapshot IS DISTINCT FROM OLD.snapshot
             OR (NEW.attachment_id IS NOT NULL AND NEW.attachment_id IS DISTINCT FROM OLD.attachment_id) THEN
            IF current_setting('crm.invoice_revision', true) IS DISTINCT FROM 'on'
               OR NEW.lock_version::bigint IS DISTINCT FROM OLD.lock_version::bigint + 1
               OR NEW.attachment_id IS NULL OR NEW.attachment_id IS NOT DISTINCT FROM OLD.attachment_id
               OR NOT EXISTS (
                 SELECT 1 FROM document_attachments replacement
                 WHERE replacement.id = NEW.attachment_id AND replacement.entity_type = 'application'
                   AND replacement.entity_id = OLD.application_id AND replacement.slot = 'invoice'
                   AND replacement.deleted_at IS NULL
                   AND replacement.version > COALESCE((
                     SELECT previous.version FROM document_attachments previous WHERE previous.id = OLD.attachment_id
                   ), 0)
               ) THEN
              RAISE EXCEPTION 'Issued invoice revision requires a new version and a replacement invoice attachment';
            END IF;
          END IF;
          RETURN NEW;
        END $$""")


def downgrade():
    op.execute("""CREATE OR REPLACE FUNCTION crm_keep_issued_invoice() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
          IF OLD.status = 'issued' AND (NEW.service_fee IS DISTINCT FROM OLD.service_fee OR
             NEW.snapshot IS DISTINCT FROM OLD.snapshot OR NEW.number IS DISTINCT FROM OLD.number OR
             NEW.issued_at IS DISTINCT FROM OLD.issued_at OR NEW.status IS DISTINCT FROM OLD.status) THEN
            RAISE EXCEPTION 'Issued invoice amounts, number and snapshot cannot be changed';
          END IF;
          RETURN NEW;
        END $$""")
