"""Traveller numbers: the ONLY ID the agency shows, and only on the Travelled screen (and its exports).

    CI 01, CI 02, ... CI 94 ... CI 100

The number is not stored and not handed out: it is the candidate's RANK among everybody who has travelled, by date of travel, worked
out when the Travelled list is read (``traveller_numbers``).  So it is correct by construction:

* contiguous: with 94 travelled candidates the numbers are exactly CI 01 .. CI 94, never a gap and never a number above the count;
* by date of travel: the earliest flight is CI 01.  Edit a travel date and the numbers follow the dates at once;
* it follows the data: a placement that is reopened or removed (no longer deployed), or a candidate who is deleted, drops out and
  everybody after them moves up by one, in the same moment, with nothing to repair and nothing to renumber.

Why the old scheme could not stay right: the number used to be written once, when the air-ticket stage was completed, taken from a
counter that only ever went up, and never changed after that.  A person whose ticket stage was reopened, whose candidate was
removed, or whose travel date was edited kept the number they were given (the counter had already moved on), so the list showed
holes (CI 12 missing) and numbers above the count (CI 96 with 94 travelled), and a later-completed ticket for an earlier flight sat
out of date order.  Numbers also depended on the order people were *recorded*, not on when they flew.

The columns ``crm_candidates.traveller_id`` and the counter table ``crm_traveller_id_counters`` stay in the database (nothing is
dropped), but nothing writes them any more and no screen reads them, except as a tie-break (below) so that two people with the
same travel date keep the order the old numbers gave them.

Who counts: every candidate with at least one deployed placement, whoever may look at the list (a recruiter who sees only their
own travellers still sees the agency-wide number).  A candidate with several deployed placements is one traveller, dated by the
earliest.  A placement with no usable travel date is dated by the day its air-ticket stage was completed (India time), as the old
numbering did; with neither, it is numbered after everybody who has a date.
"""
from __future__ import annotations

import re
from datetime import date, datetime
from typing import Iterable
from zoneinfo import ZoneInfo

from sqlalchemy import func, select
from sqlalchemy.orm import Session

PREFIX = "CI"
_DAY = re.compile(r"^\d{4}-\d{2}-\d{2}$")
_LEGACY = re.compile(r"^CI (\d+)$")
_INDIA = ZoneInfo("Asia/Kolkata")


def format_traveller_id(serial: int) -> str:
    """Format a positive serial as the public traveller number (``CI 07``; it simply grows wider after ``CI 99``: ``CI 100``)."""
    if serial < 1:
        raise ValueError("Traveller serial must be positive.")
    return f"{PREFIX} {serial:02d}"


def _real_day(value) -> str | None:
    """A stored travel date is free text from the stage form: only a real calendar day (YYYY-MM-DD) counts."""
    if not isinstance(value, str) or not _DAY.fullmatch(value):
        return None
    try:
        return date.fromisoformat(value).isoformat()
    except ValueError:
        return None


def _legacy_serial(value) -> int | None:
    match = _LEGACY.fullmatch(value or "")
    return int(match.group(1)) if match else None


def rank_travellers(placements: Iterable[tuple]) -> dict[str, int]:
    """{candidate id: serial 1..N} from (candidate_id, travel_date text | None, ticket completed_at | None, old stored number | None).

    One entry per placement; a candidate with several is dated by the earliest.  Order: travel date (or, failing that, the day the
    ticket stage was completed), then the old stored number, then the completion time, then the candidate id, so a rerun always gives
    the same answer and the result is exactly 1..N for N distinct candidates."""
    best: dict[str, tuple] = {}
    for candidate_id, travel_date, completed_at, stored in placements:
        day = _real_day(travel_date)
        if day is None and isinstance(completed_at, datetime):
            day = (completed_at.astimezone(_INDIA) if completed_at.tzinfo else completed_at).date().isoformat()
        legacy = _legacy_serial(stored)
        key = (day is None, day or "", legacy is None, legacy or 0, completed_at is None,
               completed_at.isoformat() if isinstance(completed_at, datetime) else "", candidate_id)
        if candidate_id not in best or key < best[candidate_id]:
            best[candidate_id] = key
    return {candidate_id: number for number, (_, candidate_id) in enumerate(sorted((key, cid) for cid, key in best.items()), 1)}


def traveller_numbers(db: Session) -> dict[str, str]:
    """{candidate id: "CI 07"} for every candidate with a deployed placement, numbered 1..N by date of travel (see the module docstring).

    One small statement over ALL deployed placements, never filtered by who is asking."""
    from app.db.models import Application, ApplicationStage, ApplicationStatus, Candidate
    from app.domain.stages import TOTAL_STAGES
    ranked = select(
        ApplicationStage.application_id.label("application_id"), ApplicationStage.data.label("data"),
        ApplicationStage.completed_at.label("completed_at"), ApplicationStage.reopened_reason.label("reopened_reason"),
        func.row_number().over(partition_by=ApplicationStage.application_id, order_by=ApplicationStage.attempt.desc()).label("rank"),
    ).where(ApplicationStage.stage == TOTAL_STAGES).subquery()
    # The air-ticket record of a placement is its latest attempt, and only while that attempt is not reopened (the same rule the Travelled list uses).
    ticket = select(ranked.c.application_id, ranked.c.data, ranked.c.completed_at).where(
        ranked.c.rank == 1, ranked.c.reopened_reason.is_(None)).subquery()
    rows = db.execute(
        select(Application.candidate_id, ticket.c.data["travelDate"].as_string(), ticket.c.completed_at, Candidate.traveller_id)
        .select_from(Application).join(Candidate, Candidate.id == Application.candidate_id)
        .outerjoin(ticket, ticket.c.application_id == Application.id)
        .where(Application.status == ApplicationStatus.deployed)).all()
    return {candidate_id: format_traveller_id(serial) for candidate_id, serial in rank_travellers(rows).items()}
