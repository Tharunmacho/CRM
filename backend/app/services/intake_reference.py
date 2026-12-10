"""Apply an explicit referring agency from a candidate's email or WhatsApp receipt."""
import re

from sqlalchemy import func, select

from app.db.models import AuditEntry, ReferenceAgency
from app.services.agency_display import CAPTURED_REFERENCE_ACTION, MACHINE_SOURCE_DETAIL_PATTERN

_MACHINE = re.compile(MACHINE_SOURCE_DETAIL_PATTERN)
_SUBJECT_PREFIX = re.compile(r"^\s*(?:(?:re|fw|fwd)\s*:\s*)+", re.IGNORECASE)
_SEGMENT = re.compile(r"[|;]|\s[-??]\s")
_LABEL = re.compile(
    r"^(?:(?:reference(?:\s+(?:agency|name))?(?:\s*\(\s*agency\s*\))?|ref\.?|"
    r"(?:referring\s+)?agency(?:\s+name)?)\s*[:=??-]\s*|"
    r"referred\s+by(?:\s*[:=??-]\s*|\s+))(?P<name>.+)$", re.IGNORECASE,
)
_QUOTE = re.compile(r"^(?:>|on\b.+\bwrote:|begin forwarded message:|-{2,}\s*(?:original|forwarded) message)", re.IGNORECASE)
_EMPTY = {"n/a", "na", "nil", "none", "no", "self", "not applicable", "no reference", "no agency",
          "unknown", "not provided", "not available", "bulk import", "available on request", "available upon request"}

MAX_SUBJECT = 500
MAX_BODY = 6000


def _name(value: str) -> str | None:
    name = " ".join(value.strip(" \t*\"'").split())
    if (not 1 <= len(name) <= 200 or name.rstrip(".").casefold() in _EMPTY
            or "@" in name or "://" in name or _MACHINE.match(name) or not any(c.isalpha() for c in name)):
        return None
    return name


def _segments(value: str) -> list[str]:
    # A labelled "- Agency Name" must be parsed as one field before a subject's separators.
    return [value, *(_SEGMENT.split(value))]


def _one_labelled(lines) -> tuple[bool, str | None]:
    values = {}
    found = False
    for line in lines:
        line = line.strip().strip("*").replace("*:", ":").replace(":*", ":")
        line = re.sub(r"^[-?]\s+", "", line)
        # A dash can delimit the label or the next subject field.
        for raw in re.split(r"[|;]", line):
            part = raw.strip()
            starts = [0, *(match.end() for match in _SEGMENT.finditer(part))]
            for start in starts:
                match = _LABEL.match(part[start:])
                if not match:
                    continue
                found = True
                value = _name(_SEGMENT.split(match["name"], maxsplit=1)[0])
                if value:
                    values.setdefault(value.casefold(), value)
    return found, next(iter(values.values())) if len(values) == 1 else None


def _registered(db, choices: list[str]) -> str | None:
    keys = {choice.lower() for choice in choices}
    if not keys:
        return None
    # Use the display name from the Agency directory. Multiple different matches are ambiguous.
    display = func.trim(func.coalesce(func.nullif(ReferenceAgency.agency_name, ""), ReferenceAgency.name))
    rows = list(db.scalars(select(display).where(func.lower(display).in_(keys)).distinct()))
    return rows[0] if len(rows) == 1 else None


def reference_from_message(db, *, subject: str | None = None, body: str | None = None) -> str | None:
    subject = _SUBJECT_PREFIX.sub("", (subject or "")[:MAX_SUBJECT])
    found, value = _one_labelled([subject])
    if found:
        return (_registered(db, [value]) or value) if value else None
    # A bare agency name in a subject is accepted only if it is in the directory.
    subject_names = [_name(part) for part in _segments(subject)]
    known = _registered(db, [name for name in subject_names if name])
    if known:
        return known

    lines = []
    for line in (body or "")[:MAX_BODY].splitlines():
        if _QUOTE.match(line.lstrip()):
            break
        lines.append(line)
    found, value = _one_labelled(lines)
    if found:
        return (_registered(db, [value]) or value) if value else None
    # WhatsApp captions can consist solely of a registered agency name.
    name = _name(lines[0]) if not subject and len(lines) == 1 else None
    return _registered(db, [name]) if name else None


def fill_reference(db, candidate, reference: str | None, *, created: bool) -> bool:
    if not reference:
        return False
    if not created:
        with db.no_autoflush:
            db.refresh(candidate, ["source_detail", "intake_origin"], with_for_update=True)
            previous = (candidate.source_detail or "").strip()
            if previous and not _MACHINE.match(previous):
                return False
            # An explicit clearing on the Application form is also a staff choice.
            edited = db.scalar(select(AuditEntry.id).where(
                AuditEntry.entity_type == "candidate",
                AuditEntry.entity_id == candidate.id,
                AuditEntry.action == "Application form: agency changed",
            ).limit(1))
            if edited:
                return False
    previous = candidate.source_detail or ""
    if not candidate.intake_origin and _MACHINE.match(previous):
        candidate.intake_origin = previous
    candidate.source_detail = reference
    return True


def audit_reference(db, candidate, channel: str) -> None:
    db.add(AuditEntry(action=CAPTURED_REFERENCE_ACTION, target=candidate.name, entity_type="candidate",
                      entity_id=candidate.id, meta={"to": candidate.source_detail, "channel": channel}))
