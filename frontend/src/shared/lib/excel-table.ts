/**
 * The Excel download every table offers: the rows on screen (same columns, filters and order), numbered with S.No, sent to
 * POST /api/exports/table, which lays them out with the shared workbook writer. Pure helpers only (no imports), so the
 * rules can be tested on their own; `shared/api/table-excel.ts` does the download.
 */

/** One cell: text, a number (Excel keeps it a number it can add up), yes/no, or nothing. */
export type ExcelCell = string | number | boolean | null | undefined

export interface ExcelTable {
  /** Download name; ".xlsx" is added when missing. */
  fileName: string
  /** Sheet tab name (Excel keeps 31 characters). */
  sheet?: string
  /** Use the workbook's bold style for the last data row, for example a summary total. */
  boldLastRow?: boolean
  columns: string[]
  rows: ExcelCell[][]
}

export const EXPORT_TABLE_PATH = '/exports/table'
export const SERIAL_HEADER = 'S.No'

const pad = (n: number) => String(n).padStart(2, '0')

/** "Clients 2026-12-09.xlsx": the list's name and the day the file was taken (the browser's own day). */
export function excelFileName(base: string, day: Date = new Date()): string {
  const name = base.trim().replace(/\.xlsx$/i, '').replace(/\s+/g, ' ').trim() || 'Export'
  const suffix = ` ${day.getFullYear()}-${pad(day.getMonth() + 1)}-${pad(day.getDate())}.xlsx`
  // The table export endpoint accepts 150 Unicode characters, including the suffix.
  return Array.from(name).slice(0, 150 - suffix.length).join('').trimEnd() + suffix
}

/** Whatever a cell shows as plain text or a number: lists join with commas, blanks stay blank, words lose stray spacing. */
export function excelCell(value: unknown): ExcelCell {
  if (value == null) return ''
  if (typeof value === 'number') return Number.isFinite(value) ? value : ''
  if (typeof value === 'boolean') return value ? 'Yes' : 'No'
  if (Array.isArray(value)) return value.map(item => excelCell(item)).filter(item => item !== '').join(', ')
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? '' : `${pad(value.getDate())}/${pad(value.getMonth() + 1)}/${value.getFullYear()}`
  return String(value).replace(/[ \t]+/g, ' ').replace(/\s*\n\s*/g, '\n').trim()
}

/** A cell of several lines, as the screen stacks them (a name over its detail); empty parts are left out. */
export function excelLines(...parts: (string | number | false | null | undefined)[]): string {
  return parts.filter((part): part is string | number => part !== false && part != null && part !== '').join('\n')
}

/** S.No as the first column, 1..n in the order given, unless the table already starts with one. */
export function withSerial(table: ExcelTable): ExcelTable {
  const first = (table.columns[0] ?? '').replace(/[\s.]/g, '').toLowerCase()
  if (first === 'sno' || first === '#') return table
  return { ...table, columns: [SERIAL_HEADER, ...table.columns], rows: table.rows.map((row, index) => [index + 1, ...row]) }
}

/** The request body: S.No added, every cell cleaned, every row as wide as the header. */
export function excelBody(table: ExcelTable): { fileName: string; sheet: string; columns: string[]; rows: ExcelCell[][]; boldLastRow?: boolean } {
  if (table.rows.length > EXCEL_ROW_CAP) throw new Error(tooManyRowsText(table.rows.length))
  const numbered = withSerial(table)
  const width = numbered.columns.length
  if (width > 100 || width * (numbered.rows.length + 1) > 1_000_000) {
    throw new Error('One Excel table can have up to 100 columns and 1,000,000 cells including its heading. Narrow the filters and try again.')
  }
  if (numbered.rows.some(row => row.length > width)) throw new Error('A row has more values than column headings. The workbook could not be created.')
  return {
    fileName: numbered.fileName,
    ...(numbered.boldLastRow === true && { boldLastRow: true }),
    sheet: (numbered.sheet ?? numbered.fileName.replace(/\.xlsx$/i, '')).slice(0, 31) || 'Sheet1',
    columns: numbered.columns.map(name => String(excelCell(name))),
    rows: numbered.rows.map(row => Array.from({ length: width }, (_, index) => excelCell(row[index]))),
  }
}

/** A column as an export sees it: a heading and how to read one row's value. */
export interface ExcelColumn<T> {
  header: string
  value: (row: T) => unknown
}

/** Rows of any shape → an ExcelTable, through the same column list the screen renders from. */
export function excelTable<T>(fileName: string, columns: ExcelColumn<T>[], rows: T[], sheet?: string): ExcelTable {
  return { fileName, sheet, columns: columns.map(column => column.header), rows: rows.map(row => columns.map(column => excelCell(column.value(row)))) }
}

/** The most rows one download collects from a list the server pages; a longer list is narrowed first (search or filters). */
export const EXCEL_ROW_CAP = 50_000
/** Pages read at the same time while collecting. */
const PARALLEL_PAGES = 4

/** The sentence for a list too long for one download. */
export function tooManyRowsText(total: number, cap = EXCEL_ROW_CAP): string {
  return `This list has ${total.toLocaleString('en-IN')} rows; one Excel file takes up to ${cap.toLocaleString('en-IN')}. Narrow the search or filters and try again.`
}

/** Collect pages in server order. A changing or incomplete result must fail before the workbook is sent. */
export async function collectPages<T>(fetchPage: (index: number) => Promise<{ rows: T[]; total: number }>, options: { cap?: number; keyOf?: (row: T) => string } = {}): Promise<T[]> {
  const first = await fetchPage(0)
  const { total } = first
  const cap = Math.min(options.cap ?? EXCEL_ROW_CAP, EXCEL_ROW_CAP)
  if (total > cap) throw new Error(tooManyRowsText(total, cap))
  const size = first.rows.length
  const incomplete = 'The list changed or a page was incomplete. Refresh the list and try the Excel download again.'
  if (!Number.isSafeInteger(total) || total < size || (!size && total !== 0)) throw new Error(incomplete)

  const all: T[] = []
  const seen = new Set<string>()
  // Some report rows have no event ID. Equal projections within one page may be distinct events.
  // Across independently fetched pages their identity is ambiguous, so decline that download.
  const earlierPages = new Set<string>()
  function append(page: { rows: T[]; total: number }) {
    if (page.total !== total || page.rows.length !== Math.min(size, total - all.length)) throw new Error(incomplete)
    const projections: string[] = []
    for (const row of page.rows) {
      if (options.keyOf) {
        const key = options.keyOf(row)
        if (seen.has(key)) throw new Error(incomplete)
        seen.add(key)
      } else {
        const projection = JSON.stringify(row)
        if (earlierPages.has(projection)) throw new Error(incomplete)
        projections.push(projection)
      }
      all.push(row)
    }
    for (const projection of projections) earlierPages.add(projection)
  }
  append(first)
  const pages = size ? Math.ceil(total / size) : 0
  for (let start = 1; start < pages; start += PARALLEL_PAGES) {
    const indexes = Array.from({ length: Math.min(PARALLEL_PAGES, pages - start) }, (_, offset) => start + offset)
    const batch = await Promise.all(indexes.map(fetchPage))
    for (const page of batch) append(page)
  }
  return all
}
