import { useState } from 'react'
import { Download } from 'lucide-react'
import { useOptionalStore } from '@/shared/state/crm-store'
import { downloadTableExcel } from '@/shared/api/table-excel'
import type { ExcelTable } from '@/shared/lib/excel-table'
import { Button } from './primitives'

/**
 * The "Excel" button of a table: downloads what the table shows (see shared/lib/excel-table.ts). `table` is called on
 * click, so the file always holds the rows as they are at that moment. A refusal is shown as a warning toast.
 * Screens whose toolbar uses its own button style can call `downloadTableExcel` directly instead.
 */
export function ExcelButton({ table, disabled, label = 'Excel', variant = 'secondary', size = 'md', className }: {
  table: () => ExcelTable
  disabled?: boolean
  label?: string
  variant?: 'primary' | 'secondary'
  size?: 'sm' | 'md'
  className?: string
}) {
  const store = useOptionalStore()
  const [busy, setBusy] = useState(false)
  const run = async () => {
    setBusy(true)
    try {
      await downloadTableExcel(table())
    } catch (error) {
      store?.notify(error instanceof Error && error.message ? error.message : 'The Excel file could not be created. Please try again.', 'warn')
    } finally {
      setBusy(false)
    }
  }
  return (
    <Button variant={variant} size={size} className={className} icon={<Download aria-hidden="true" />} disabled={disabled || busy} aria-busy={busy || undefined} onClick={() => void run()}>
      {busy ? 'Preparing Excel…' : label}
    </Button>
  )
}
