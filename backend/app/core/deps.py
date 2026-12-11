"""Request dependencies: who is signed in, and what they may touch."""

from __future__ import annotations

import time
from datetime import datetime, timezone

from fastapi import Cookie, Depends, HTTPException, status
from sqlalchemy import event, inspect, select
from sqlalchemy.engine import Engine
from sqlalchemy.orm import Session, make_transient_to_detached, object_session

from app.core.roles import is_admin_level
from app.core.security import SESSION_COOKIE
from app.db.models import Application, Candidate, Role, Session as SessionRow, User
from app.db.session import get_db


# Who is signed in is looked up on every request, which costs a full database round trip (150-350 ms
# against a hosted database). A short-lived in-process memo removes it from the hot path. Any write to
# the account or session tables, from any code path in this process, empties it first, so sign-out,
# deactivation, role changes and force-logout still take effect at once; another process (the CLI,
# a second server) is picked up within AUTH_CACHE_SECONDS. The page polls every 10-30 s, so a 10 s memo
# expired before most polls and each paid the lookup again; 30 s keeps an active desk on the memo.
AUTH_CACHE_SECONDS = 30
_AUTH_CACHE_LIMIT = 500
_AUTH_TABLES = ("auth_sessions", "auth_users")
_AUTH_CACHE: dict[str, tuple[float, datetime, dict]] = {}


@event.listens_for(Engine, "before_cursor_execute")
def _forget_signins_on_account_writes(conn, cursor, statement, parameters, context, executemany):
    head = statement.lstrip()[:6].upper()
    if head in {"INSERT", "UPDATE", "DELETE"} and any(table in statement for table in _AUTH_TABLES):
        _AUTH_CACHE.clear()
    elif head in {"DROP S", "TRUNCA"}:
        _AUTH_CACHE.clear()


def forget_signins() -> None:
    """Empty the sign-in memo now (account administration calls this right after its commit, see user_admin)."""
    _AUTH_CACHE.clear()


def _snapshot(user: User) -> dict:
    return {attr.key: getattr(user, attr.key) for attr in inspect(User).column_attrs}


def remember_signin(session_id: str, expires_at: datetime, user: User) -> None:
    """Seed the memo for a session created in this process (sign-in), so its first request skips the lookup.

    Call after the commit that created the session: that commit's INSERT empties the memo.
    """
    if len(_AUTH_CACHE) >= _AUTH_CACHE_LIMIT:
        _AUTH_CACHE.clear()
    _AUTH_CACHE[session_id] = (time.monotonic(), expires_at, _snapshot(user))


def _restore(db: Session, values: dict) -> User:
    user = User(**values)
    make_transient_to_detached(user)
    return db.merge(user, load=False)


def current_user(
    db: Session = Depends(get_db),
    crm_session: str | None = Cookie(default=None, alias=SESSION_COOKIE),
) -> User:
    if not crm_session:
        raise HTTPException(status.HTTP_401_UNAUTHORIZED, "Not signed in")

    remembered = _AUTH_CACHE.get(crm_session)
    if remembered and time.monotonic() - remembered[0] < AUTH_CACHE_SECONDS and remembered[1] > datetime.now(timezone.utc):
        return _restore(db, remembered[2])

    result = db.execute(
        select(SessionRow, User)
        .outerjoin(User, User.id == SessionRow.user_id)
        .where(SessionRow.id == crm_session)
    ).one_or_none()
    if result is None:
        raise HTTPException(status.HTTP_401_UNAUTHORIZED, "Session not found")

    row, user = result
    if row.expires_at <= datetime.now(timezone.utc):
        from app.services.staff_activity import logout_session
        logout_session(db, row.id)
        db.commit()
        raise HTTPException(status.HTTP_401_UNAUTHORIZED, "Session expired")

    if user is None or not user.active:
        # Deactivating an account takes effect immediately, including for anyone
        # already holding a session.
        raise HTTPException(status.HTTP_401_UNAUTHORIZED, "Account is not active")

    if len(_AUTH_CACHE) >= _AUTH_CACHE_LIMIT:
        _AUTH_CACHE.clear()
    _AUTH_CACHE[crm_session] = (time.monotonic(), row.expires_at, _snapshot(user))
    return user


def require_role(*roles: Role):
    """Allow only these roles. Naming Role.admin also lets an MD (stored as `manager`) in: an MD has every
    privilege an Admin has, so a route can never grant the Admin role without the MD role by accident."""
    allowed = set(roles)
    if Role.admin in allowed:
        allowed.add(Role.manager)

    def dependency(user: User = Depends(current_user)) -> User:
        if user.role not in allowed:
            raise HTTPException(
                status.HTTP_403_FORBIDDEN, "Your role does not allow this action"
            )
        return user

    return dependency


def require_admin_level():
    """The dependency for everything an Admin may do: an Admin or an MD."""
    return require_role(Role.admin, Role.manager)


def candidate_work_refusal(db: Session | None, candidate, user: User) -> str | None:
    """Why `user` may not work this candidate, or None when they may.

    Reading a candidate is open to every signed-in user (PRD: every staff member sees the whole Data Bank).
    Working one (edit details, upload or replace documents, record the initial call, save / complete
    stages, edit the application form, map or unmap) belongs to the recruiter the candidate is
    assigned to. Admin and MD (PRD role table: "work any candidate") may work any candidate, and an
    admin can hand a candidate to someone else at any time.
    """
    if is_admin_level(user):
        return None
    owner_id = getattr(candidate, "owner_id", None)
    if owner_id is not None and owner_id == user.id:
        return None
    if owner_id is None:
        return "This candidate has no recruiter yet. Only an MD or an admin can work on it."
    session = db if db is not None else object_session(candidate)
    name = session.scalar(select(User.name).where(User.id == owner_id)) if session is not None else None
    return f"This candidate is assigned to {name or 'another recruiter'}. Only they, an MD or an admin can work on it."


def ensure_can_work_candidate(candidate, user: User, db: Session | None = None) -> None:
    """The one rule behind every candidate write. The UI mirrors it; this is the source of truth."""
    refusal = candidate_work_refusal(db, candidate, user)
    if refusal:
        raise HTTPException(status.HTTP_403_FORBIDDEN, refusal)


def candidate_edit_refusal(db: Session | None, candidate, user: User) -> str | None:
    """Why `user` may not EDIT this candidate's profile or documents, or None when they may.

    The owner's rule: in the Data Bank a recruiter has the same edit access as an Admin or MD. So on top of the work
    rule above, any recruiter may edit a candidate who is in the Data Bank (no active or deployed placement), whoever
    owns them. Read on the server, never taken from the client. Process work (calls, stages, mapping, assigning) still
    follows `candidate_work_refusal`.
    """
    if is_admin_level(user):
        return None
    owner_id = getattr(candidate, "owner_id", None)
    if owner_id is not None and owner_id == user.id:
        return None
    session = db if db is not None else object_session(candidate)
    if session is not None:
        from app.services.candidate_search import in_data_bank
        if session.scalar(select(Candidate.id).where(Candidate.id == candidate.id, in_data_bank(Candidate))) is not None:
            return None
    return candidate_work_refusal(session, candidate, user)


def ensure_can_edit_candidate(candidate, user: User, db: Session | None = None) -> None:
    """Profile and document edits: the work rule, plus any recruiter on a Data Bank candidate (see `candidate_edit_refusal`)."""
    refusal = candidate_edit_refusal(db, candidate, user)
    if refusal:
        raise HTTPException(status.HTTP_403_FORBIDDEN, refusal)


def ensure_can_work(db: Session, app: Application, user: User) -> None:
    """Admin and MD may work any candidate's stages; staff only their own. Enforced
    here as well as in the UI, because the UI is only a suggestion."""
    if is_admin_level(user):
        return
    ensure_can_work_candidate(db.get(Candidate, app.candidate_id), user, db)
