from functools import lru_cache
import os
from pathlib import Path

from pydantic import Field, field_validator, model_validator
from pydantic_settings import BaseSettings, SettingsConfigDict

from app.core.cpus import available_cpus, default_page_workers


BACKEND_ROOT = Path(__file__).resolve().parents[2]


class Settings(BaseSettings):
    """
    Configuration comes from the environment. In Dokploy these are set on the service;
    locally they come from backend/.env, independent of the working directory.
    get_settings() can select a separate file through CRM_ENV_FILE for an isolated
    process, without merging the default file into that configuration.
    """

    model_config = SettingsConfigDict(env_file=BACKEND_ROOT / ".env", extra="ignore")

    # postgresql+psycopg://user:password@host:5432/care_india
    database_url: str = "postgresql+psycopg://postgres:postgres@localhost:5432/care_india"

    # The agency's timezone decides what "today" and "end of day" mean for the
    # 48-hour SLA, the daily-remark check and the escalation scan.
    agency_timezone: str = "Asia/Kolkata"

    whatsapp_enabled: bool = False
    whatsapp_create_channel_on_start: bool = False
    whatsapp_phone_number_id: str | None = None
    whatsapp_business_account_id: str | None = None
    # A supported Graph API version, format vN.N. Override it when your Meta app needs another; an invalid value keeps WhatsApp off (missing_settings).
    whatsapp_graph_version: str | None = "v24.0"
    whatsapp_access_token: str | None = Field(default=None, repr=False)
    whatsapp_app_secret: str | None = Field(default=None, repr=False)
    whatsapp_verify_token: str | None = Field(default=None, repr=False)
    # The same handshake token under the name the webhook-override setup uses (WA_VERIFY_TOKEN). When it is set it is the one used.
    wa_verify_token: str | None = Field(default=None, repr=False)

    whatsapp_secondary_phone_number_id: str | None = None
    whatsapp_secondary_business_account_id: str | None = None
    whatsapp_secondary_access_token: str | None = Field(default=None, repr=False)
    whatsapp_secondary_app_secret: str | None = Field(default=None, repr=False)
    whatsapp_secondary_verify_token: str | None = Field(default=None, repr=False)

    whatsapp_tertiary_phone_number_id: str | None = None
    whatsapp_tertiary_business_account_id: str | None = None
    whatsapp_tertiary_access_token: str | None = Field(default=None, repr=False)
    whatsapp_tertiary_app_secret: str | None = Field(default=None, repr=False)
    whatsapp_tertiary_verify_token: str | None = Field(default=None, repr=False)

    # Optional S3-compatible storage; existing local keys remain readable.
    storage_backend: str = "local"
    s3_bucket: str | None = None
    s3_region: str = "us-east-1"
    s3_endpoint_url: str | None = None
    s3_access_key_id: str | None = Field(default=None, repr=False)
    s3_secret_access_key: str | None = Field(default=None, repr=False)
    s3_prefix: str = "crm"
    # Soft limit for the bucket above, in GB. Blank: no limit. When the stored files reach it, new uploads go to the
    # first extra bucket below that still has room; existing files stay where they are and keep opening.
    s3_capacity_gb: float | None = None
    # More buckets for when the first fills up, as a JSON list, each on any S3-compatible provider:
    # [{"bucket": "crm-docs-2", "endpoint": "https://<account>.r2.cloudflarestorage.com", "region": "auto",
    #   "accessKeyId": "...", "secretAccessKey": "...", "prefix": "crm", "capacityGb": 500}]
    # Add one at the end of the list (and redeploy) whenever more room is needed; never remove one that holds files.
    s3_extra_targets: str | None = Field(default=None, repr=False)
    # The main bucket's storage server runs on this same machine (true for the self-hosted one): it also counts as full once
    # the machine's disk is SERVER_DISK_FULL_PERCENT full, whatever its own limit says, so the disk can never fill up.
    s3_shares_server_disk: bool = False
    server_disk_full_percent: float = 90.0

    # Where the built SPA lives inside the image.
    static_dir: str = str(BACKEND_ROOT / "static")

    # Uploaded files. Must be a mounted volume in production, or every redeploy
    # discards the passport scans and receipts.
    storage_dir: str = str(BACKEND_ROOT / "data" / "uploads")

    cors_origins: str = "http://localhost:5173"

    # Development convenience: when the database only lacks newer migrations, apply them
    # when the backend starts instead of refusing to start. Leave off for any database a
    # deployed copy of the CRM also uses, because a migrated schema is newer than that
    # copy and it will report "update required" until it is redeployed.
    crm_auto_migrate: bool = False

    # Where signed-in users reach the CRM, used only to send browsers back after a
    # mailbox OAuth consent. Blank keeps the redirect on the API's own origin, which is
    # correct in production where one service serves both the API and the SPA.
    app_base_url: str = ""

    # Optional Redis connection. Blank leaves Redis disabled; credentials stay
    # out of Settings repr and are never included in the health response.
    redis_url: str | None = Field(default=None, repr=False)

    # Names this installation in the shared queue tables. Blank: the host name plus a hash of the storage location
    # (services/instance_guard.py). Set it when two installations share one database but keep their files apart.
    instance_name: str | None = None

    # Veris OCR, which reads resumes and passports on the add-candidate form. Left
    # unset, the form is simply filled by hand. Same names the veriis SDK reads.
    veris_ocr_base_url: str | None = None
    veris_ocr_api_key: str | None = None

    # Local inspection always runs before a specialist Veris extraction.
    # A blank command discovers Tesseract from PATH or its usual Windows location.
    tesseract_cmd: str | None = None
    # Tesseract language packs, joined with "+", used to read EVERY page. Keep it English: an Indic pack makes Tesseract
    # invent Tamil/Hindi glyphs on photos, stamps and textured pages (measured: 81 junk lines instead of 1 on a visa
    # page) and slows those pages down, with no gain on English text.
    ocr_languages: str = "eng"
    # Indian ID cards are bilingual (English plus the state language) and the English-only model reads that script as
    # nonsense Latin letters, which breaks name extraction. Pages recognised as Aadhaar are therefore read once more with
    # these packs (Tamil is the main market). Add hin, mal, kan or tel only when those cards turn up: each extra pack
    # makes that one re-read 2x-8x slower. A pack that is not installed is dropped with one warning, so a machine
    # without it still reads English. Blank: no second read.
    ocr_aadhaar_languages: str = "eng+tam"
    # Pages that read badly in English (low confidence, few recognised words) and are still unclassified are looked at once
    # more: a few of their garbled lines are read with all of these packs, and when most of the confident characters belong to
    # one script the whole page is read again with that pack plus English and kept if clearly better (see
    # app/integrations/ocr/script_pass.py). Pages that read fine never pay for it. Codes separated by spaces; blank turns the
    # pass off; a pack that is not installed is dropped with one warning. Install them with scripts/install_ocr_languages.py.
    ocr_script_languages: str = "ara tam tel hin mal"
    # A folder holding the traineddata files (eng, osd and the extra languages together: Tesseract reads one folder only).
    # It lets the languages be installed without admin rights; see scripts/install_ocr_languages.py. Used when it has
    # more of the wanted languages than the system install. Blank: the system install only.
    ocr_tessdata_dir: str = str(BACKEND_ROOT / "data" / "tessdata")
    ocr_max_pages: int = Field(default=300, ge=1, le=1000)
    ocr_page_timeout_seconds: float = Field(default=20.0, ge=1, le=120)
    ocr_document_timeout_seconds: float = Field(default=600.0, ge=10, le=1800)
    # Pages read at the same time by the local OCR (one Tesseract process per page).
    ocr_page_workers: int = Field(default_factory=default_page_workers, ge=1, le=32)
    # Page sorting of a long scan (services/page_sort.py). A file's pages are read in units of SORT_UNIT_PAGES pages and every
    # finished unit is saved in the job at once, so a long file continues across worker passes instead of being cut off by one
    # time window, and a crash loses at most the unit being read. Several files are sorted side by side (the worker's
    # EXTRACTION_CONCURRENCY threads, and more worker containers/replicas: they share only the database).
    # Units read at the same time inside ONE file's pass (default: OCR_PAGE_WORKERS). Each unit is one OCR run of its pages.
    sort_page_workers: int = Field(default_factory=default_page_workers, ge=1, le=16)
    sort_unit_pages: int = Field(default=4, ge=1, le=16)
    # After this long one pass hands the file back to the queue (no attempt is counted) so another file, or another worker, can
    # take its turn; the file continues from the pages already saved.
    sort_slice_seconds: float = Field(default=120.0, ge=10, le=1800)
    # Seconds of page reading one file may take in all its passes together (a file that needs more has its last pages marked
    # "ran out of time", never silently dropped) and how many times one page is read again after a time-out or a crash.
    sort_total_seconds: float = Field(default=900.0, ge=30, le=7200)
    sort_page_attempts: int = Field(default=3, ge=1, le=6)
    # Files with at least this many pages that need OCR use the resumable page-by-page sorting in the reading job; shorter ones are
    # read in one go (and their first settled pages are sent to Veris early). 2 = every combined file.
    sort_resumable_min_pages: int = Field(default=10, ge=2, le=200)
    # The most pages a stored/uploaded combined file may have to be sorted at all (the Import screen's own in-request sort keeps 40).
    sort_max_pages: int = Field(default=120, ge=2, le=300)
    # The Import screen sorts a file in its own request for at most this long; a file that needs more is stored whole and handed to the
    # reading worker (which sorts it page by page, with live progress) instead of being cut off.
    import_sort_seconds: float = Field(default=75.0, ge=10, le=600)
    # How long a worker keeps checking an accepted Veris job before it hands the slot back
    # and revisits the job later (a hand-back costs a release, a retry delay and a re-claim, each a database round
    # trip). 60 s lets a job of 20-45 s finish within the same visit. Zero keeps the single-poll behaviour.
    ocr_provider_wait_seconds: float = Field(default=60.0, ge=0, le=120)
    # Veris jobs in flight at once for ONE document (its résumé, passport, Aadhaar and the chunks of a long file are
    # all sent side by side, so a file takes about as long as its slowest job). The reading queue runs several
    # documents at once as well, so the most Veris sees from one worker is this value x EXTRACTION_CONCURRENCY. Lower it
    # (1 sends one kind at a time, in the order résumé, passport, Aadhaar) if the Veris account has a concurrent-job
    # or per-minute request limit; a 429 is retried with the same key, never lost.
    veris_parallel_jobs: int = Field(default=4, ge=1, le=16)
    # The pages of one passport are sent one page per job, strongest first, one after the other, so a further scan of
    # the data page is not paid for once the first gave the details. True sends them all at once (faster, may pay for a scan
    # that was not needed).
    veris_passport_pages_parallel: bool = False
    # A passport of several pages is sent one page per job (the reader fails on heavy multi-page passport PDFs), the
    # strongest page first; once a page gave the number, birth date and name, a further scan of the data page is skipped.
    veris_passport_one_page: bool = True
    # ... except a passport of up to this many pages (the data page and the back page), which is ONE job: each page alone gives only
    # part of the fields. A pair above veris_passport_job_max_bytes (or one the reader refuses as too heavy) goes page by page.
    veris_passport_together_pages: int = Field(default=2, ge=0, le=4)
    veris_passport_job_max_bytes: int = Field(default=2_500_000, ge=100_000)
    # A job file (after the local preparation, see integrations/ocr/payload.py) above this many bytes is split page by page
    # before it is sent. Pictures are re-encoded when a file is above veris_prepare_target_bytes.
    veris_job_max_bytes: int = Field(default=8_000_000, ge=100_000)
    veris_prepare_target_bytes: int = Field(default=3_000_000, ge=100_000)
    # A document with more pages than this is split into jobs of this many pages ...
    veris_chunk_pages: int = Field(default=20, ge=2, le=200)
    # ... and a single resume repeats this many pages between neighbouring chunks, so a job
    # or an education entry that straddles a boundary is read whole by at least one chunk.
    veris_chunk_overlap_pages: int = Field(default=1, ge=0, le=3)
    # Veris fields that have no place on the candidate or the form are always listed for a person
    # to read (Unmapped). True also sends the extraction to review for them, not only for
    # pages not sent, chunk conflicts, rows beyond the form's capacity or fields this app has never seen.
    veris_unmapped_needs_review: bool = False
    # Send the pages that the quick first look has already settled to Veris while the rest are still being read.
    veris_early_dispatch: bool = True

    # Reading queue. Every uploaded or emailed document is a durable job; workers claim jobs one by one
    # (FOR UPDATE SKIP LOCKED plus a lease) and read them side by side.
    # Threads inside one worker process (default 8). Parallelism comes from threads, not processes: a reading is mostly
    # waiting on the document reader, and each extra process costs memory plus its own polling against the database.
    extraction_concurrency: int = Field(default=8, ge=1, le=16)
    # Worker processes the supervisor starts for the upload queue (and for the e-mail queue). One is enough for the
    # default 8 side-by-side readings; raise it (up to 4) only when the machine has the memory and cores for it.
    extraction_workers: int = Field(default=1, ge=1, le=4)
    # Hard cap on documents read at once by all the worker processes of one queue together
    # (workers x threads). A larger product is scaled down per process so the machine and the
    # document reader are never flooded; 12 CPU-bound readings per queue is already a lot.
    extraction_max_parallel: int = Field(default=16, ge=1, le=32)
    # A claimed job is re-claimed by another worker when its lease runs out without a heartbeat.
    extraction_lease_seconds: int = Field(default=180, ge=30, le=3600)
    # SIGTERM: how long running jobs may finish before their claims are released.
    extraction_shutdown_seconds: int = Field(default=30, ge=0, le=600)

    # Incoming mail only. Credentials remain in the environment, never API output.
    email_ingestion_enabled: bool = False
    email_poll_seconds: int = Field(default=120, ge=30, le=3600)
    imap_server: str | None = None
    imap_port: int = Field(default=993, ge=1, le=65535)
    imap_username: str | None = None
    imap_password: str | None = Field(default=None, repr=False)
    imap_use_ssl: bool = True
    imap_folder: str = "INBOX"
    # Optional multiple accounts using the same keys as the single IMAP settings.
    email_accounts_json: str | None = Field(default=None, repr=False)
    # OAuth encryption uses a persistent Fernet key. Tokens never leave the server.
    mail_token_encryption_key: str | None = Field(default=None, repr=False)
    gmail_client_id: str | None = None
    gmail_client_secret: str | None = Field(default=None, repr=False)
    gmail_redirect_uri: str | None = None
    microsoft_client_id: str | None = None
    microsoft_client_secret: str | None = Field(default=None, repr=False)
    microsoft_redirect_uri: str | None = None
    microsoft_tenant: str = "common"
    smtp_server: str | None = None
    smtp_port: int = Field(default=587, ge=1, le=65535)
    smtp_use_ssl: bool = False

    @field_validator("whatsapp_graph_version", mode="before")
    @classmethod
    def _blank_graph_version_is_the_default(cls, v):
        """`WHATSAPP_GRAPH_VERSION=` (a compose pass-through or a template line left empty) means "not chosen": use the default, not an empty string."""
        return "v24.0" if v is None or (isinstance(v, str) and not v.strip()) else v

    @model_validator(mode="after")
    def _wa_verify_token_is_the_verify_token(self):
        """`WA_VERIFY_TOKEN` is `WHATSAPP_VERIFY_TOKEN` under another name; a blank one (a compose pass-through) leaves the other in place."""
        if self.wa_verify_token and self.wa_verify_token.strip():
            self.whatsapp_verify_token = self.wa_verify_token
        return self

    @field_validator("database_url")
    @classmethod
    def _use_psycopg3(cls, v: str) -> str:
        """
        Hosting dashboards hand out `postgresql://` (and sometimes the older
        `postgres://`). SQLAlchemy reads both as a request for psycopg2, which this
        image does not carry — only psycopg3. Normalise rather than make whoever sets
        the variable remember a driver suffix.
        """
        if v.startswith("postgres://"):
            v = "postgresql://" + v[len("postgres://") :]
        if v.startswith("postgresql://"):
            v = "postgresql+psycopg://" + v[len("postgresql://") :]
        return v

    @property
    def cors_origin_list(self) -> list[str]:
        return [o.strip() for o in self.cors_origins.split(",") if o.strip()]


@lru_cache
def get_settings() -> Settings:
    override = os.environ.get("CRM_ENV_FILE")
    if override is None:
        return Settings()
    if not override.strip() or not Path(override).is_file():
        raise ValueError("CRM_ENV_FILE must name an existing environment file.")
    return Settings(_env_file=Path(override))

def secondary_whatsapp_settings(base):
    return _additional_whatsapp_settings(base, "secondary")


def tertiary_whatsapp_settings(base):
    profile = _additional_whatsapp_settings(base, "tertiary")
    if profile and profile.whatsapp_phone_number_id == getattr(base, "whatsapp_secondary_phone_number_id", None):
        return None
    return profile


def _additional_whatsapp_settings(base, line):
    prefix = f"whatsapp_{line}_"
    phone = getattr(base, prefix + "phone_number_id", None)
    if not phone or phone == base.whatsapp_phone_number_id:
        return None
    fields = ("phone_number_id", "business_account_id", "access_token", "app_secret", "verify_token")
    values = {"whatsapp_" + key: getattr(base, prefix + key) for key in fields}
    if not all(values.values()):
        return None
    return base.model_copy(update=values)


def whatsapp_settings_for_phone(base, phone_id):
    if base is None or base.whatsapp_phone_number_id == phone_id:
        return base
    for resolve in (secondary_whatsapp_settings, tertiary_whatsapp_settings):
        profile = resolve(base)
        if profile and profile.whatsapp_phone_number_id == phone_id:
            return profile
    return base
