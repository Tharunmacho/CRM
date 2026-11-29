"""Durable WhatsApp media intake using the shared OCR and candidate identity rules."""
from copy import deepcopy
from datetime import datetime, timedelta, timezone
import hashlib
import logging

from fastapi import HTTPException
from sqlalchemy import func, select
from sqlalchemy.dialects.postgresql import insert

from app.api.routers.candidates import lock_assignment_cursor, next_owner
from app.db.models import Attachment, AuditEntry, Candidate, CandidateStatus, Designation, Notification, Role, Source, Task, TaskKind, User, WhatsAppChannel, WhatsAppConversation, WhatsAppMessage
from app.integrations.ocr.inspection import restore_inspection
from app.integrations.ocr.mapping import resume_text_from
from app.integrations.whatsapp import download_media, WhatsAppError, WhatsAppReviewError
from app.services.candidate_identity import enrich_empty, identity_matches, normalize_phone
from app.services.document_extraction import extract_candidate_attachment as extract_attachment, ExtractionPending, request_extraction_retry
from app.services import intake_documents
from app.services.document_storage import put_bytes, read_bytes
from app.services.whatsapp_ignore import IGNORED_REASON, ignored_keys, is_ignored, key_of
from app.services.whatsapp_chat import clean_text, is_data_error, number_holders, payload_dict, payload_list, peer_number, sender_candidate_ids

log = logging.getLogger(__name__)


def utcnow():
    return datetime.now(timezone.utc)


class ChannelPaused(Exception):
    """Keep durable work queued until the Admin reconnects its source."""


def connected_channel(db, phone_id, settings, *, lock=False):
    statement = select(WhatsAppChannel).where(WhatsAppChannel.phone_number_id == phone_id)
    if lock:
        statement = statement.with_for_update().execution_options(populate_existing=True)
    channel = db.scalar(statement)
    if not settings.whatsapp_enabled or phone_id != settings.whatsapp_phone_number_id or not channel or not channel.enabled:
        raise ChannelPaused()
    return channel


MEDIA_KINDS = {"document", "image", "audio", "video", "sticker"}


def _timestamp(value):
    """The provider's send time. A missing or unreadable one reads as "now" (a document is never dropped for its clock); the 24-hour window is clamped to the server receipt time elsewhere."""
    try:
        return datetime.fromtimestamp(int(value), timezone.utc)
    except (TypeError, ValueError, OverflowError, OSError):
        return utcnow()


def message_body(message, kind, media):
    """What the message says, for the chat preview: the text, a file's caption, a tapped button or list choice, a reaction emoji or a shared place. None of these types ever creates a candidate."""
    body = payload_dict(message.get("text")).get("body") or media.get("caption")
    if not body and kind == "button":
        button = payload_dict(message.get("button"))
        body = button.get("text") or button.get("payload")
    elif not body and kind == "interactive":
        interactive = payload_dict(message.get("interactive"))
        reply = payload_dict(interactive.get(interactive.get("type") if isinstance(interactive.get("type"), str) else ""))
        body = reply.get("title") or reply.get("id")
    elif not body and kind == "reaction":
        body = payload_dict(message.get("reaction")).get("emoji")
    elif not body and kind == "location":
        place = payload_dict(message.get("location"))
        body = ", ".join(str(part) for part in (place.get("name"), place.get("address")) if part) or (
            f"{place.get('latitude')}, {place.get('longitude')}" if place.get("latitude") is not None and place.get("longitude") is not None else None)
    return clean_text(body, 65000)


def _store_message(db, channel, phone_id, message, contacts, ignored=frozenset()):
    """Insert one provider message; returns 1 when it is new, 0 when it was skipped or already received."""
    provider_id, sender = clean_text(message.get("id", "")), clean_text(message.get("from", ""))
    if not provider_id or len(provider_id) > 255 or not sender or len(sender) > 40:
        return 0
    kind = clean_text(message.get("type", "unknown"), 30)
    media = payload_dict(message.get(kind)) if kind in MEDIA_KINDS else {}
    received = _timestamp(message.get("timestamp", utcnow().timestamp()))
    has_media = bool(media.get("id"))
    state = "pending" if has_media and kind in {"document", "image"} and channel.auto_ingest and channel.enabled else "received" if has_media else "ignored"
    # A sender on the admin's ignore list is kept (visible, auditable) but never read and never becomes a candidate.
    on_list = bool(ignored) and key_of(sender) in ignored
    if on_list:
        state = "ignored"
    default_name = {"image": "image.jpg", "audio": "audio.ogg", "video": "video.mp4", "sticker": "sticker.webp"}.get(kind, "document")
    row_id = db.scalar(insert(WhatsAppMessage).values(
        provider_message_id=provider_id, phone_number_id=phone_id, sender_number=sender, sender_name=contacts.get(sender) or None,
        message_type=kind, body=message_body(message, kind, media),
        media_id=clean_text(media["id"], 100) if has_media else None,
        file_name=clean_text(media.get("filename") or default_name, 255) if has_media else None,
        content_type=clean_text(media.get("mime_type") or "", 120) if has_media else None,
        received_at=received, status=state, last_error=IGNORED_REASON if on_list else None,
    ).on_conflict_do_nothing(index_elements=["provider_message_id"]).returning(WhatsAppMessage.id))
    return int(bool(row_id))


def receive_payload(db, payload, settings):
    """Authenticate before calling. Commit receipt before returning HTTP acknowledgement.

    One malformed message never costs the others: each is stored in its own savepoint and a bad one is skipped (logged by type only), because a
    non-200 answer makes Meta redeliver the same payload for ever. A payload that carries only delivery statuses takes no lock on the channel."""
    count = 0
    for entry in payload_list(payload_dict(payload).get("entry")):
        for change in payload_list(payload_dict(entry).get("changes")):
            value = payload_dict(payload_dict(change).get("value"))
            metadata = payload_dict(value.get("metadata"))
            phone_id = clean_text(metadata.get("phone_number_id", ""))
            if phone_id != settings.whatsapp_phone_number_id:
                continue
            messages = [message for message in payload_list(value.get("messages")) if isinstance(message, dict)]
            if not messages:
                continue   # statuses (and other non-message events) are reconciled elsewhere; nothing to receive, so no channel lock and no "last received"
            # Connection is an explicit Admin action. A provider delivery must
            # never silently reconnect a source that the operator disconnected.
            try:
                channel = connected_channel(db, phone_id, settings, lock=True)
            except ChannelPaused:
                continue
            if metadata.get("display_phone_number"):
                channel.display_number = clean_text(metadata["display_phone_number"], 80)
            contacts = {}
            for contact in payload_list(value.get("contacts")):
                if isinstance(contact, dict):
                    contacts[clean_text(contact.get("wa_id"))] = clean_text(payload_dict(contact.get("profile")).get("name", ""), 200)
            ignored = ignored_keys(db)
            for message in messages:
                try:
                    with db.begin_nested():
                        count += _store_message(db, channel, phone_id, message, contacts, **({"ignored": ignored} if ignored else {}))
                except Exception as exc:
                    if not is_data_error(exc): raise   # the savepoint is already rolled back; a transient failure is a 5xx so Meta redelivers
                    log.error("A WhatsApp message could not be stored (%s); it was skipped and the rest of the delivery kept.", type(exc).__name__)
            channel.last_received_at = utcnow()
    db.commit()
    return count


def attach_original(db, message, candidate):
    """Attach the files; return the slots that received a file this candidate did not have yet."""
    added = set()
    if not message.object_key:
        return added
    links = [{"slot": "source_bundle", "object_key": message.object_key, "file_name": message.file_name or "WhatsApp document",
              "content_hash": message.content_hash, "content_type": message.content_type, "size_kb": message.processing_state.get("sizeKb")}]
    links.extend({"slot": kind, **document} for kind, document in message.processing_state.get("documents", {}).items())
    for link in links:
        if db.scalar(select(Attachment.id).where(Attachment.entity_type == "candidate", Attachment.entity_id == candidate.id,
                                                Attachment.slot == link["slot"], Attachment.content_hash == link["content_hash"],
                                                Attachment.deleted_at.is_(None))):
            continue
        version = (db.scalar(select(func.max(Attachment.version)).where(Attachment.entity_type == "candidate", Attachment.entity_id == candidate.id, Attachment.slot == link["slot"])) or 0) + 1
        filed = Attachment(entity_type="candidate", entity_id=candidate.id, version=version, **link)
        db.add(filed)
        db.flush()
        if link["slot"] in (((message.processing_state or {}).get("output") or {}).get("extractions") or {}):
            from app.services.document_reading import record_read
            record_read(db, candidate, filed, {"whatsapp_message_id": message.id})
        added.add(link["slot"])
    # Every other document of a combined PDF (offer, visa, medical, police clearance, ticket, certificates ...) in its own field.
    split = (message.processing_state or {}).get("split")
    if split:
        from app.services import intake_documents
        filed = intake_documents.file_pieces(db, candidate, [{**split, "original_name": message.file_name or split.get("original_name")}],
                                             origin={"channel": "whatsapp", "whatsapp_message_id": message.id})
        added.update(item["slot"] for item in filed)
    return added


def passport_fields_for_intake(output):
    """Use the scanned passport for its own fields when the CV independently matches its identity."""
    from app.services.candidate_identity import name_relation, normalize_passport
    from app.services.document_person_split import _identity_date, _untrusted_reviewed_passport_reasons

    readings = output.get("extractions", {})
    resume = readings.get("resume", {}).get("fields", {})
    passport = readings.get("passport", {})
    fields = passport.get("fields", {})
    if not normalize_passport(fields.get("passport_no")) or not resume.get("name") or not fields.get("name"):
        return output
    dob = _identity_date(resume.get("dob"))
    if not dob or dob != _identity_date(fields.get("dob")) or name_relation(resume["name"], fields["name"]) == "different":
        return output
    if _untrusted_reviewed_passport_reasons({}, passport):
        return output

    result = deepcopy(output)
    readings = result["extractions"]
    warnings = list(result.get("warnings") or [])
    cv = readings["resume"]["fields"]
    if cv.get("passport_no") and normalize_passport(cv["passport_no"]) != normalize_passport(fields["passport_no"]):
        warnings.append("The CV gives another passport number. Passport fields were taken from the scanned passport.")
        for key in ("passport_no", "passport_issue", "passport_expiry", "passport_place"):
            cv.pop(key, None)
    aadhaar = readings.get("aadhaar", {}).get("fields", {})
    import re
    if re.fullmatch(r"govern[a-z]*\s+(?:of\s+)?(?:india|dia)", str(aadhaar.get("name") or "").strip(), re.I):
        aadhaar.pop("name")
        warnings.append("The Aadhaar name was unreadable. Its government heading was excluded.")
    result["warnings"] = warnings
    return result


def commit_candidate(db, message, output):
    # Keep WhatsApp aligned with email and reviewed document-bundle intake.
    # `candidate_values` copies only values that survived the shared
    # single-person / identity-conflict checks; duplicating a short allow-list
    # here previously dropped address, marital status, education, work history,
    # India experience and salary even when the document reader had verified
    # them.
    from app.services.email_intake import candidate_values, combine_extractions, IntakeReviewError
    output = passport_fields_for_intake(output)
    fields, raw, review = combine_extractions([{**output, "source": {
        "channel": "whatsapp", "message_id": message.id, "file_name": message.file_name}}])
    pointer = lock_assignment_cursor(db)
    from app.services.document_person_split import ensure_single_person_source
    ensure_single_person_source(db, "whatsapp", message.id)
    db.refresh(message)
    if message.status == "completed":
        return
    matches = identity_matches(db, fields)
    if len(matches) > 1:
        raise IntakeReviewError("This document matches more than one candidate. Check it and choose the right profile.")
    values = candidate_values(fields, raw)
    if not matches:
        # Nothing is written for a document that gave no real identity (no placeholder rows).
        from app.services.candidate_review import candidate_refusal
        refusal = candidate_refusal(values)
        if refusal:
            raise IntakeReviewError(refusal)
    # The sender is a contact/provenance fallback, never a duplicate identity, and not automatically the candidate: an agent or a relative
    # forwards other people's documents. A document-provided contact and any existing human value take precedence, and the sender's number is
    # copied only when the document gave no number of its own (or the same one) AND this sender has not already produced (or been linked to)
    # another candidate.
    if not values.get("whatsapp"):
        sender = normalize_phone(message.sender_number)
        own = normalize_phone(values.get("phone"))
        matched = {matches[0][0].id} if matches else set()
        try:
            conversation = db.scalar(select(WhatsAppConversation).where(WhatsAppConversation.phone_number_id == message.phone_number_id,
                                                                        WhatsAppConversation.peer_number == peer_number(message.sender_number)))
        except HTTPException:
            conversation = None
        others = sender_candidate_ids(db, message, conversation) - matched
        # ...and nobody else already holds the number (a family phone, another candidate's own record): copying it would make it ambiguous.
        holders = {holder.id for holder in number_holders(db, message.sender_number)} - matched
        if sender and (not own or own == sender) and not others and not holders:
            values["whatsapp"] = message.sender_number
    review = review or not values.get("name") or not values.get("phone")
    created = not matches
    if created:
        # Client staff routing first (designation match); otherwise the ordinary round-robin.
        from app.services import client_routing
        owner = client_routing.route_new_candidate(db, values.get("designations")) or next_owner(db, pointer=pointer)
        from app.services.care_india_id import allocate_care_id
        candidate = Candidate(ref=f"CND-W-{message.id.replace('-', '')}", care_id=allocate_care_id(db), source=Source.whatsapp,
            source_detail=f"whatsapp_message:{message.id}", owner_id=owner.id if owner else None, intake_owner_id=owner.id if owner else None,
            name=values.pop("name"), phone=values.pop("phone", None) or "",
            needs_review=review or owner is None, status=CandidateStatus.needs_review if review or owner is None else CandidateStatus.new,
            ocr_data=raw, **values)
        db.add(candidate); db.flush()
        if owner:
            now = utcnow()
            db.add(Task(kind=TaskKind.initial_call, title="Initial call: confirm interest", candidate_id=candidate.id, owner_id=owner.id,
                        created_at=now, sla_started_at=now, due_at=now + timedelta(hours=48)))
        from app.services.candidate_review import notify_candidate_received
        notify_candidate_received(db, candidate, owner, channel="WhatsApp", results=[output])
    else:
        candidate = matches[0][0]
        if candidate.dob and values.get("dob") and candidate.dob != values["dob"]:
            raise IntakeReviewError("The date of birth does not match the candidate already in the system. Check the documents.")
        if candidate.gender and values.get("gender") and candidate.gender.casefold() != values["gender"].casefold():
            raise IntakeReviewError("The gender does not match the candidate already in the system. Check the documents.")
        enrich_empty(candidate, values, raw)
    new_slots = attach_original(db, message, candidate)
    text = resume_text_from(raw)
    # A different resume file is the latest resume, so Data Bank search must find
    # its text (the database trigger refreshes the search index on this update).
    if text and ("resume" in new_slots or not candidate.resume_text):
        candidate.resume_text = text
    message.candidate_id, message.status = candidate.id, "completed"
    message.last_error = str(((message.processing_state or {}).get("split") or {}).get("note") or "")[:500] or None
    db.flush()
    # The sender's conversation belongs to this candidate, so the owner can message them.
    from app.services.whatsapp_chat import link_message_sender
    try:
        with db.begin_nested():
            link_message_sender(db, message, candidate.id)
    except Exception:
        log.warning("WhatsApp conversation could not be linked to the candidate; intake continues.")
    from app.services.intake_acknowledgements import queue_intake_acknowledgement
    queue_intake_acknowledgement(db, "whatsapp", message.id)
    db.add(AuditEntry(action="Created candidate from WhatsApp" if created else "Added WhatsApp documents to a candidate", entity_type="candidate", entity_id=candidate.id, target=candidate.name, meta={"messageId": message.id, "senderNumber": message.sender_number}))


def process_message(message_id, *, sessions, settings, fetch_media=download_media, extract=extract_attachment):
    with sessions() as db:
        message = db.get(WhatsAppMessage, message_id)
        if not message or message.status not in {"pending", "processing", "retry"}:
            return
        try:
            channel = connected_channel(db, message.phone_number_id, settings, lock=True)
        except ChannelPaused:
            return
        message = db.scalar(select(WhatsAppMessage).where(WhatsAppMessage.id == message_id).with_for_update().execution_options(populate_existing=True))
        if not message or message.status not in {"pending", "processing", "retry"}:
            return
        if is_ignored(db, message.sender_number):   # added to the ignore list after the file arrived: it is not read
            message.status, message.last_error = "ignored", IGNORED_REASON
            db.commit()
            return
        message.status = "processing"
        state, key, media_id = deepcopy(message.processing_state or {}), message.object_key, message.media_id
        phone_id = message.phone_number_id
        titles = list(db.scalars(select(Designation.title)))
        channel.worker_seen_at = utcnow()
        db.commit()
    def checkpoint(value):
        with sessions() as db:
            row = db.scalar(select(WhatsAppMessage).where(WhatsAppMessage.id == message_id).with_for_update())
            if not row:
                raise WhatsAppReviewError("This message is being checked or is already saved.")
            paused = row.status not in {"pending", "processing", "retry"}
            row.processing_state = deepcopy(value)
            db.commit()
            if paused:
                raise WhatsAppReviewError("This message is being checked or is already saved.")
            connected_channel(db, phone_id, settings)
    readings = {}   # the local reading of the file made in this run (in memory only: it holds page text)
    try:
        with sessions() as db:
            connected_channel(db, phone_id, settings)
        cached_original = bool(key)
        if key:
            data = read_bytes(settings, key)
            if hashlib.sha256(data).hexdigest() != state.get("originalHash"):
                raise WhatsAppReviewError("The saved file looks damaged. Restore the original file, then try again.")
        else:
            data, mime = fetch_media(settings, media_id)
            digest = hashlib.sha256(data).hexdigest()
            key = put_bytes(settings, f"whatsapp/{message_id}/{digest}.bin", data, mime)
            state.update({"originalHash": digest, "sizeKb": (len(data) + 1023) // 1024})
        if not cached_original or state.get("waitingForFile"):
            digest = state["originalHash"]
            with sessions() as db:
                row = db.scalar(select(WhatsAppMessage).where(WhatsAppMessage.id == message_id).with_for_update())
                if not row or row.status not in {"pending", "processing", "retry"}:
                    return
                # Serialize the ownership decision only. OCR runs after this transaction commits.
                db.execute(select(func.pg_advisory_xact_lock(int.from_bytes(bytes.fromhex(digest[:16]), "big", signed=True))))
                row.object_key, row.content_hash = key, digest
                if not cached_original:
                    row.content_type = mime
                row.processing_state = deepcopy(state)
                # PRD: skip a file whose hash was already processed. The receipt and original stay for the
                # audit trail, but nothing is read, no candidate or acknowledgement is created.
                from app.services.duplicate_files import duplicate_reason, processed_hashes
                known = processed_hashes(db, [digest], exclude_whatsapp_id=message_id).get(digest)
                if known:
                    row.status, row.last_error = "ignored", duplicate_reason(known)
                    db.add(AuditEntry(action="Ignored duplicate WhatsApp file", target=row.file_name, entity_type="whatsapp_message",
                                      entity_id=row.id, meta={"channel": "whatsapp", "senderNumber": row.sender_number,
                                                              "providerMessageId": row.provider_message_id,
                                                              "receivedAt": row.received_at.isoformat(), "contentHash": digest, "matched": known}))
                    db.commit()
                    return
                review_id = db.scalar(select(WhatsAppMessage.id).where(
                    WhatsAppMessage.id != message_id, WhatsAppMessage.content_hash == digest,
                    WhatsAppMessage.status == "needs_review",
                ).limit(1))
                if review_id:
                    row.status = "ignored"
                    row.last_error = f"Duplicate file. Review the original WhatsApp receipt {review_id}."
                    db.commit()
                    return
                owner = db.scalar(select(WhatsAppMessage.id).where(
                    WhatsAppMessage.id != message_id, WhatsAppMessage.content_hash == digest,
                    WhatsAppMessage.status.in_(["processing", "pending", "retry"]),
                    WhatsAppMessage.processing_state["ownsFile"].astext == "true",
                ).limit(1))
                if owner:
                    state["waitingForFile"] = True
                    row.processing_state = deepcopy(state)
                    row.status = "retry"
                    row.next_attempt_at = utcnow() + timedelta(seconds=15)
                    db.commit()
                    return
                state.pop("waitingForFile", None)
                state["ownsFile"] = True
                row.processing_state = deepcopy(state)
                db.commit()
                connected_channel(db, phone_id, settings)
        output = state.get("output")
        if output is None:
            # A second delivery retains its own original and receipt, while a
            # completed extraction for exactly these bytes avoids a paid rescan.
            with sessions() as db:
                current = db.get(WhatsAppMessage, message_id)
                previous = db.scalars(select(WhatsAppMessage).where(
                    WhatsAppMessage.phone_number_id == current.phone_number_id,
                    WhatsAppMessage.content_hash == state["originalHash"],
                    WhatsAppMessage.status == "completed", WhatsAppMessage.id != message_id,
                ).order_by(WhatsAppMessage.received_at.desc(), WhatsAppMessage.id))
                for receipt in previous:
                    saved_extraction = (receipt.processing_state or {}).get("extraction", {})
                    cached = (receipt.processing_state or {}).get("output")
                    if not isinstance(cached, dict) or cached.get("status") == "needs_review" or not cached.get("extractions") or not receipt.object_key:
                        continue
                    if "document_pages" not in (cached.get("inspection") or {}):
                        continue
                    try:
                        valid = hashlib.sha256(read_bytes(settings, receipt.object_key)).hexdigest() == state["originalHash"]
                    except (OSError, ValueError):
                        valid = False
                    if valid:
                        output = deepcopy(cached)
                        state.update(output=output, reusedReceiptId=receipt.id, extraction=deepcopy(saved_extraction))
                        if isinstance((receipt.processing_state or {}).get("page_kinds"), dict):   # its page kinds (no text) cut this file too
                            state["page_kinds"] = deepcopy(receipt.processing_state["page_kinds"])
                        break
            if output is not None:
                checkpoint(state)
        if output is None:
            extraction_state = state.setdefault("extraction", {})
            def save_extraction(value):
                state["extraction"] = deepcopy(value)
                checkpoint(state)
            from app.services.extraction_scheduling import handoff_settings
            # The local reading made here is kept in memory for cutting the other documents out of the file (the pages are not read
            # a second time); its page kinds, with no text, are saved with the message for a retry in another process.
            fresh = {}
            try:
                with intake_documents.reading_scope() as fresh:
                    output = extract(data, state=extraction_state, save=save_extraction, settings=handoff_settings(settings), designations=titles)
            except ExtractionPending:
                if intake_documents.remember_kinds(state, state["originalHash"], fresh):
                    checkpoint(state)
                raise
            intake_documents.keep_readings(readings, fresh)
            intake_documents.remember_kinds(state, state["originalHash"], fresh)
            state["output"] = output
            checkpoint(state)
        from app.services.document_extraction import checked_person_output
        output = checked_person_output(data, output, state.setdefault("extraction", {}), settings)
        state["output"] = output
        checkpoint(state)
        # Keep usable fields/documents from a partial single-person reading just
        # as email/manual intake do. Mixed identities still require a human split.
        if output.get("splitSuggested"):
            raise WhatsAppReviewError("Some pages need a check. Open the original file before you finish this message.")
        filing = intake_documents.filing_pages(output)
        if filing and (not state.get("documents") or not intake_documents.same_filing(state, "filed_pages", output, filing)):
            inspected = restore_inspection(data, output["inspection"], document_timeout=settings.ocr_document_timeout_seconds, allow_partial=True)
            documents = {}
            for kind, selected in filing.items():
                try:
                    content = intake_documents.filing_pdf(inspected, output, kind, selected)
                except ValueError as exc:
                    raise WhatsAppReviewError("The pages chosen need a check") from exc
                digest = hashlib.sha256(content).hexdigest()
                documents[kind] = {"object_key": put_bytes(settings, f"whatsapp/{message_id}/{kind}-{digest}.pdf", content, "application/pdf"),
                                   "content_hash": digest, "file_name": f"{kind}.pdf", "content_type": "application/pdf", "size_kb": (len(content) + 1023) // 1024}
            state["documents"] = documents
            state["filed_pages"] = filing
            checkpoint(state)
        elif not filing and state.get("documents"):
            state["documents"] = {}
            checkpoint(state)
        # A retained extraction checkpoint is useful only if every selected file
        # still has its recorded bytes. Never attach a missing or changed version.
        for document in state.get("documents", {}).values():
            content = read_bytes(settings, document["object_key"])
            if hashlib.sha256(content).hexdigest() != document["content_hash"]:
                raise WhatsAppReviewError("The saved file looks damaged. Restore the original file, then try again.")
        # The other documents of a combined PDF are cut out here, outside any transaction, and checkpointed; the commit files them.
        if not intake_documents.same_filing(state, "split_filing_pages", output, filing) or not intake_documents.usable(
                state.get("split"), state["originalHash"], lambda piece_key: read_bytes(settings, piece_key)):
            state["split"] = intake_documents.build_split(
                data, lambda index, content: put_bytes(
                    settings, f"whatsapp/{message_id}/piece{index}-{hashlib.sha256(content).hexdigest()}.bin", content, "application/octet-stream"),
                covered=[number for pages in filing.values() for number in pages],
                extracted=bool(filing), readings=readings, report=output.get("inspection"), page_kinds=state.get("page_kinds"))
            state["split_filing_pages"] = filing
            state["split"]["resume_read_pages"] = ((output.get("extractions") or {}).get("resume") or {}).get("selected_pages") or []
            checkpoint(state)
        if not output.get("extractions") and (output.get("status") == "needs_review" or filing or state["split"].get("pieces")):
            raise WhatsAppReviewError("Open the original file and choose the candidate for these documents.")
        with sessions() as db:
            connected_channel(db, phone_id, settings, lock=True)
            lock_assignment_cursor(db)
            row = db.scalar(select(WhatsAppMessage).where(WhatsAppMessage.id == message_id).with_for_update())
            if not row or row.status not in {"pending", "processing", "retry"}:
                return
            if output.get("extractions"):
                commit_candidate(db, row, output)
            else:
                row.status = "ignored"
            db.commit()
    except ChannelPaused:
        with sessions() as db:
            row = db.scalar(select(WhatsAppMessage).where(WhatsAppMessage.id == message_id).with_for_update())
            if not row or row.status not in {"pending", "processing", "retry"}:
                return
            row.status, row.next_attempt_at = "retry", utcnow()
            row.last_error = "This WhatsApp number is disconnected. Work will carry on once it is connected again."
            db.commit()
    except ExtractionPending as exc:
        with sessions() as db:
            row = db.scalar(select(WhatsAppMessage).where(WhatsAppMessage.id == message_id).with_for_update())
            if not row or row.status not in {"pending", "processing", "retry"}:
                return
            from app.services.extraction_scheduling import PENDING_RECHECK_SECONDS
            row.status, row.next_attempt_at = "retry", utcnow() + timedelta(seconds=getattr(exc, "retry_seconds", PENDING_RECHECK_SECONDS))
            row.last_error = str(exc) if hasattr(exc, "retry_seconds") else "Waiting for the document reader to finish."
            db.commit()
    except Exception as exc:
        from app.services.email_intake import IntakeReviewError
        with sessions() as db:
            row = db.scalar(select(WhatsAppMessage).where(WhatsAppMessage.id == message_id).with_for_update())
            if not row or row.status not in {"pending", "processing", "retry"}:
                return
            row.attempts += 1
            review = isinstance(exc, (IntakeReviewError, WhatsAppReviewError))
            row.status = "needs_review" if review else "failed" if row.attempts >= 4 else "retry"
            if row.status == "retry":
                saved = deepcopy(row.processing_state or {})
                # Only a confirmed failed provider job may start a new paid
                # generation. Pending/uncertain accepted jobs keep their ID.
                request_extraction_retry(saved.setdefault("extraction", {}), automatic=True)
                row.processing_state = saved
            row.next_attempt_at = utcnow() + timedelta(seconds=90 * 2 ** min(row.attempts - 1, 4))
            row.last_error = str(exc)[:500] if isinstance(exc, (WhatsAppError, IntakeReviewError)) else "We could not read this document. Try again, and contact your administrator if it keeps happening."
            db.commit()
        log.warning("WhatsApp processing stopped (%s); receipt retained.", type(exc).__name__)
