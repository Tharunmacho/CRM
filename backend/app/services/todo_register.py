"""The To Do in Excel: write a workbook with one sheet per box (that box's OWN columns, then Status) and read such a workbook back in.

Nothing is preset: a box's sheet has exactly the columns the Admin/MD defined for it. Reading is the other half of the same idea: a workbook's sheets are
matched to boxes by name ("Interviews", "3 Meetings & Appointments") or, for one sheet that carries a "Module" column (the client's own
"Daily Task Register"), row by row by that module. A heading that matches a column of the box fills it; a heading with no column yet is reported, and
the person may let the import CREATE those columns (text columns named after the headings) - this is how a client's workbook can start a box.
Nothing is written here: the workbook is read by the same safe reader as the lead sheet (no formulas run, size and row limits).
"""
from __future__ import annotations

import re
from collections import Counter
from datetime import date, datetime, timedelta
from dataclasses import dataclass, field

from app.services import lead_parsing, lead_xlsx
from app.services.todo_sheet import (
    LABELS, MAX_IMPORT_BYTES, MAX_IMPORT_ROWS, PRIORITY, SECTIONS, cell_value, clean_cell, legacy_text,
)

# The words a box can be written with (compared in lower case, "&" read as "and").
ALIASES: dict[str, str] = {
    "recruitment": "recruitment", "recruitment follow up": "recruitment", "recruitment followup": "recruitment",
    "admin": "admin", "admin follow up": "admin", "admin followup": "admin", "administration": "admin",
    "passport": "passport", "passports": "passport", "passport register": "passport",
    "meeting": "meetings", "meetings": "meetings", "meetings and appointments": "meetings", "meeting and appointment": "meetings",
    "appointments": "meetings", "meetings appointments": "meetings",
    "interview": "interviews", "interviews": "interviews",
    "receivable": "receivables", "receivables": "receivables",
    "payable": "payables", "payables": "payables",
    "priority": "priority",
}
# Headings that describe a line rather than hold its values: never made into columns.
SERIAL_HEADERS = {"s no", "sno", "sr no"}
PASSPORT_HEADINGS = ("S.NO.", "DOR", "NAME", "PP NO.", "PP EXP DT", "PP TYPE", "COMPANY NAME", "COUNTRY", "REF", "DOS", "REMARKS")
META = {*SERIAL_HEADERS, "employee", "date", "carried from", "overdue", "last changed by", "last changed at", "completed by", "completed at",
        "earlier entry", "module"}
COMPLETED = {"completed", "complete", "done", "closed", "finished"}
PENDING = {"pending", "open", "in progress", "not done", "to do"}


def norm(text: str) -> str:
    text = text.casefold().replace("&", " and ")
    return " ".join(re.sub(r"[^a-z0-9]+", " ", text).split())


def section_of(text: str) -> tuple[str | None, bool]:
    """(box key or None, True when the text names Receivables and Payables together). A leading number ("3 Meetings") is ignored."""
    key = re.sub(r"^\d+\s+", "", norm(text))
    if key in ALIASES:
        return ALIASES[key], False
    if "receivable" in key and "payable" in key:
        return "receivables", True
    return None, False


def status_of(text: str) -> str | None:
    key = norm(text)
    if not key:
        return "pending"
    if key in COMPLETED:
        return "completed"
    if key in PENDING:
        return "pending"
    return None


# ----------------------------------------------------------------------------------------------------------------------- writing

def register_workbook(rows: list[dict], columns: dict[str, list[dict]], with_who: bool = False, with_date: bool = False, *, priority: bool = False) -> bytes:
    """One sheet per box: [Employee], [Date], the box's own columns, Status. A box with no columns still gets its sheet (Status only)."""
    sections = (PRIORITY,) if priority else SECTIONS
    order = {s["key"]: i for i, s in enumerate(sections)}
    ordered = sorted(rows, key=lambda r: (order.get(r["section"], 99), r["workDate"], r.get("position", 0), r["id"]))
    sheets = []
    for section in sections:
        mine = columns.get(section["key"], [])
        head = [*(["SL.No"] if priority else []), *(["Employee"] if with_who else []), *(["Date"] if with_date else []), *(c["name"] for c in mine), "Status"]
        body = []
        for number, r in enumerate((r for r in ordered if r["section"] == section["key"]), 1):
            values = [cell_value(c, r["cells"].get(c["id"], "")) for c in mine]
            if not r["cells"] and r["legacy"] and mine:
                values[0] = legacy_text(r["legacy"])  # a line from before the columns existed keeps its words in the first column
            body.append([*([number] if priority else []), *([r["ownerName"]] if with_who else []), *([r["workDate"]] if with_date else []), *values,
                         "Completed" if r["status"] == "completed" else "Pending"])
        styles = {(0, c): lead_xlsx.BLUE_HEAD for c in range(len(head))}
        # Wrapped text everywhere except date cells: a style on a date replaces its date format (Excel then showed 46384, not 28 Dec 2026).
        styles.update({(i, c): lead_xlsx.WRAP for i, line in enumerate(body, 1) for c, value in enumerate(line) if not isinstance(value, date)})
        sheets.append({"name": section["label"], "rows": [head, *body], "widths": lead_xlsx.fit_widths([head, *body], 12, 60), "header": True,
                       "freeze": True, "filter": True, "cell_styles": styles, "heights": {1: 30}})
    return lead_xlsx.build_workbook(sheets)


# ----------------------------------------------------------------------------------------------------------------------- reading

@dataclass
class Parsed:
    placed: list[dict] = field(default_factory=list)      # {"row", "sheet", "section", "values": {heading: text}, "status", "note"}
    unplaced: list[dict] = field(default_factory=list)    # {"row", "sheet", "module", "reason", "summary"}
    notes: list[str] = field(default_factory=list)
    headings: dict[str, list[str]] = field(default_factory=dict)   # box -> the data headings seen for it, in the file's order


def _summary(values: dict[str, str]) -> str:
    return " | ".join(v for v in values.values() if v)[:120]


def _passport_date(value: str) -> str:
    if value.isascii() and value.isdecimal() and 20000 <= int(value) <= 80000:
        return (date(1899, 12, 30) + timedelta(days=int(value))).isoformat()
    for fmt in ("%d.%m.%Y", "%d.%m.%y", "%d/%m/%Y", "%d/%m/%y"):
        try:
            return datetime.strptime(value, fmt).date().isoformat()
        except ValueError:
            continue
    return value


def _serial_number(value) -> float | None:
    try:
        return float(str(value or "").replace(",", "").strip())
    except ValueError:
        return None


def passport_order(rows: list[dict], columns: list[dict]) -> list[dict]:
    """The Passport register as the screen shows it: highest S.No first; rows without a number last, in their own order."""
    serial = next((column["id"] for column in columns if re.sub(r"[^a-z0-9]", "", str(column.get("name", "")).lower()) == "sno"), None)
    if not serial:
        return list(rows)
    def key(row: dict):
        number = _serial_number(row["cells"].get(serial, ""))
        return (1, 0.0) if number is None else (0, -number)
    return sorted(rows, key=key)


def passport_workbook(rows: list[dict], columns: list[dict]) -> bytes:
    rows = passport_order(rows, columns)
    index = column_index({"passport": columns})["passport"]
    ordered = [index.get(norm(heading)) for heading in PASSPORT_HEADINGS]
    body = [
        [cell_value(column, row["cells"].get(column["id"], "")) if column else "" for column in ordered]
        for row in rows
    ]
    table = [list(PASSPORT_HEADINGS), *body]
    return lead_xlsx.build_workbook([{"name": "Sheet1", "rows": table, "header": True, "freeze": True,
                                     "filter": True, "widths": lead_xlsx.fit_widths(table, 12, 60)}])


def parse_workbook(data: bytes, *, priority: bool = False) -> Parsed:
    """Read a workbook. Raises LeadFileError (with a sentence for the person) when the file is not usable at all."""
    if not data:
        raise lead_parsing.LeadFileError("unsupported_file", "The file is empty.")
    if len(data) > MAX_IMPORT_BYTES:
        raise lead_parsing.LeadFileError("file_too_large", "The workbook is larger than 5 MB. Import it in smaller parts.", 413)
    if not data.startswith(b"PK\x03\x04"):
        raise lead_parsing.LeadFileError("unsupported_file", "This is not an Excel (.xlsx) workbook.")
    parsed = Parsed()
    used = 0
    names = lead_parsing.workbook_sheets(data)
    for sheet_name in names:
        sheet_box, _ = section_of(sheet_name)
        if priority:
            if sheet_box is None and len(names) == 1:
                sheet_box = "priority"
            if sheet_box != "priority":
                continue
        elif sheet_box == "priority":
            continue
        try:
            table = lead_parsing.read_xlsx(data, sheet_name=sheet_name, max_rows=MAX_IMPORT_ROWS + 50, max_columns=40)
        except lead_parsing.LeadFileError:
            parsed.notes.append(f'Sheet "{sheet_name}" could not be read and was skipped.')
            continue
        numbered = [(n, cells) for n, cells in enumerate(table, start=1) if any(c.strip() for c in cells)]
        if not numbered:
            continue
        head_number, head = numbered[0]
        heads = [" ".join(h.split()) for h in head]
        keys = [norm(h) for h in heads]
        if not priority and sheet_box is None and keys[:len(PASSPORT_HEADINGS)] == [norm(h) for h in PASSPORT_HEADINGS]:
            sheet_box = "passport"
        module_at = keys.index("module") if not priority and "module" in keys else None
        if not priority and "specific activities" in keys:
            parsed.notes.append(f'Sheet "{sheet_name}" only lists activities, so it was not imported; columns are defined in the To Do itself.')
            continue
        if sheet_box is None and module_at is None:
            parsed.notes.append(f'Sheet "{sheet_name}" is not named after a box and has no Module column, so it was skipped.')
            continue
        if priority:
            status_at = keys.index("status") if "status" in keys else None
            meta = {"sl no", "slno"}
        else:
            status_at = next((i for i, k in enumerate(keys) if k.startswith("status")), None)
            meta = META - SERIAL_HEADERS if sheet_box == "passport" else META
        data_at = [i for i, k in enumerate(keys) if heads[i] and k not in meta and i != status_at]
        body = numbered[1:]
        if len(body) > MAX_IMPORT_ROWS:
            raise lead_parsing.LeadFileError("too_many_rows", f"Sheet \"{sheet_name}\" has {len(body):,} rows. Import at most {MAX_IMPORT_ROWS:,} at a time.")
        used += 1
        for number, cells in body:
            def at(i: int | None) -> str:
                return cells[i].replace("�", "").strip() if i is not None and i < len(cells) else ""  # U+FFFD: a symbol the sender's Excel lost
            values = {heads[i]: at(i) for i in data_at}
            base = {"row": number, "sheet": sheet_name, "module": at(module_at), "summary": _summary(values)}
            section, combined = (section_of(at(module_at)) if module_at is not None else (sheet_box, False))
            if module_at is not None and not at(module_at):
                if sheet_box is None:
                    parsed.unplaced.append({**base, "reason": "No module on this row."})
                    continue
                section = sheet_box
            if section == "priority" and not priority:
                continue
            if section is None:
                parsed.unplaced.append({**base, "reason": f"“{at(module_at)}” is not one of the six boxes."})
                continue
            status = status_of(at(status_at)) if status_at is not None else "pending"
            if status is None:
                parsed.unplaced.append({**base, "reason": f"Status “{at(status_at)}” must be Pending or Completed."})
                continue
            if section == "passport":
                for heading, value in values.items():
                    if norm(heading) in {"dor", "pp exp dt", "dos"} and value:
                        values[heading] = _passport_date(value)
            if not any(values.values()):
                parsed.unplaced.append({**base, "reason": "The row has nothing in it."})
                continue
            note = ""
            if combined:
                note = f"“{at(module_at)}” placed under Receivables."
                parsed.notes.append(f"Row {number}: {note}")
            parsed.placed.append({"row": number, "sheet": sheet_name, "section": section, "values": values, "status": status, "note": note})
            seen = parsed.headings.setdefault(section, [])
            seen.extend(h for h in data_at_names(heads, data_at) if h not in seen)
    if used == 0:
        if priority:
            raise lead_parsing.LeadFileError("wrong_sheet", "Choose a workbook with a Priority sheet or a single unnamed box sheet.")
        raise lead_parsing.LeadFileError("wrong_sheet", "No sheet is named after a box (Recruitment Follow-up, Admin Follow-up, Meetings & Appointments, Interviews, Receivables, Payables) "
                                                       "and none has a Module column.")
    return parsed


def data_at_names(heads: list[str], indexes: list[int]) -> list[str]:
    return [heads[i] for i in indexes]


def column_index(columns: dict[str, list[dict]]) -> dict[str, dict[str, dict]]:
    return {key: {norm(c["name"]): c for c in cols} for key, cols in columns.items()}


def passport_identity(values: dict[str, str]) -> tuple | None:
    fields = {norm(heading).replace(" ", ""): value for heading, value in values.items() if value}
    name = next((fields[key] for key in ("name", "candidate", "candidatename", "nameofthecandidate") if key in fields), "")
    number = next((fields[key] for key in ("ppno", "passportno", "passportnumber", "passport") if key in fields), "")
    name = norm(name)
    number = re.sub(r"[^a-z0-9]", "", number.casefold())
    return ("passport", name, number) if name and number else None


def row_key(section: str, values: dict[str, str]) -> tuple:
    identity = passport_identity(values) if section == "passport" else None
    return identity or (section, tuple(sorted((norm(h), norm(v)) for h, v in values.items() if v)))


def plan(parsed: Parsed, columns: dict[str, list[dict]], existing: set[tuple], create: bool) -> dict:
    """What the dialog shows (and what the commit does): per box how many lines are importable, which columns are missing, duplicates, refusals.
    With `create`, a heading with no column yet counts as a column that will be created (text); without it that heading's values are left out."""
    sections = (PRIORITY,) if "priority" in columns else SECTIONS
    index = column_index(columns)
    fresh, skipped = [], []
    unplaced = list(parsed.unplaced)
    notes = list(parsed.notes)
    missing: dict[tuple[str, str], int] = {}
    seen = set(existing)
    for row in parsed.placed:
        section, mine = row["section"], index.get(row["section"], {})
        cells, extra, left_out, problems = {}, {}, [], []
        for heading, text in row["values"].items():
            if not text:
                continue
            column = mine.get(norm(heading))
            if column is None:
                missing[(section, heading)] = missing.get((section, heading), 0) + 1
                if create:
                    extra[heading] = text
                else:
                    left_out.append(heading)
                continue
            try:
                cells[column["id"]] = clean_cell(column, text)
            except ValueError as error:
                problems.append(str(error))
        base = {"row": row["row"], "sheet": row["sheet"], "module": LABELS[section], "summary": _summary(row["values"])}
        if problems:
            unplaced.append({**base, "reason": problems[0]})
            continue
        if not cells and not extra:
            what = ", ".join(f"“{h}”" for h in left_out)
            unplaced.append({**base, "reason": f"No column for {what} in {LABELS[section]} yet." if what else "The row has nothing in it."})
            continue
        values = row["values"]
        retained = values if create else {h: v for h, v in values.items() if h not in left_out}
        identity = passport_identity(values) if section == "passport" else None
        key = identity or row_key(section, retained)
        if key in seen:
            reason = "This candidate and passport number are already in the register or workbook." if identity else "Already on this day's sheet."
            skipped.append({**base, "reason": reason})
            continue
        seen.add(key)
        fresh.append({**row, "cells": cells, "extra": extra, "leftOut": left_out})
    for key in {(section, h) for section, hs in parsed.headings.items() for h in hs if norm(h) not in index.get(section, {})}:
        missing.setdefault(key, 0)
    counts = Counter(r["section"] for r in fresh)
    if not create:
        skipped_headings = sorted({h for r in fresh for h in r["leftOut"]})
        if skipped_headings:
            notes.append("Left out (no column yet): " + ", ".join(skipped_headings) + ".")
    return {
        "total": len(parsed.placed) + len(parsed.unplaced), "importable": len(fresh), "skipped": len(skipped), "unplaced": len(unplaced),
        "byModule": [{"key": s["key"], "label": s["label"], "count": counts.get(s["key"], 0)} for s in sections],
        "missingColumns": [{"section": s["key"], "label": s["label"], "name": h, "rows": missing[(s["key"], h)]}
                           for s in sections for h in parsed.headings.get(s["key"], []) if (s["key"], h) in missing],
        "rows": [{"row": r["row"], "section": r["section"], "module": LABELS[r["section"]], "summary": _summary(r["values"]), "status": r["status"], "note": r["note"]} for r in fresh],
        "skippedRows": skipped, "unplacedRows": unplaced, "notes": notes, "fresh": fresh,
    }


def kind_for(texts: list[str]) -> str:
    """The type of a column made from a heading: long text when its values are long or have line breaks, otherwise text."""
    return "longtext" if any(len(t) > 200 or "\n" in t for t in texts) else "text"
