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
  return `${name} ${day.getFullYear()}-${pad(day.getMonth() + 1)}-${pad(day.getDate())}.xlsx`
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
