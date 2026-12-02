"""Process verified WhatsApp media receipts independently of mailbox polling."""
import logging
import signal
import threading
from concurrent.futures import ThreadPoolExecutor

from sqlalchemy import select, text, update
from sqlalchemy.dialects.postgresql import insert

from app.core.config import get_settings
from app.db.models import WhatsAppChannel, WhatsAppMessage
from app.db.session import SessionLocal, engine
from app.integrations.whatsapp import missing_settings
from app.services.whatsapp_intake import process_message, utcnow
from app.services.whatsapp_chat import dispatch_queued
from app.services.extraction_queue import threads_per_worker


def process_batch(identifiers, *, sessions, settings, stop, process=process_message):
    """Read a bounded batch while the caller holds the cross-process queue lock."""
    if not identifiers or stop.is_set():
        return
    def read(identifier):
        if not stop.is_set():
            try:
                process(identifier, sessions=sessions, settings=settings)
            except Exception as exc:
                logging.error("WhatsApp document processing stopped (%s); receipt retained.", type(exc).__name__)
    with ThreadPoolExecutor(max_workers=min(len(identifiers), threads_per_worker(settings)),
                            thread_name_prefix="whatsapp-read") as pool:
        list(pool.map(read, identifiers))


def outbound_loop(stop, settings):
    """Chat must not wait behind long document extraction jobs."""
    while not stop.is_set():
        try:
            dispatch_queued(sessions=SessionLocal, settings=settings)
        except Exception as exc:
            logging.error("WhatsApp outbox cycle failed (%s); send attempts retained.", type(exc).__name__)
        stop.wait(2)


def main(*, secondary=False, tertiary=False):
    logging.basicConfig(level=logging.INFO)
    stop = threading.Event()
    for name in ("SIGINT", "SIGTERM"):
        signal.signal(getattr(signal, name), lambda *_: stop.set())
    settings = get_settings()
    if secondary and tertiary:
        raise SystemExit("Select one WhatsApp line per worker")
    if secondary:
        from app.core.config import secondary_whatsapp_settings
        settings = secondary_whatsapp_settings(settings)
    elif tertiary:
        from app.core.config import tertiary_whatsapp_settings
        settings = tertiary_whatsapp_settings(settings)
    if not settings or not settings.whatsapp_enabled or missing_settings(settings):
        raise SystemExit("Configure the WhatsApp channel before starting its worker")
    if settings.whatsapp_create_channel_on_start:
        with SessionLocal.begin() as db:
            db.execute(insert(WhatsAppChannel).values(phone_number_id=settings.whatsapp_phone_number_id,
                                                      enabled=True, auto_ingest=True).on_conflict_do_nothing())
    # Every provider call first persists a send claim. Multiple worker processes
    # are safe, and an interrupted HTTP send is recovered as unknown, never sent
    # a second time automatically.
    threading.Thread(target=outbound_loop, args=(stop, settings), name="whatsapp-outbox", daemon=True).start()
    while not stop.is_set():
        try:
            with engine.connect().execution_options(isolation_level="AUTOCOMMIT") as lock:
                if lock.scalar(text("SELECT pg_try_advisory_lock(724681930120)")):
                    try:
                        with SessionLocal() as db:
                            db.execute(update(WhatsAppChannel).where(WhatsAppChannel.phone_number_id == settings.whatsapp_phone_number_id, WhatsAppChannel.enabled.is_(True)).values(worker_seen_at=utcnow()))
                            ids = list(db.scalars(select(WhatsAppMessage.id).join(WhatsAppChannel).where(WhatsAppChannel.enabled.is_(True),
                                WhatsAppChannel.phone_number_id == settings.whatsapp_phone_number_id,
                                WhatsAppMessage.status.in_(["pending", "processing", "retry"]), WhatsAppMessage.next_attempt_at <= utcnow()).order_by(WhatsAppMessage.next_attempt_at).limit(threads_per_worker(settings))))
                            db.commit()
                        process_batch(ids, sessions=SessionLocal, settings=settings, stop=stop)
                    finally: lock.execute(text("SELECT pg_advisory_unlock(724681930120)"))
        except Exception as exc:
            logging.error("WhatsApp worker cycle failed (%s); receipts retained.", type(exc).__name__)
        stop.wait(5)


if __name__ == "__main__":
    import sys
    main(secondary="--secondary" in sys.argv[1:], tertiary="--tertiary" in sys.argv[1:])
