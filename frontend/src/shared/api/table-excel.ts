import { downloadApiFile } from '@/shared/api/download'
import { EXPORT_TABLE_PATH, excelBody, type ExcelTable } from '@/shared/lib/excel-table'

/**
 * Download the table on screen as an Excel file (see shared/lib/excel-table.ts). Throws the server's sentence when it
 * refuses (for example a table too large for one file), so the caller can show it.
 */
export function downloadTableExcel(table: ExcelTable): Promise<void> {
  const body = excelBody(table)
  const fileName = /\.xlsx$/i.test(body.fileName) ? body.fileName : `${body.fileName}.xlsx`
  return downloadApiFile(EXPORT_TABLE_PATH, fileName, 90_000, body)
}
