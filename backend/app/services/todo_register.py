"""The client's own Excel format of the Daily Management Organizer (Care_India_Daily_Organizer): write it, and read it back in.

Sheet "Daily Task Register": one table, Module | Client / Vendor | Purpose / Task | To Whom to Contact | Remarks | Status (Pending / Completed).
Sheet "6 Modules & Activities": S.No | Module | Specific Activities (the module's own sub-areas joined with " • ").

Import (reading, nothing is written here): the module text is matched to one of the six modules ("Receivables / Payables" is placed under
Receivables with the combined name kept in the remarks, and reported), the status is Pending unless the cell says Completed, rows that cannot be
placed are listed with the reason instead of being guessed, and rows already on the sheet are reported as skipped. The workbook is read by the
same safe reader as the lead sheet (no formulas run, size and row limits).
"""
from __future__ import annotations

import re
from collections import Counter
from dataclasses import dataclass, field

from app.services import lead_parsing, lead_xlsx
from app.services.todo_sheet import (
    ACTIVITIES, LABELS, MAX_IMPORT_BYTES, MAX_IMPORT_ROWS, MODULE_HEADINGS, MODULE_WIDTHS, MODULES_SHEET, REGISTER_HEADINGS, REGISTER_SHEET,
    REGISTER_WIDTHS, SECTIONS,
)

LIMITS = {"client": 300, "purpose": 1000, "contact": 300, "remarks": 4000}
# The words a module can be written with (compared in lower case, "&" read as "and", words lightly stemmed).
ALIASES: dict[str, str] = {
    "recruitment": "recruitment", "recruitment follow up": "recruitment", "recruitment followup": "recruitment",
    "admin": "admin", "admin follow up": "admin", "admin followup": "admin", "administration": "admin",
    "meeting": "meetings", "meetings": "meetings", "meetings and appointments": "meetings", "meeting and appointment": "meetings",
    "appointments": "meetings", "meetings appointments": "meetings",
    "interview": "interviews", "interviews": "interviews",
    "receivable": "receivables", "receivables": "receivables",
    "payable": "payables", "payables": "payables",
}
COMPLETED = {"completed", "complete", "done", "closed", "finished"}
PENDING = {"pending", "open", "in progress", "not done", "to do"}


def norm(text: str) -> str:
    text = text.casefold().replace("&", " and ")
    return " ".join(re.sub(r"[^a-z0-9]+", " ", text).split())


def module_of(text: str) -> tuple[str | None, bool]:
    """(module key or None, True when the text names Receivables and Payables together)."""
    key = norm(text)
    if key in ALIASES:
        return ALIASES[key], False
    if "receivable" in key and "payable" in key:
        return "receivables", True
    return None, False


def status_of(text: str) -> str | None:
    key = norm(text)
    # the heading itself ("Pending / Completed") left in a cell is not an answer
    if not key:
        return "pending"
    if key in COMPLETED:
        return "completed"
    if key in PENDING:
        return "pending"
    return None


# ----------------------------------------------------------------------------------------------------------------------- writing

def register_workbook(rows: list[dict]) -> bytes:
    """The rows (as the report serialises them) in the client's workbook: the register first, then the six modules and their activities."""
    order = {s["key"]: i for i, s in enumerate(SECTIONS)}
    ordered = sorted(rows, key=lambda r: (order.get(r["section"], 99), r["workDate"], r.get("position", 0), r["id"]))
    body = [[LABELS[r["section"]], r["client"], r["purpose"], r["contact"], r["remarks"], "Completed" if r["status"] == "completed" else "Pending"] for r in ordered]
    modules = [[number, section["label"], " • ".join(section["activities"])] for number, section in enumerate(SECTIONS, 1)]
    head = {(0, c): lead_xlsx.BLUE_HEAD for c in range(len(REGISTER_HEADINGS))}
    return lead_xlsx.build_workbook([
        {"name": REGISTER_SHEET, "rows": [REGISTER_HEADINGS, *body], "widths": REGISTER_WIDTHS, "header": True, "freeze": True, "filter": True,
         "cell_styles": {**head, **{(r, c): lead_xlsx.WRAP for r in range(1, len(body) + 1) for c in range(len(REGISTER_HEADINGS))}}, "heights": {1: 38}},
        {"name": MODULES_SHEET, "rows": [MODULE_HEADINGS, *modules], "widths": MODULE_WIDTHS, "header": True, "freeze": True, "filter": False,
         "cell_styles": {(0, c): lead_xlsx.BLUE_HEAD for c in range(len(MODULE_HEADINGS))}, "heights": {1: 38}},
    ])


# ----------------------------------------------------------------------------------------------------------------------- reading

@dataclass
class Parsed:
    placed: list[dict] = field(default_factory=list)      # {"row", "section", "client", "purpose", "contact", "remarks", "status", "note"}
    unplaced: list[dict] = field(default_factory=list)    # {"row", "module", "reason", "client", "purpose"}
    notes: list[str] = field(default_factory=list)


def _heading_map(cells: list[str]) -> dict[str, int] | None:
    """Column positions by heading, or None when this row is not the register's heading row."""
    found: dict[str, int] = {}
    for index, cell in enumerate(cells):
        key = norm(cell)
        if key == "module":
            found["module"] = index
        elif key in ("client vendor", "client", "client or vendor"):
            found["client"] = index
        elif key in ("purpose task", "purpose", "task"):
            found["purpose"] = index
        elif key in ("to whom to contact", "contact", "whom to contact"):
            found["contact"] = index
        elif key == "remarks":
            found["remarks"] = index
        elif key.startswith("status"):
            found["status"] = index
        elif key == "activity":
            found["activity"] = index
    return found if {"module", "client", "purpose", "contact", "remarks"} <= set(found) else None


def parse_register(data: bytes) -> Parsed:
    """Read the client's workbook. Raises LeadFileError (with a sentence for the person) when the file is not usable."""
    if not data:
        raise lead_parsing.LeadFileError("unsupported_file", "The file is empty.")
    if len(data) > MAX_IMPORT_BYTES:
        raise lead_parsing.LeadFileError("file_too_large", "The workbook is larger than 5 MB. Import it in smaller parts.", 413)
    if not data.startswith(b"PK\x03\x04"):
        raise lead_parsing.LeadFileError("unsupported_file", "This is not an Excel (.xlsx) workbook.")
    try:
        table = lead_parsing.read_xlsx(data, sheet_name=REGISTER_SHEET, max_rows=MAX_IMPORT_ROWS + 50, max_columns=40)
    except lead_parsing.LeadFileError as error:
        if error.message in ("Choose one of the workbook's worksheets.", "The selected worksheet could not be read."):
            raise lead_parsing.LeadFileError("wrong_sheet", f'The workbook has no sheet named "{REGISTER_SHEET}". Use the Care India Daily Organizer workbook.') from None
        raise
    numbered = list(enumerate(table, start=1))
    start = next(((i, _heading_map(cells)) for i, (_, cells) in enumerate(numbered) if _heading_map(cells)), None)
    if start is None:
        raise lead_parsing.LeadFileError("wrong_columns", "The sheet needs the headings Module, Client / Vendor, Purpose / Task, To Whom to Contact, Remarks and Status.")
    at, columns = start
    body = [(n, cells) for n, cells in numbered[at + 1:] if any(c.strip() for c in cells)]
    if len(body) > MAX_IMPORT_ROWS:
        raise lead_parsing.LeadFileError("too_many_rows", f"The sheet has {len(body):,} rows. Import at most {MAX_IMPORT_ROWS:,} at a time.")
    parsed = Parsed()
    for number, cells in body:
        def cell(name: str) -> str:
            index = columns.get(name)
            return " ".join(cells[index].split()) if index is not None and index < len(cells) else ""
        values = {name: (cells[columns[name]].replace("�", "").strip() if columns[name] < len(cells) else "") for name in LIMITS}  # U+FFFD: a symbol the sender's Excel lost
        module_text = cell("module")
        base = {"row": number, "module": module_text, "client": values["client"], "purpose": values["purpose"]}
        section, combined = module_of(module_text)
        if not module_text:
            parsed.unplaced.append({**base, "reason": "No module on this row."})
            continue
        if section is None:
            parsed.unplaced.append({**base, "reason": f"“{module_text}” is not one of the six modules."})
            continue
        status = status_of(cell("status")) if "status" in columns else "pending"
        if status is None:
            parsed.unplaced.append({**base, "reason": f"Status “{cell('status')}” must be Pending or Completed."})
            continue
        if not any(values.values()):
            parsed.unplaced.append({**base, "reason": "The row has no client, task, contact or remarks."})
            continue
        too_long = next((name for name, limit in LIMITS.items() if len(values[name]) > limit), None)
        if too_long:
            parsed.unplaced.append({**base, "reason": f"{ {'client': 'Client / Vendor', 'purpose': 'Purpose / Task', 'contact': 'To Whom to Contact', 'remarks': 'Remarks'}[too_long] } is longer than {LIMITS[too_long]} characters."})
            continue
        note = ""
        if combined:
            note = f"“{module_text}” placed under Receivables; the combined name is kept in Remarks."
            values["remarks"] = (values["remarks"] + "\n" if values["remarks"] else "") + f"[{module_text}]"
            if len(values["remarks"]) > LIMITS["remarks"]:
                values["remarks"] = values["remarks"][: LIMITS["remarks"]]
            parsed.notes.append(f"Row {number}: {note}")
        activity = ""
        if "activity" in columns:
            asked = cell("activity")
            activity = next((a for a in ACTIVITIES[section] if norm(a) == norm(asked)), "") if asked else ""
        parsed.placed.append({"row": number, "section": section, "activity": activity, **values, "status": status, "note": note})
    return parsed


def preview(parsed: Parsed, existing: set[tuple[str, str, str, str]]) -> dict:
    """What the dialog shows: how many rows go to each module, which are duplicates of lines already on the day, and the rows that cannot be placed."""
    fresh, skipped = [], []
    seen: set[tuple[str, str, str, str]] = set(existing)
    for row in parsed.placed:
        key = (row["section"], norm(row["client"]), norm(row["purpose"]), norm(row["contact"]))
        if key in seen:
            skipped.append({**row, "reason": "Already on this day's sheet."})
        else:
            seen.add(key)
            fresh.append(row)
    counts = Counter(row["section"] for row in fresh)
    return {
        "total": len(parsed.placed) + len(parsed.unplaced), "importable": len(fresh), "skipped": len(skipped), "unplaced": len(parsed.unplaced),
        "byModule": [{"key": s["key"], "label": s["label"], "count": counts.get(s["key"], 0)} for s in SECTIONS],
        "rows": [{"row": r["row"], "section": r["section"], "module": LABELS[r["section"]], "client": r["client"], "purpose": r["purpose"],
                  "contact": r["contact"], "remarks": r["remarks"], "status": r["status"], "note": r["note"]} for r in fresh],
        "skippedRows": [{"row": r["row"], "module": LABELS[r["section"]], "client": r["client"], "purpose": r["purpose"], "reason": r["reason"]} for r in skipped],
        "unplacedRows": parsed.unplaced, "notes": parsed.notes, "fresh": fresh,
    }
