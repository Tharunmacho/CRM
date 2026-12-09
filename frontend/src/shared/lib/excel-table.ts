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
export function excelBody(table: ExcelTable): { fileName: string; sheet: string; columns: string[]; rows: ExcelCell[][] } {
  const numbered = withSerial(table)
  const width = numbered.columns.length
  return {
    fileName: numbered.fileName,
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
export const EXCEL_ROW_CAP = 5000
/** Pages read at the same time while collecting. */
const PARALLEL_PAGES = 4

/** The sentence for a list too long for one download. */
export function tooManyRowsText(total: number, cap = EXCEL_ROW_CAP): string {
  return `This list has ${total.toLocaleString('en-IN')} rows; one Excel file takes up to ${cap.toLocaleString('en-IN')}. Narrow the search or filters and try again.`
}

/**
 * Every row of a list the server pages, for its Excel download (never just the page on screen): `fetchPage(index)` reads page `index`
 * (0 for the first; the caller turns it into its own page or offset) with its rows and the list's total. The first page tells how many
 * pages there are; the rest are read a few at a time, in order. A list longer than `cap` is refused with a plain sentence before anything
 * else is read; a row seen twice (the list moved while it was read) is kept once when `keyOf` is given.
 */
export async function collectPages<T>(fetchPage: (index: number) => Promise<{ rows: T[]; total: number }>, options: { cap?: number; keyOf?: (row: T) => string } = {}): Promise<T[]> {
  const cap = options.cap ?? EXCEL_ROW_CAP
  const first = await fetchPage(0)
  if (first.total > cap) throw new Error(tooManyRowsText(first.total, cap))
  const size = first.rows.length
  const pages = size ? Math.ceil(first.total / size) : 1
  const all = [...first.rows]
  for (let start = 1; start < pages; start += PARALLEL_PAGES) {
    const indexes = Array.from({ length: Math.min(PARALLEL_PAGES, pages - start) }, (_, offset) => start + offset)
    const batch = await Promise.all(indexes.map(index => fetchPage(index)))
    for (const page of batch) all.push(...page.rows)
    if (batch.some(page => page.rows.length === 0)) break
  }
  if (!options.keyOf) return all
  const seen = new Set<string>()
  return all.filter(row => { const key = options.keyOf!(row); if (seen.has(key)) return false; seen.add(key); return true })
}
