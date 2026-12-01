"""How an order is named: by its job and its company ("Welder · Al Noor Contracting"), never by a generated number.

Orders no longer carry a visible reference.  ``order_label`` is the one text rule; ``order_label_sql`` is the same rule as a
SQL expression for queries that already join the designation and the company.
"""
from __future__ import annotations

from sqlalchemy import func

SEPARATOR = " · "
FALLBACK = "Job"


def order_label(title: str | None, company: str | None) -> str:
    """"Designation · Company"; whichever part is missing is left out, and an order with neither is just "Job"."""
    parts = [text.strip() for text in (title, company) if text and text.strip()]
    return SEPARATOR.join(parts) or FALLBACK


def order_label_sql(title_column, company_column):
    """The SQL twin of ``order_label`` (NULL parts are skipped by ``concat_ws``; an empty result becomes the fallback)."""
    return func.coalesce(func.nullif(func.concat_ws(SEPARATOR, func.nullif(func.trim(title_column), ""),
                                                     func.nullif(func.trim(company_column), "")), ""), FALLBACK)
