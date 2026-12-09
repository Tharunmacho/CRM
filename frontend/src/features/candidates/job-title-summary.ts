import { SERIAL_HEADER, excelFileName, excelTable, type ExcelColumn, type ExcelTable } from '@/shared/lib/excel-table'

/**
 * The Job Title-wise Resume Summary of the Data Bank (GET /api/candidates/job-title-summary): resumes per job title for the list's
 * own search and filters, Others (no title) and the total. Its rows open the list on exactly their title through the job title
 * filter's exact form, a title in double quotes (the server's rule, candidate_search.exact_job_title).
 */
export const JOB_TITLE_SUMMARY_PATH = '/candidates/job-title-summary'

export interface JobTitleSummary {
  /** Most resumes first, then A to Z. */
  rows: { title: string; count: number }[]
  others: number
  total: number
}

export type SummaryRowKind = 'title' | 'others' | 'total'

export interface SummaryRow {
  key: string
  kind: SummaryRowKind
  title: string
  count: number
  /** The job title filter a click on the row sets: the title in quotes, "" in quotes for Others, and none for Total (every title). */
  filter: string
}

export const OTHERS_LABEL = 'Others'
export const TOTAL_LABEL = 'Total'

/** The job title filter that matches exactly this title, in any case; for "" the candidates without a title. */
export const exactJobTitleFilter = (title: string) => `"${title}"`

/** The title an exact job title filter names ("" for no title), or null for an ordinary filter that matches part of the title. */
export function exactJobTitle(filter: string | undefined): string | null {
  const term = (filter ?? '').trim()
  return term.length >= 2 && term.startsWith('"') && term.endsWith('"') ? term.slice(1, -1).trim() : null
}

/** The drawer's rows, as on screen and in the Excel: every title in the server's order, then Others, then Total. */
export function summaryRows(summary: JobTitleSummary): SummaryRow[] {
  return [
    ...summary.rows.map((row): SummaryRow => ({ key: `title:${row.title.toLowerCase()}`, kind: 'title', title: row.title, count: row.count, filter: exactJobTitleFilter(row.title) })),
    { key: 'others', kind: 'others', title: OTHERS_LABEL, count: summary.others, filter: exactJobTitleFilter('') },
    { key: 'total', kind: 'total', title: TOTAL_LABEL, count: summary.total, filter: '' },
  ]
}

/** Whether the list is filtered to exactly this row's title right now (Total never is: it is the list without a title filter). */
export function isCurrentRow(row: SummaryRow, filter: string | undefined): boolean {
  const exact = exactJobTitle(filter)
  if (exact === null || row.kind === 'total') return false
  return row.kind === 'others' ? exact === '' : exact !== '' && exact.toLowerCase() === row.title.toLowerCase()
}

/**
 * The list's query as the summary reads it: the same search and filters, without the sort (counts have no order) and without the
 * job title filter (the summary is where a title is picked), so neither a new sort nor a click on a title asks the server again.
 * `column_filters` is always the page's own JSON.stringify of its filters.
 */
export function summaryQuery(listQuery: string): string {
  const params = new URLSearchParams(listQuery)
  params.delete('sort')
  params.delete('direction')
  const filters = JSON.parse(params.get('column_filters') || '{}') as Record<string, string>
  delete filters.job_title
  params.set('column_filters', JSON.stringify(filters))
  return params.toString()
}

export const SUMMARY_EXCEL_COLUMNS: ExcelColumn<SummaryRow>[] = [
  { header: 'Job title', value: (row) => row.title },
  { header: 'Total resumes', value: (row) => row.count },
]

/** The rows as on screen: S.No numbers the titles and Others, the closing Total row takes none (as on screen). */
export function summaryExcel(rows: SummaryRow[], day?: Date): ExcelTable {
  const table = excelTable(excelFileName('Job title summary', day), SUMMARY_EXCEL_COLUMNS, rows, 'Job titles')
  let number = 0
  return { ...table, columns: [SERIAL_HEADER, ...table.columns], rows: table.rows.map((cells, index) => [rows[index].kind === 'total' ? '' : ++number, ...cells]) }
}
