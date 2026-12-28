/**
 * The Task report's one Excel file (Reports, no `tab`): POST /api/reports/task-report/export.xlsx. Sheet "Candidates" is the candidate sheet
 * exactly as on screen, with the period's Custom report entries under it ("Custom report, <from> to <to>"); then "Stages" (the stage figures
 * as on screen) and the server's Work by day and Totals for the same From / To and Recruiter.
 * Pure: no imports, so the tests read it directly.
 */
export interface TaskReportPeriod { from?: string; to?: string; ownerId?: string }

export const TASK_REPORT_EXPORT_PATH = '/reports/task-report/export.xlsx'

/**
 * The Excel request: the candidate sheet exactly as on screen (`table`: the cleaned, S.No-numbered body of the shared table export), the
 * stage figures as on screen when given ([stage, completed, stopped, in this stage now]: a "Stages" sheet), and the period and recruiter,
 * from which the server adds the Custom report section, Work by day and Totals.
 */
export function taskReportExportBody(table: { fileName: string; columns: string[]; rows: (string | number | boolean | null | undefined)[][] },
  period: TaskReportPeriod, stages: (string | number)[][] = []) {
  return {
    fileName: table.fileName, columns: table.columns, rows: table.rows, ...(stages.length ? { stages } : {}),
    ...(period.from ? { from: period.from } : {}), ...(period.to ? { to: period.to } : {}), ...(period.ownerId ? { ownerId: period.ownerId } : {}),
  }
}
