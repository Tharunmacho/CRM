import { useState } from 'react'
import { Download } from 'lucide-react'
import { useOptionalStore } from '@/shared/state/crm-store'
import { downloadTableExcel } from '@/shared/api/table-excel'
import type { ExcelTable } from '@/shared/lib/excel-table'
import { Button } from './primitives'

/** What a download is made from: the table at the moment of the click, or a promise of it (a list the server pages is read in full first). */
export type ExcelSource = () => ExcelTable | Promise<ExcelTable>

/**
 * The download behind an Excel button, for a toolbar that draws its own button: `run` builds the table (see shared/lib/excel-table.ts) and
 * downloads it, `busy` is true meanwhile. A refusal (too many rows, the server's sentence) is shown as a warning toast.
 */
export function useExcelDownload(table: ExcelSource) {
  const store = useOptionalStore()
  const [busy, setBusy] = useState(false)
  const run = async () => {
    if (busy) return
    setBusy(true)
    try {
      await downloadTableExcel(await table())
    } catch (error) {
      store?.notify(error instanceof Error && error.message ? error.message : 'The Excel file could not be created. Please try again.', 'warn')
    } finally {
      setBusy(false)
    }
  }
  return { busy, run }
}

/**
 * The "Excel" button of a table: downloads what the table shows (see shared/lib/excel-table.ts). `table` is called on
 * click, so the file always holds the rows as they are at that moment.
 */
export function ExcelButton({ table, disabled, label = 'Excel', variant = 'secondary', size = 'md', className }: {
  table: ExcelSource
  disabled?: boolean
  label?: string
  variant?: 'primary' | 'secondary'
  size?: 'sm' | 'md'
  className?: string
}) {
  const { busy, run } = useExcelDownload(table)
  return (
    <Button variant={variant} size={size} className={className} icon={<Download aria-hidden="true" />} disabled={disabled || busy} aria-busy={busy || undefined} onClick={() => void run()}>
      {busy ? 'Preparing Excel…' : label}
    </Button>
  )
}
