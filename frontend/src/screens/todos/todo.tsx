import { useEffect, useState } from 'react'
import { PageHeader } from '@/shared/ui/display'
import { cn } from '@/shared/lib/cn'
import { useWorkspaceRead } from '@/features/staff/use-workspace-read'
import { DailyWorksheet } from './worksheet'
import { TodoReport } from './todo-report'
import '@/styles/todo-v2.css'
import '@/styles/todo-sheet.css'

type View = 'sheet' | 'report'
const VIEWS: { key: View; label: string }[] = [{ key: 'sheet', label: 'Daily sheet' }, { key: 'report', label: 'Report' }]

export default function TodoPage() {
  useWorkspaceRead() // keeps the older to-do records (shown read-only under the sheet) current; the sheet itself reads its own endpoint
  const [view, setView] = useState<View>(() => {
    try { return window.location.hash === '#report' ? 'report' : 'sheet' } catch { return 'sheet' }
  })
  useEffect(() => { document.title = view === 'report' ? 'To Do report' : 'To Do' }, [view])

  return (
    <div className="todo-screen td">
      <PageHeader title="To Do" actions={
        <div className="td-views" role="tablist" aria-label="To Do views">
          {VIEWS.map(item => <button key={item.key} type="button" role="tab" aria-selected={view === item.key} className={cn(view === item.key && 'is-on')}
            onClick={() => setView(item.key)}>{item.label}</button>)}
        </div>
      } />
      {view === 'sheet' ? <DailyWorksheet /> : <TodoReport />}
    </div>
  )
}
