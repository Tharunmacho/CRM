"""The internal key of a candidate row (``Candidate.ref``).

``ref`` is NOT NULL and unique, and old links, audit entries and imports still carry it, so every candidate row still has one. It is
NOT an identifier people see or use: the agency has no generated candidate ID any more (not the Data Bank ``CI-078``, not the
``CND-01092`` reference). New rows get an opaque random key, with no counter behind it, and no screen, message, invoice or export shows
it. A candidate is recognised by name, phone, passport and the like; the only number the agency reads is the Traveller number on the
Travelled screen (``app.services.traveller_id``).
"""
from __future__ import annotations

from uuid import uuid4


def new_candidate_ref() -> str:
    """A fresh, never-reused, meaningless key (``CND-`` plus 32 hex digits, 36 characters; the column holds 40)."""
    return f"CND-{uuid4().hex}"
