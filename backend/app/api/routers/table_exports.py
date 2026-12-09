"""Excel of any table on screen.

POST /api/exports/table  {fileName, sheet, columns: [...], rows: [[...], ...]}  -> the same table as an .xlsx

Most lists the screens show are already in the browser (read with the workspace or by the screen's own request), and
the person wants exactly what they are looking at: the same columns, the same filters, the same order, numbered with
S.No. So the screen sends those rows and this route only lays them out with the shared workbook writer every other
export uses (bold frozen header, a filter on it, fitted widths, text that is never read as a formula). The file can hold
nothing the signed-in person did not already have on screen, which is why any signed-in role may use it.

Lists that are paged on the server (Data Bank, Leads, Travelled, Tasks...) keep their own export routes, which apply the
filters to every row and not only to the page on screen.
"""

from __future__ import annotations

import math
import re
from urllib.parse import quote

from fastapi import APIRouter, Depends, HTTPException, Response
from pydantic import BaseModel, ConfigDict, Field

from app.core.deps import current_user
from app.db.models import User
from app.services import lead_xlsx

router = APIRouter(prefix="/api/exports", tags=["exports"])

MAX_ROWS = 50_000
MAX_COLUMNS = 100
MAX_CELLS = 1_000_000
CELL_LIMIT = 32_767  # Excel refuses a longer cell
XLSX = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"

Cell = str | int | float | bool | None


class TableExportIn(BaseModel):
    model_config = ConfigDict(extra="forbid")

    fileName: str = Field(min_length=1, max_length=150)
    sheet: str = Field(default="Sheet1", max_length=80)
    boldLastRow: bool = False
    columns: list[str] = Field(min_length=1, max_length=MAX_COLUMNS)
    rows: list[list[Cell]] = Field(default_factory=list, max_length=MAX_ROWS)


def file_name(raw: str) -> str:
    """A safe download name that ends in .xlsx: path separators, quotes and control characters go, spaces stay."""
    stem = re.sub(r"\.xlsx$", "", raw.strip(), flags=re.I)
    stem = re.sub(r'[\x00-\x1f\x7f/\\:*?"<>|]+', " ", stem)
    stem = re.sub(r"\s+", " ", stem).strip(" .") or "Export"
    return stem[:140] + ".xlsx"


def cell(value: Cell):
    """Numbers stay numbers (Excel can add them up); yes/no reads as words; oversize text stops the download."""
    if value is None:
        return ""
    if isinstance(value, bool):
        return "Yes" if value else "No"
    if isinstance(value, float) and not math.isfinite(value):
        return ""  # NaN / Infinity are not numbers Excel can store
    if isinstance(value, (int, float)):
        return value
    text = str(value)
    if len(text) > CELL_LIMIT // 2 and len(text.encode("utf-16-le", errors="surrogatepass")) > 2 * CELL_LIMIT:
        raise HTTPException(422, "A cell exceeds Excel's 32,767 UTF-16 unit limit. Shorten the cell and try again.")
    return text


def table(body: TableExportIn) -> list[list]:
    """Header plus rows, every row exactly as wide as the header (short rows are padded)."""
    width = len(body.columns)
    if width * (len(body.rows) + 1) > MAX_CELLS:
        raise HTTPException(413, "This table is too large for one Excel file. Narrow the list with the filters and try again.")
    header = [str(cell(name)) for name in body.columns]
    if any(len(row) > width for row in body.rows):
        raise HTTPException(422, "A row has more values than column headings.")
    rows = [[cell(value) for value in row] + [""] * (width - len(row)) for row in body.rows]
    return [header, *rows]


@router.post("/table")
def export_table(body: TableExportIn, user: User = Depends(current_user)) -> Response:
    sheet = table(body)
    name = file_name(body.fileName)
    cell_styles = {}
    if body.boldLastRow and body.rows:
        cell_styles = {(len(sheet) - 1, col): lead_xlsx.BOLD for col in range(len(body.columns))}
    workbook = lead_xlsx.build_workbook([{
        "name": body.sheet.strip() or "Sheet1", "rows": sheet, "widths": lead_xlsx.fit_widths(sheet),
        "header": True, "freeze": True, "filter": len(sheet) > 1,
        "cell_styles": cell_styles,
    }])
    ascii_name = name.encode("ascii", "ignore").decode() or "Export.xlsx"
    return Response(workbook, media_type=XLSX, headers={
        "Content-Disposition": f"attachment; filename=\"{ascii_name}\"; filename*=UTF-8''{quote(name)}",
        "Cache-Control": "no-store",
    })
