import { excelTable, type ExcelColumn, type ExcelTable } from '@/shared/lib/excel-table'
import type { Column } from './table'

/**
 * A DataTable's rows as an Excel table: the same headings in the same order, each cell from the column's `exportValue`
 * (or its `value`), without the row-actions column and headless columns (icons, checkboxes). S.No is added by the
 * download itself (excelBody), numbering the rows in the order given — pass them filtered and sorted as on screen.
 */
export function dataTableExcel<T>(fileName: string, columns: Pick<Column<T>, 'key' | 'header' | 'value' | 'exportValue' | 'actions'>[], rows: T[], sheet?: string): ExcelTable {
  const exported: ExcelColumn<T>[] = columns
    .filter(column => !column.actions && column.header.trim() !== '' && (column.exportValue || column.value))
    .map(column => ({ header: column.header, value: (row: T) => (column.exportValue ?? column.value)!(row) }))
  return excelTable(fileName, exported, rows, sheet)
}
