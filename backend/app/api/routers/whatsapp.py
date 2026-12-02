"""WhatsApp inbox, verified receipt webhook and explicit review/retry actions."""
import hmac
import json
import logging
from datetime import datetime, timezone

from fastapi import APIRouter, Depends, HTTPException, Query, Request
from fastapi.responses import PlainTextResponse
from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy import func, or_, select
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session, load_only
from starlette.concurrency import run_in_threadpool

from app.api.routers.candidates import lock_assignment_cursor
from app.core.config import get_settings, secondary_whatsapp_settings, tertiary_whatsapp_settings
from app.core.deps import current_user, require_role, require_admin_level
from app.db.models import AuditEntry, Candidate, Role, User, WhatsAppChannel, WhatsAppIgnoredNumber, WhatsAppMessage
from app.db.session import get_db
from app.integrations.whatsapp import missing_settings, verify_signature
from app.services.document_extraction import request_extraction_retry
from app.services.document_storage import file_response
from app.services.whatsapp_ignore import key_of
from app.services.whatsapp_intake import attach_original, receive_payload
from app.services.whatsapp_chat import clean_text, payload_dict, payload_list, record_inbound_payload, reconcile_payload
from app.services.parallel_reads import parallel_reads
from app.services.response_cache import cached, scope_of
from app.core.roles import is_admin_level

log = logging.getLogger(__name__)
MAX_WEBHOOK_BYTES = 4 * 1024 * 1024
router = APIRouter(prefix="/api/whatsapp", tags=["WhatsApp"])
# The Meta app's default callback belongs to another CRM, so this CRM's WABA carries a webhook override
# (POST /<WABA_ID>/subscribed_apps with override_callback_uri) pointing at the bare https://bot.<domain>/webhook.
# It is the same verified callback as /api/whatsapp/webhook (the routes are added below).
callback_router = APIRouter(tags=["WhatsApp"])
admin = require_admin_level()


def receive_chat_payload(db, payload, settings):
    count = receive_payload(db, payload, settings) if settings.whatsapp_enabled else 0
    if settings.whatsapp_enabled: record_inbound_payload(db, payload, settings)
    reconcile_payload(db, payload, settings)
    db.commit()
    return count


@router.get("/webhook", response_class=PlainTextResponse)
def verify(mode: str = Query(alias="hub.mode"), token: str = Query(alias="hub.verify_token"), challenge: str = Query(alias="hub.challenge")):
    settings = get_settings()
    return verify_challenge(settings, mode, token, challenge)


@router.get("/secondary/webhook", response_class=PlainTextResponse)
def verify_secondary(mode: str = Query(alias="hub.mode"), token: str = Query(alias="hub.verify_token"), challenge: str = Query(alias="hub.challenge")):
    return verify_challenge(secondary_profile(), mode, token, challenge)


def secondary_profile():
    settings = secondary_whatsapp_settings(get_settings())
    if not settings:
        raise HTTPException(503, "Second WhatsApp line is not configured")
    return settings


@router.get("/tertiary/webhook", response_class=PlainTextResponse)
def verify_tertiary(mode: str = Query(alias="hub.mode"), token: str = Query(alias="hub.verify_token"), challenge: str = Query(alias="hub.challenge")):
    return verify_challenge(tertiary_profile(), mode, token, challenge)


def tertiary_profile():
    settings = tertiary_whatsapp_settings(get_settings())
    if not settings:
        raise HTTPException(503, "Third WhatsApp line is not configured")
    return settings


def verify_challenge(settings, mode, token, challenge):
    if not settings.whatsapp_enabled or not settings.whatsapp_verify_token or mode != "subscribe" or not hmac.compare_digest(token.encode(), settings.whatsapp_verify_token.encode()):
        raise HTTPException(403, "Webhook verification failed")
    return challenge


@router.post("/webhook")
async def webhook(request: Request, db: Session = Depends(get_db)):
    settings = get_settings()
    return await receive_webhook(request, db, settings, secondary_whatsapp_settings(settings), tertiary_whatsapp_settings(settings))


callback_router.add_api_route("/webhook", verify, methods=["GET"], response_class=PlainTextResponse)
callback_router.add_api_route("/webhook", webhook, methods=["POST"])


@router.post("/secondary/webhook")
async def secondary_webhook(request: Request, db: Session = Depends(get_db)):
    return await receive_webhook(request, db, secondary_profile())


@router.post("/tertiary/webhook")
async def tertiary_webhook(request: Request, db: Session = Depends(get_db)):
    return await receive_webhook(request, db, tertiary_profile())


async def receive_webhook(request, db, settings, *additional_profiles):
    # Previously accepted sends must still reconcile after intake/sending is
    # disabled. A signature secret and configured phone are sufficient here.
    if not settings.whatsapp_phone_number_id or not settings.whatsapp_app_secret:
        raise HTTPException(503, "WhatsApp is not set up on the server yet")
    # Meta sends up to about 3 MB per call (delivery statuses are batched), so the cap is 4 MiB. An oversize call is refused from its
    # declared length before anything is read.
    declared = request.headers.get("content-length", "")
    if declared.isdigit() and int(declared) > MAX_WEBHOOK_BYTES:
        raise HTTPException(413, "Webhook payload is too large")
    body = bytearray()
    async for chunk in request.stream():
        body.extend(chunk)
        if len(body) > MAX_WEBHOOK_BYTES:
            raise HTTPException(413, "Webhook payload is too large")
    if not verify_signature(body, request.headers.get("X-Hub-Signature-256"), settings.whatsapp_app_secret):
        # A delivery from another Meta app (its own secret) is refused here; the ids it claims are unverified but name the number concerned.
        try:
            claimed = describe_changes(json.loads(body))
        except (ValueError, TypeError, AttributeError):
            claimed = "unreadable body"
        log.warning("WhatsApp webhook: refused a delivery with an invalid signature (%s): is it signed by another Meta app?", claimed)
        raise HTTPException(401, "Webhook signature is invalid")
    try:
        payload = json.loads(body)
        if not isinstance(payload, dict):
            raise ValueError()
        if payload.get("object") != "whatsapp_business_account":
            return {"received": 0}   # a signed event for another product is acknowledged, never retried
        profiles = [settings]
        # Meta signs a batch for the app. A second number belonging to that same
        # app can use the common callback, including in a mixed-number batch.
        for profile in additional_profiles:
            if profile and hmac.compare_digest(settings.whatsapp_app_secret, profile.whatsapp_app_secret):
                profiles.append(profile)
        log_foreign_changes(payload, profiles)
        count = 0
        for profile in profiles:
            count += await run_in_threadpool(receive_chat_payload, db, payload, profile)
    except (ValueError, TypeError, AttributeError, OverflowError, OSError):
        db.rollback()
        raise HTTPException(400, "Webhook payload is invalid") from None
    log.info("WhatsApp webhook: accepted a delivery (%s); %d new message(s) stored.", describe_changes(payload), count)
    return {"received": count}


def payload_changes(payload):
    """(WABA id, phone number ID, field) of each change in a delivery, read defensively: an odd shape yields empty strings, never an error."""
    for entry in payload_list(payload_dict(payload).get("entry")):
        entry = payload_dict(entry)
        account = clean_text(entry.get("id"), 40)
        for change in payload_list(entry.get("changes")):
            change = payload_dict(change)
            phone = clean_text(payload_dict(payload_dict(change.get("value")).get("metadata")).get("phone_number_id"), 40)
            yield account, phone, clean_text(change.get("field"), 60)


def describe_changes(payload):
    return "; ".join(f"WABA {account or 'unknown'}, phone number ID {phone or 'none'}, field {field or 'unknown'}"
                     for account, phone, field in payload_changes(payload)) or "no changes"


def log_foreign_changes(payload, profiles):
    """Log, by ids only, each change for a number none of `profiles` owns; receive_chat_payload skips it and the delivery is still answered 200.

    With the WABA override set, only this CRM's numbers should call here, so such a change means a callback is set up wrongly. An
    account-level change (template status, account update) has no phone number ID and is ours when its WABA is."""
    phones = {profile.whatsapp_phone_number_id for profile in profiles}
    accounts = {profile.whatsapp_business_account_id for profile in profiles if profile.whatsapp_business_account_id}
    for account, phone, field in payload_changes(payload):
        if phone in phones or (not phone and account in accounts):
            continue
        log.warning("WhatsApp webhook: ignored an event (field %s) for WABA %s, phone number ID %s: not a number configured on this CRM.",
                    field or "unknown", account or "unknown", phone or "none")


@router.get("")
def inbox(q: str = "", page: int = Query(1, ge=1), page_size: int = Query(20, ge=1, le=100), status: str | None = None,
          db: Session = Depends(get_db), user: User = Depends(current_user)):
    settings = get_settings()
    conditions = []
    if q.strip():
        pattern = f"%{q.strip()}%"
        conditions.append(or_(WhatsAppMessage.sender_number.ilike(pattern), WhatsAppMessage.sender_name.ilike(pattern), WhatsAppMessage.body.ilike(pattern), WhatsAppMessage.file_name.ilike(pattern)))
    if status: conditions.append(WhatsAppMessage.status == status)
    def read_rows(session):
        return list(session.scalars(select(WhatsAppMessage).options(load_only(WhatsAppMessage.id, WhatsAppMessage.phone_number_id,
            WhatsAppMessage.sender_number, WhatsAppMessage.sender_name, WhatsAppMessage.message_type, WhatsAppMessage.body,
            WhatsAppMessage.file_name, WhatsAppMessage.object_key, WhatsAppMessage.received_at, WhatsAppMessage.status,
            WhatsAppMessage.attempts, WhatsAppMessage.last_error, WhatsAppMessage.candidate_id))
            .where(*conditions).order_by(WhatsAppMessage.received_at.desc(), WhatsAppMessage.id).offset((page - 1) * page_size).limit(page_size)))

    # The page's ids are a subquery, so the document-bundle lookup runs in the same wave as the page itself.
    from app.services.document_bundle_summary import source_summaries
    on_page = select(select(WhatsAppMessage.id).where(*conditions).order_by(WhatsAppMessage.received_at.desc(), WhatsAppMessage.id)
                     .offset((page - 1) * page_size).limit(page_size).subquery().c.id)
    total, rows, channels, bundles = parallel_reads(
        db,
        lambda session: session.scalar(select(func.count()).select_from(WhatsAppMessage).where(*conditions)) or 0,
        read_rows,
        lambda session: list(session.scalars(select(WhatsAppChannel))),
        lambda session: source_summaries(session, "whatsapp", on_page),
    )
    return {"configured": settings.whatsapp_enabled and not missing_settings(settings), "missingSettings": missing_settings(settings) if is_admin_level(user) else [],
        "enabled": settings.whatsapp_enabled, "configuredPhoneNumberId": settings.whatsapp_phone_number_id if is_admin_level(user) else None,
        "webhookPath": "/api/whatsapp/webhook", "total": total, "page": page, "pageSize": page_size,
        "channels": [{"id": row.phone_number_id, "displayNumber": row.display_number, "enabled": row.enabled, "autoIngest": row.auto_ingest,
                      "lastReceivedAt": row.last_received_at, "workerSeenAt": row.worker_seen_at, "lastError": row.last_error} for row in channels],
        "messages": [{"id": row.id, "phoneNumberId": row.phone_number_id, "senderNumber": row.sender_number, "senderName": row.sender_name, "type": row.message_type,
                      "body": row.body, "fileName": row.file_name, "hasFile": bool(row.object_key), "receivedAt": row.received_at,
                      "status": row.status, "attempts": row.attempts, "lastError": row.last_error, "candidateId": row.candidate_id, "documentBundle": bundles.get(row.id)} for row in rows]}


@router.get("/health")
def health(db: Session = Depends(get_db), user: User = Depends(admin)):
    """Operational counters only; the dashboard does not need message bodies.

    Admin only and identical for every admin, so one answer is shared for a few seconds; a status change or a new
    message empties it at once (the worker's own heartbeat does not, which is why it also expires)."""
    return cached(("whatsapp-health", scope_of(db)), ("whatsapp", "documents"), 5, lambda: _health(db))


def _health(db: Session):
    settings = get_settings()
    grouped, channels = parallel_reads(
        db,
        lambda session: session.execute(select(WhatsAppMessage.status, func.count()).group_by(WhatsAppMessage.status)).all(),
        lambda session: list(session.scalars(select(WhatsAppChannel).order_by(WhatsAppChannel.phone_number_id))),
    )
    counts = dict(grouped)
    return {"enabled": settings.whatsapp_enabled,
            "configured": settings.whatsapp_enabled and not missing_settings(settings),
            "counts": {name: counts.get(name, 0) for name in ("received", "pending", "processing", "retry", "needs_review", "completed", "ignored", "failed")},
            "channels": [{"id": row.phone_number_id, "displayNumber": row.display_number,
                          "enabled": row.enabled, "autoIngest": row.auto_ingest,
                          "lastReceivedAt": row.last_received_at, "workerSeenAt": row.worker_seen_at,
                          "lastError": row.last_error} for row in channels]}


class ChannelIn(BaseModel):
    autoIngest: bool


@router.post("/channels/connect")
def connect_channel(db: Session = Depends(get_db), user: User = Depends(admin)):
    settings = get_settings()
    if not settings.whatsapp_enabled or missing_settings(settings):
        raise HTTPException(503, "The WhatsApp details are missing on the server. Ask your administrator to add them before you connect.")
    phone_id = settings.whatsapp_phone_number_id
    db.execute(insert(WhatsAppChannel).values(phone_number_id=phone_id, enabled=True)
               .on_conflict_do_update(index_elements=["phone_number_id"], set_={"enabled": True, "last_error": None}))
    db.add(AuditEntry(actor_id=user.id, action="Connected a WhatsApp number", entity_type="whatsapp_channel", entity_id=phone_id))
    db.commit()
    return {"id": phone_id, "enabled": True}


@router.post("/channels/{phone_number_id}/disconnect")
def disconnect_channel(phone_number_id: str, db: Session = Depends(get_db), user: User = Depends(admin)):
    channel = db.scalar(select(WhatsAppChannel).where(WhatsAppChannel.phone_number_id == phone_number_id).with_for_update())
    if channel is None:
        raise HTTPException(404, "Channel not found")
    channel.enabled = False
    db.add(AuditEntry(actor_id=user.id, action="Disconnected a WhatsApp number", entity_type="whatsapp_channel", entity_id=phone_number_id,
                      meta={"retainedMessages": True, "queuedWorkPaused": True}))
    db.commit()
    return {"id": phone_number_id, "enabled": False}


@router.patch("/channels/{phone_number_id}")
def update_channel(phone_number_id: str, body: ChannelIn, db: Session = Depends(get_db), user: User = Depends(admin)):
    channel = db.get(WhatsAppChannel, phone_number_id)
    if channel is None: raise HTTPException(404, "Channel not found")
    if not channel.enabled: raise HTTPException(409, "Reconnect this WhatsApp number before you change automatic import.")
    channel.auto_ingest = body.autoIngest
    db.add(AuditEntry(actor_id=user.id, action="Changed automatic candidate import for WhatsApp", entity_type="whatsapp_channel", target=channel.display_number, meta=body.model_dump()))
    db.commit()
    return {"ok": True}


@router.get("/messages/{message_id}/file")
def attachment(message_id: str, download: bool = False, db: Session = Depends(get_db), user: User = Depends(current_user)):
    row = db.get(WhatsAppMessage, message_id)
    if not row or not row.object_key: raise HTTPException(404, "The original file has not been downloaded yet")
    try: return file_response(get_settings(), row.object_key, row.file_name or "WhatsApp document", row.content_type or "application/octet-stream", download)
    except Exception: raise HTTPException(503, "We cannot open the original file right now. Try again soon.") from None


@router.post("/messages/{message_id}/retry")
def retry(message_id: str, db: Session = Depends(get_db), user: User = Depends(admin)):
    from app.services.document_person_split import ensure_single_person_source
    lock_assignment_cursor(db)
    ensure_single_person_source(db, "whatsapp", message_id)
    row = db.scalar(select(WhatsAppMessage).where(WhatsAppMessage.id == message_id).with_for_update())
    if row is None: raise HTTPException(404, "Message not found")
    channel = db.get(WhatsAppChannel, row.phone_number_id)
    if not channel or not channel.enabled: raise HTTPException(409, "Reconnect this WhatsApp number before you process this file.")
    if row.status == "completed": raise HTTPException(409, "This message is already linked to a candidate")
    if row.status in {"pending", "processing", "retry"}: raise HTTPException(409, "This message is already waiting to be processed")
    if not row.media_id: raise HTTPException(422, "This message has no document or photo we can use")
    state = dict(row.processing_state or {})
    extraction = dict(state.get("extraction", {}))
    request_extraction_retry(extraction, automatic=False)
    state["extraction"] = extraction
    state.pop("output", None); state.pop("documents", None)
    row.processing_state, row.status, row.attempts, row.last_error = state, "pending", 0, None
    row.next_attempt_at = datetime.now(timezone.utc)
    db.add(AuditEntry(actor_id=user.id, action="Tried a WhatsApp message again", entity_type="whatsapp_message", entity_id=row.id))
    db.commit()
    return {"ok": True}


class ResolveIn(BaseModel):
    model_config = ConfigDict(str_strip_whitespace=True)
    candidateId: str = Field(min_length=1, max_length=36)
    reason: str = Field(min_length=3, max_length=2000)


@router.post("/messages/{message_id}/resolve")
def resolve(message_id: str, body: ResolveIn, db: Session = Depends(get_db), user: User = Depends(admin)):
    from app.services.document_person_split import ensure_single_person_source
    from app.services.intake_acknowledgements import queue_intake_acknowledgement
    lock_assignment_cursor(db)
    ensure_single_person_source(db, "whatsapp", message_id)
    candidate = db.scalar(select(Candidate).where(Candidate.id == body.candidateId).with_for_update())
    if candidate is None: raise HTTPException(404, "Candidate not found")
    row = db.scalar(select(WhatsAppMessage).where(WhatsAppMessage.id == message_id).with_for_update())
    if row is None: raise HTTPException(404, "Message not found")
    if row.status in {"pending", "processing", "retry"}: raise HTTPException(409, "Wait until the file has been read before you finish this message")
    if row.candidate_id: raise HTTPException(409, "This message has already been handled")
    if not row.object_key:
        raise HTTPException(422, "Download the original file before you link this message to a candidate.")
    attach_original(db, row, candidate)
    row.candidate_id, row.status, row.last_error = candidate.id, "completed", None
    # The chat is linked to the candidate only when the sender's number really is theirs (the same rule as automatic intake).
    from app.services.whatsapp_chat import is_data_error, link_message_sender
    try:
        with db.begin_nested():
            link_message_sender(db, row, candidate.id)
    except Exception as exc:
        if not is_data_error(exc): raise
    queue_intake_acknowledgement(db, "whatsapp", row.id)
    db.add(AuditEntry(actor_id=user.id, action="Marked a WhatsApp message as handled", entity_type="candidate", entity_id=candidate.id,
                      target=candidate.name, meta={"messageId": row.id, "reason": body.reason}))
    db.commit()
    return {"candidateId": candidate.id}


# ------------------------------------------------------------------------------------------------ numbers to ignore (admin)

class IgnoredIn(BaseModel):
    model_config = ConfigDict(str_strip_whitespace=True)
    number: str = Field(min_length=1, max_length=40)
    label: str = Field(default="", max_length=200)


def _ignored_json(row: WhatsAppIgnoredNumber) -> dict:
    return {"id": row.id, "number": row.phone_key, "label": row.label, "createdAt": row.created_at}


@router.get("/ignored-numbers")
def list_ignored_numbers(db: Session = Depends(get_db), user: User = Depends(admin)):
    """The numbers this CRM never works on (admin only). `number` is the comparison key: digits, the agency's calling code left off."""
    rows = db.scalars(select(WhatsAppIgnoredNumber).order_by(WhatsAppIgnoredNumber.created_at.desc(), WhatsAppIgnoredNumber.id)).all()
    return {"items": [_ignored_json(row) for row in rows]}


@router.post("/ignored-numbers", status_code=201)
def add_ignored_number(body: IgnoredIn, db: Session = Depends(get_db), user: User = Depends(admin)):
    key = key_of(body.number)
    if not key:
        raise HTTPException(422, "Enter a valid phone number: 7 to 15 digits, with the country code for a number outside the agency's own country.")
    if db.scalar(select(WhatsAppIgnoredNumber.id).where(WhatsAppIgnoredNumber.phone_key == key)):
        raise HTTPException(409, "This number is already on the list.")
    row = WhatsAppIgnoredNumber(phone_key=key, label=body.label, created_by=user.id)
    try:
        with db.begin_nested():
            db.add(row)
            db.flush()
    except IntegrityError:   # two admins adding the same number at once
        raise HTTPException(409, "This number is already on the list.") from None
    db.add(AuditEntry(actor_id=user.id, action="Added a WhatsApp number to the ignore list", entity_type="whatsapp_ignored_number",
                      entity_id=row.id, target=key, meta={"label": body.label}))
    db.commit()
    db.refresh(row)
    return _ignored_json(row)


@router.delete("/ignored-numbers/{ignored_id}")
def remove_ignored_number(ignored_id: str, db: Session = Depends(get_db), user: User = Depends(admin)):
    row = db.get(WhatsAppIgnoredNumber, ignored_id)
    if row is None:
        raise HTTPException(404, "This number is not on the list.")
    db.add(AuditEntry(actor_id=user.id, action="Removed a WhatsApp number from the ignore list", entity_type="whatsapp_ignored_number",
                      entity_id=row.id, target=row.phone_key, meta={"label": row.label}))
    db.delete(row)
    db.commit()
    return {"ok": True}
