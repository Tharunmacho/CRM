"""A small styled .xlsx writer (stdlib only) for the Lead sheet's downloads: import reports and the lead export.

What `report_exports.xlsx_rows` does not give: a bold, filled header row, frozen header, auto-filter, column widths, real
Excel dates with a date format, and phone numbers / ids kept as TEXT (so Excel never shows 9.19E+11 or drops a leading + or 0).
Every string is written as an inline string cell, which Excel never evaluates, so a value like `=cmd|...` stays text.
"""
from __future__ import annotations

import re
from datetime import date, datetime, timezone
from decimal import Decimal
from html import escape
from io import BytesIO
from zipfile import ZIP_DEFLATED, ZipFile
from zoneinfo import ZoneInfo

from app.core.config import get_settings

# Cell styles (cellXfs indexes in styles.xml below).
DEFAULT, HEADER, DATE, DATETIME, TEXT, WRAP, BOLD, GRID = 0, 1, 2, 3, 4, 5, 6, 7
# Form-style sheets (see `cell_styles` below): a big centred title, a shaded section line, a shaded bordered table heading, a centred bordered cell.
TITLE, SECTION, GRID_HEAD, GRID_CENTER = 8, 9, 10, 11
# A cell the reader types into (yellow, two decimals), a computed money cell (two decimals) and a plain two-decimal number.
INPUT, MONEY, NUMBER2 = 12, 13, 14
# A white bold heading on a blue band (the client's own Daily Task Register sheet).
BLUE_HEAD = 15

NS = "http://schemas.openxmlformats.org/spreadsheetml/2006/main"
STYLES = (
    f'<?xml version="1.0" encoding="UTF-8"?><styleSheet xmlns="{NS}">'
    '<numFmts count="2"><numFmt numFmtId="164" formatCode="dd\\ mmm\\ yyyy"/><numFmt numFmtId="165" formatCode="dd\\ mmm\\ yyyy\\ hh:mm"/></numFmts>'
    '<fonts count="4"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font>'
    '<font><b/><sz val="14"/><name val="Calibri"/></font><font><b/><sz val="11"/><color rgb="FFFFFFFF"/><name val="Calibri"/></font></fonts>'
    '<fills count="5"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill>'
    '<fill><patternFill patternType="solid"><fgColor rgb="FFDCE6F2"/><bgColor indexed="64"/></patternFill></fill>'
    '<fill><patternFill patternType="solid"><fgColor rgb="FFFFF2CC"/><bgColor indexed="64"/></patternFill></fill>'
    '<fill><patternFill patternType="solid"><fgColor rgb="FF0876A8"/><bgColor indexed="64"/></patternFill></fill></fills>'
    '<borders count="3"><border><left/><right/><top/><bottom/><diagonal/></border>'
    '<border><left/><right/><top/><bottom style="thin"><color rgb="FF8EA3BF"/></bottom><diagonal/></border>'
    '<border><left style="thin"><color rgb="FFBFBFBF"/></left><right style="thin"><color rgb="FFBFBFBF"/></right>'
    '<top style="thin"><color rgb="FFBFBFBF"/></top><bottom style="thin"><color rgb="FFBFBFBF"/></bottom><diagonal/></border></borders>'
    '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>'
    '<cellXfs count="16">'
    '<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>'
    '<xf numFmtId="0" fontId="1" fillId="2" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center" wrapText="1"/></xf>'
    '<xf numFmtId="164" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1" applyAlignment="1"><alignment horizontal="left"/></xf>'
    '<xf numFmtId="165" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1" applyAlignment="1"><alignment horizontal="left"/></xf>'
    '<xf numFmtId="49" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>'
    '<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0" applyAlignment="1"><alignment vertical="top" wrapText="1"/></xf>'
    '<xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/>'
    '<xf numFmtId="0" fontId="0" fillId="0" borderId="2" xfId="0" applyBorder="1" applyAlignment="1"><alignment vertical="top" wrapText="1"/></xf>'
    '<xf numFmtId="0" fontId="2" fillId="0" borderId="0" xfId="0" applyFont="1" applyAlignment="1"><alignment horizontal="center" vertical="center" wrapText="1"/></xf>'
    '<xf numFmtId="0" fontId="1" fillId="2" borderId="0" xfId="0" applyFont="1" applyFill="1" applyAlignment="1"><alignment horizontal="left" vertical="center" wrapText="1"/></xf>'
    '<xf numFmtId="0" fontId="1" fillId="2" borderId="2" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center" wrapText="1"/></xf>'
    '<xf numFmtId="0" fontId="0" fillId="0" borderId="2" xfId="0" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="top" wrapText="1"/></xf>'
    '<xf numFmtId="4" fontId="0" fillId="3" borderId="2" xfId="0" applyNumberFormat="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="right" vertical="center"/></xf>'
    '<xf numFmtId="4" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1" applyAlignment="1"><alignment horizontal="right"/></xf>'
    '<xf numFmtId="2" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1" applyAlignment="1"><alignment horizontal="right"/></xf>'
    '<xf numFmtId="0" fontId="3" fillId="4" borderId="0" xfId="0" applyFont="1" applyFill="1" applyAlignment="1"><alignment horizontal="center" vertical="center" wrapText="1"/></xf>'
    '</cellXfs>'
    '<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>'
)

_EPOCH = datetime(1899, 12, 30)


def agency_zone() -> ZoneInfo:
    try:
        return ZoneInfo(get_settings().agency_timezone)
    except Exception:  # unknown zone name in settings
        return ZoneInfo("UTC")


def excel_serial(value: datetime | date) -> float:
    """A date or time as an Excel serial number; an aware time is shown in the agency's time zone."""
    if isinstance(value, datetime):
        if value.tzinfo is not None:
            value = value.astimezone(agency_zone()).replace(tzinfo=None)
        delta = value - _EPOCH
        return delta.days + delta.seconds / 86400
    return (datetime(value.year, value.month, value.day) - _EPOCH).days


def clean(text: str) -> str:
    """XML 1.0 excludes the low control characters even inside text."""
    return "".join(c for c in text if ord(c) >= 32 or c in "\t\n\r")


def column_name(index: int) -> str:
    name = ""
    index += 1
    while index:
        index, rest = divmod(index - 1, 26)
        name = chr(65 + rest) + name
    return name


class Formula(str):
    """A cell that holds a real Excel formula (written without the leading "="). Plain strings are never formulas."""


def cell_xml(ref: str, value, style: int | None = None) -> str:
    """One cell. Text is an inline string (never a formula, unless it is a `Formula`); numbers are numbers; dates are serials with a date format."""
    if isinstance(value, Formula):
        return f'<c r="{ref}"' + (f' s="{style}"' if style else "") + f'><f>{escape(clean(str(value)))}</f></c>'
    if value is None or value == "":
        return f'<c r="{ref}" s="{style}"/>' if style else ""
    if isinstance(value, bool):
        value = "Yes" if value else "No"
    if isinstance(value, datetime):
        return f'<c r="{ref}" s="{DATETIME if style in (None, DEFAULT) else style}"><v>{excel_serial(value):.6f}</v></c>'
    if isinstance(value, date):
        return f'<c r="{ref}" s="{DATE if style in (None, DEFAULT) else style}"><v>{excel_serial(value)}</v></c>'
    if isinstance(value, (int, float, Decimal)):
        return f'<c r="{ref}"' + (f' s="{style}"' if style else "") + f'><v>{value}</v></c>'
    text = clean(str(value))
    if style in (None, DEFAULT) and "\n" in text:
        style = WRAP
    return f'<c r="{ref}" s="{style if style else TEXT}" t="inlineStr"><is><t xml:space="preserve">{escape(text)}</t></is></c>'


def sheet_xml(rows: list[list], widths: list[float] | None, header: bool, freeze: bool, filtered: bool, bold_first: bool,
              grid: bool = False, cell_styles: dict[tuple[int, int], int] | None = None, merges: list[str] | None = None,
              heights: dict[int, float] | None = None) -> str:
    """`grid`: every body cell gets a thin border and wrapped, top-aligned text, and rows are left to Excel to size (nothing is cut off).
    `cell_styles`: {(row, column): style} (both 0-based) overriding the style of single cells; `merges`: ranges like "A1:D1";
    `heights`: {row number (1-based): points} for rows Excel cannot size itself (merged cells)."""
    width = max((len(r) for r in rows), default=1)
    out = []
    for r, row in enumerate(rows, 1):
        cells = []
        for c, value in enumerate(row):
            style = HEADER if header and r == 1 else (GRID if grid else BOLD if bold_first and c == 0 else None)
            if cell_styles and (r - 1, c) in cell_styles:
                style = cell_styles[(r - 1, c)]
            cells.append(cell_xml(f"{column_name(c)}{r}", value, style))
        height = ' ht="30" customHeight="1"' if header and r == 1 else ""
        if heights and r in heights:
            height = f' ht="{heights[r]}" customHeight="1"'
        if not height and not grid:
            lines = max((len(value.splitlines()) for value in row if isinstance(value, str)), default=1)
            if lines > 1:
                height = f' ht="{min(409, 18 * lines + 8)}" customHeight="1"'
        out.append(f'<row r="{r}"{height}>' + "".join(cells) + "</row>")
    cols = ""
    if widths:
        cols = "<cols>" + "".join(f'<col min="{i}" max="{i}" width="{w}" customWidth="1"/>' for i, w in enumerate(widths, 1)) + "</cols>"
    pane = ('<sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/>'
            '<selection pane="bottomLeft"/></sheetView></sheetViews>') if freeze else '<sheetViews><sheetView workbookViewId="0"/></sheetViews>'
    auto = f'<autoFilter ref="A1:{column_name(width - 1)}{max(1, len(rows))}"/>' if filtered and rows else ""
    merged = f'<mergeCells count="{len(merges)}">' + "".join(f'<mergeCell ref="{ref}"/>' for ref in merges) + "</mergeCells>" if merges else ""
    return f'<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="{NS}">{pane}{cols}<sheetData>{"".join(out)}</sheetData>{auto}{merged}</worksheet>'


def safe_sheet_name(name: str, taken: set[str]) -> str:
    base = re.sub(r"[\[\]:*?/\\]", " ", name).strip()[:31] or "Sheet"
    unique, n = base, 2
    while unique.lower() in taken:
        unique = f"{base[:28]} {n}"
        n += 1
    taken.add(unique.lower())
    return unique


def build_workbook(sheets: list[dict]) -> bytes:
    """`sheets`: dicts with `name`, `rows` (first row is the header when `header`), optional `widths`, `header`, `freeze`, `filter`, `bold_first`, `grid`,
    `cell_styles`, `merges`, `heights` (see sheet_xml)."""
    out = BytesIO()
    taken: set[str] = set()
    names = [safe_sheet_name(s["name"], taken) for s in sheets]
    with ZipFile(out, "w", ZIP_DEFLATED) as archive:
        archive.writestr("[Content_Types].xml", '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
                         '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
                         '<Default Extension="xml" ContentType="application/xml"/>'
                         '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>'
                         '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>'
                         + "".join(f'<Override PartName="/xl/worksheets/sheet{i}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>'
                                   for i in range(1, len(sheets) + 1)) + "</Types>")
        archive.writestr("_rels/.rels", '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>')
        archive.writestr("xl/workbook.xml", f'<workbook xmlns="{NS}" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>'
                         + "".join(f'<sheet name="{escape(name, quote=True)}" sheetId="{i}" r:id="rId{i}"/>' for i, name in enumerate(names, 1)) + "</sheets>"
                         + ('<calcPr fullCalcOnLoad="1"/>' if any(isinstance(v, Formula) for sheet in sheets for row in sheet["rows"] for v in row) else "") + "</workbook>")
        archive.writestr("xl/_rels/workbook.xml.rels", '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
                         + "".join(f'<Relationship Id="rId{i}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet{i}.xml"/>' for i in range(1, len(sheets) + 1))
                         + f'<Relationship Id="rId{len(sheets) + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>')
        archive.writestr("xl/styles.xml", STYLES)
        for i, sheet in enumerate(sheets, 1):
            archive.writestr(f"xl/worksheets/sheet{i}.xml", sheet_xml(sheet["rows"], sheet.get("widths"), sheet.get("header", True), sheet.get("freeze", True),
                                                                    sheet.get("filter", True), sheet.get("bold_first", False), sheet.get("grid", False),
                                                                    sheet.get("cell_styles"), sheet.get("merges"), sheet.get("heights")))
    return out.getvalue()


def lead_workbook(header: list[str], rows: list[list]) -> bytes:
    """Number filtered or selected leads in their query order, including header-only exports."""
    # An imported sheet can have its own S.No in the custom questions. Preserve that value under a distinct heading.
    fields = ["Source S.No" if label.casefold() == "s.no" else label for label in header]
    sheet = [["S.No", *fields]]
    sheet.extend([number, *row] for number, row in enumerate(rows, 1))
    return build_workbook([{"name": "Lead sheet", "rows": sheet, "widths": fit_widths(sheet)}])


def fit_widths(rows: list[list], minimum: float = 8, maximum: float = 48) -> list[float]:
    """Widths from the longest line in the first 200 rows (dates count as 14 characters)."""
    width = max((len(r) for r in rows), default=0)
    sizes = [minimum] * width
    for row in rows[:200]:
        for c, value in enumerate(row):
            length = (14 if isinstance(value, (datetime, date)) else
                      max((len(line) for line in str(value).splitlines()), default=0) if value is not None else 0)
            sizes[c] = max(sizes[c], min(maximum, length + 3))
    return sizes
