"""Admin-level (Admin and MD) account lifecycle and real audit history."""
from __future__ import annotations

from datetime import datetime
import re

from fastapi import APIRouter, Depends, HTTPException, Query, Response
from pydantic import ConfigDict, Field, StrictBool, field_validator
from sqlalchemy import or_, select
from sqlalchemy.orm import Session

from app.api.schemas import UserOut, Wire
from app.core.deps import require_role, require_admin_level
from app.core.roles import parse_role
from app.db.models import HIDDEN_EMAIL_SUFFIXES, AuditEntry, MailAccount, Role, User, WhatsAppChannel, not_deleted_user
from app.db.session import get_db
from app.services.parallel_reads import parallel_reads
from app.services import user_admin

router = APIRouter(prefix='/api/users', tags=['users'])
admin = require_admin_level()


def _role_word(value):
    """`md` (any case) is the same role as the stored `manager`; anything else is left to the enum to accept or refuse."""
    if isinstance(value, str):
        try:
            return parse_role(value)
        except ValueError:
            return value
    return value


def _clean_phone(value):
    """Blank means "no phone" (stored as nothing); otherwise 5 to 15 digits with an optional country code, spaces or punctuation."""
    if value is None:
        return None
    if not isinstance(value, str):
        raise ValueError('Enter a valid phone number.')
    value = re.sub(r'\s+', ' ', value).strip()
    if not value:
        return None
    if not re.fullmatch(r'[0-9+\-().\s/]+', value) or not 5 <= len(re.sub(r'\D', '', value)) <= 15:
        raise ValueError('Enter a valid phone number: 5 to 15 digits, with an optional country code.')
    return value


def _usable_password(value):
    """The person choosing a password decides its length (owner's rule); only a blank or all-space password is refused. Never trimmed."""
    if isinstance(value, str) and not value.strip():
        raise ValueError('Enter a password.')
    return value


class UserFields(Wire):
    model_config = ConfigDict(extra='forbid')
    name: str = Field(min_length=1, max_length=160)
    email: str = Field(min_length=3, max_length=255)
    phone: str | None = Field(default=None, max_length=40)
    role: Role = Role.staff
    active: bool = True
    receives_auto_assign: bool = True
    on_leave: bool = False

    @field_validator('role', mode='before')
    @classmethod
    def role_word(cls, value):
        return _role_word(value)

    @field_validator('name', mode='before')
    @classmethod
    def name_text(cls, value):
        return value.strip() if isinstance(value, str) else value

    @field_validator('phone', mode='before')
    @classmethod
    def phone_text(cls, value):
        return _clean_phone(value)

    @field_validator('email', mode='before')
    @classmethod
    def email_text(cls, value):
        if not isinstance(value, str):
            raise ValueError('Enter a valid email address.')
        value = value.strip().lower()
        if not re.fullmatch(r'[^\s@]+@[^\s@]+\.[^\s@]+', value) or value.endswith(HIDDEN_EMAIL_SUFFIXES):
            raise ValueError('Enter a valid email address.')
        return value


class CreateUserIn(UserFields):
    password: str = Field(min_length=1, max_length=128)

    @field_validator('password', mode='before')
    @classmethod
    def password_text(cls, value):
        return _usable_password(value)


class UpdateUserIn(Wire):
    model_config = ConfigDict(extra='forbid')
    name: str | None = Field(default=None, min_length=1, max_length=160)
    email: str | None = Field(default=None, min_length=3, max_length=255)
    phone: str | None = Field(default=None, max_length=40)
    role: Role | None = None
    active: bool | None = None
    receives_auto_assign: bool | None = None
    on_leave: bool | None = None
    reassign_to_user_id: str | None = Field(default=None, max_length=36)

    @field_validator('role', mode='before')
    @classmethod
    def role_word(cls, value):
        return _role_word(value)

    @field_validator('name', mode='before')
    @classmethod
    def name_text(cls, value):
        return UserFields.name_text(value)

    @field_validator('phone', mode='before')
    @classmethod
    def phone_text(cls, value):
        return _clean_phone(value)

    @field_validator('email', mode='before')
    @classmethod
    def email_text(cls, value):
        return UserFields.email_text(value)


class PasswordIn(Wire):
    model_config = ConfigDict(extra='forbid')
    password: str = Field(min_length=1, max_length=128)

    @field_validator('password', mode='before')
    @classmethod
    def password_text(cls, value):
        return _usable_password(value)


class IntakeOwnerIn(Wire):
    recruiter_id: str | None = Field(default=None, max_length=36)
    auto_ingest: StrictBool | None = None


@router.get("/intake-accounts")
def intake_accounts(response: Response, db: Session = Depends(get_db), user: User = Depends(admin)):
    response.headers["Cache-Control"] = "no-store"
    rows = []
    for account in db.scalars(select(MailAccount).where(MailAccount.disconnected_at.is_(None)).order_by(MailAccount.address)):
        rows.append({"kind": "email", "id": account.id, "label": account.address, "recruiterId": account.recruiter_id,
                     "autoIngest": account.auto_ingest, "lastActivityAt": account.last_sync_at,
                     "workerSeenAt": account.worker_seen_at, "hasError": bool(account.last_error)})
    for line in db.scalars(select(WhatsAppChannel).where(WhatsAppChannel.enabled.is_(True)).order_by(WhatsAppChannel.display_number)):
        rows.append({"kind": "whatsapp", "id": line.phone_number_id, "label": line.display_number or line.phone_number_id,
                     "recruiterId": line.recruiter_id, "autoIngest": line.auto_ingest,
                     "lastActivityAt": line.last_received_at, "workerSeenAt": line.worker_seen_at,
                     "hasError": bool(line.last_error)})
    return rows


@router.patch("/intake-accounts/{kind}/{source_id}")
def assign_intake_owner(kind: str, source_id: str, body: IntakeOwnerIn, db: Session = Depends(get_db), user: User = Depends(admin)):
    if kind == "email":
        query = select(MailAccount).where(MailAccount.id == source_id, MailAccount.disconnected_at.is_(None))
    elif kind == "whatsapp":
        query = select(WhatsAppChannel).where(WhatsAppChannel.phone_number_id == source_id, WhatsAppChannel.enabled.is_(True))
    else:
        raise HTTPException(404, "Unknown intake channel.")
    account = db.scalar(query.with_for_update())
    if account is None:
        raise HTTPException(404, "This account is no longer connected.")
    if body.recruiter_id:
        recruiter = db.get(User, body.recruiter_id)
        if not recruiter or not recruiter.active or recruiter.role != Role.staff:
            raise HTTPException(422, "Select an active recruiter.")
    if not body.model_fields_set or ("auto_ingest" in body.model_fields_set and body.auto_ingest is None):
        raise HTTPException(422, "Choose a recruiter or set automatic intake on or off.")
    changes = {}
    if "recruiter_id" in body.model_fields_set:
        changes.update(previousRecruiterId=account.recruiter_id, recruiterId=body.recruiter_id)
        account.recruiter_id = body.recruiter_id
    if body.auto_ingest is not None:
        changes.update(previousAutoIngest=account.auto_ingest, autoIngest=body.auto_ingest)
        account.auto_ingest = body.auto_ingest
    db.add(AuditEntry(actor_id=user.id, action="Updated intake account", entity_type=kind, entity_id=source_id, meta=changes))
    db.commit()
    return {"recruiterId": account.recruiter_id, "autoIngest": account.auto_ingest}


@router.get('', response_model=list[UserOut])
def list_users(response: Response, db: Session = Depends(get_db), user: User = Depends(admin)):
    response.headers['Cache-Control'] = 'no-store'
    return list(db.scalars(select(User).where(not_deleted_user()).order_by(User.name, User.id)))


@router.post('', response_model=UserOut, status_code=201)
def create(body: CreateUserIn, db: Session = Depends(get_db), user: User = Depends(admin)):
    return user_admin.create_user(db, user, body.model_dump())


@router.patch('/{user_id}', response_model=UserOut)
def update(user_id: str, body: UpdateUserIn, db: Session = Depends(get_db), user: User = Depends(admin)):
    values = body.model_dump(exclude_unset=True)
    if any(value is None and key not in ('phone', 'reassign_to_user_id') for key, value in values.items()):
        raise HTTPException(422, 'Name, email, role and availability cannot be left empty.')
    return user_admin.update_user(db, user, user_id, values)


@router.delete('/{user_id}')
def delete(user_id: str, reassign_to: str | None = Query(default=None, alias='reassignTo', max_length=36),
           leave_unassigned: bool = Query(default=False, alias='leaveUnassigned'),
           db: Session = Depends(get_db), user: User = Depends(admin)):
    """Delete a Recruiter's account (Admin and MD only; never an Admin, an MD or yourself). See `user_admin.delete_user`."""
    return user_admin.delete_user(db, user, user_id, reassign_to, leave_unassigned)


@router.get('/{user_id}/delete-summary')
def delete_summary(user_id: str, db: Session = Depends(get_db), user: User = Depends(admin)):
    """What deleting this person would move (candidates, open tasks, leads), for the confirmation dialog."""
    return user_admin.delete_summary(db, user_id)


@router.post('/{source_id}/merge-into/{target_id}')
def merge_into(source_id: str, target_id: str, dry_run: bool = Query(default=True, alias='dryRun'),
               db: Session = Depends(get_db), user: User = Depends(admin)):
    """Merge a duplicate account into the person's real account (Admin and MD only). `dryRun=true` (the default) answers what WOULD move
    without changing anything; `dryRun=false` moves it all in one transaction and soft-deletes the duplicate. See `account_merge.merge`."""
    from app.services import account_merge
    if len(source_id) > 36 or len(target_id) > 36:
        raise HTTPException(404, 'User not found.')
    return account_merge.merge(db, user, source_id, target_id, dry_run=dry_run)


@router.post('/{user_id}/password')
def password(user_id: str, body: PasswordIn, db: Session = Depends(get_db), user: User = Depends(admin)):
    return user_admin.reset_password(db, user, user_id, body.password)


@router.post('/{user_id}/force-logout')
def logout(user_id: str, db: Session = Depends(get_db), user: User = Depends(admin)):
    return user_admin.force_logout(db, user, user_id)


@router.get('/{user_id}/audit')
def audit(user_id: str, response: Response, limit: int = Query(50, ge=1, le=100),
          before: str | None = None, db: Session = Depends(get_db), user: User = Depends(admin)):
    statement = select(AuditEntry).where(or_(AuditEntry.actor_id == user_id,
        (AuditEntry.entity_type == 'user') & (AuditEntry.entity_id == user_id)))
    if before is not None:
        try:
            timestamp, identifier = before.rsplit('|', 1)
            timestamp = datetime.fromisoformat(timestamp)
            if not identifier or len(identifier) > 36:
                raise ValueError()
        except (ValueError, TypeError):
            raise HTTPException(422, 'We could not load more history. Reload the page and try again.')
        statement = statement.where(or_(AuditEntry.at < timestamp,
            (AuditEntry.at == timestamp) & (AuditEntry.id < identifier)))
    known, rows = parallel_reads(
        db,
        lambda session: session.scalar(select(User.id).where(User.id == user_id)) is not None,
        lambda session: list(session.scalars(statement.order_by(AuditEntry.at.desc(), AuditEntry.id.desc()).limit(limit + 1))),
    )
    if not known:
        raise HTTPException(404, 'User not found.')
    response.headers['Cache-Control'] = 'no-store'
    return {'items': [{'id': row.id, 'actorId': row.actor_id, 'action': row.action,
        'target': row.target, 'entityType': row.entity_type, 'entityId': row.entity_id,
        'meta': row.meta or {}, 'at': row.at.isoformat()} for row in rows[:limit]],
        'nextBefore': f'{rows[limit - 1].at.isoformat()}|{rows[limit - 1].id}' if len(rows) > limit else None}
