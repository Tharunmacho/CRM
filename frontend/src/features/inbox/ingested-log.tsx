import { useEffect, useRef, useState } from 'react'
import { AlertTriangle, CheckCircle2, CircleSlash, Clock, Inbox, Loader2, Mail, Paperclip, RefreshCw, Settings2, XCircle } from 'lucide-react'
import { cn } from '@/shared/lib/cn'
import { EmptyState } from '@/shared/ui/display'
import { Button, SearchInput } from '@/shared/ui/primitives'
import { DataTable, type Column } from '@/shared/ui/table'
import { ExcelButton } from '@/shared/ui/excel-button'
import { dataTableExcel } from '@/shared/ui/table-excel'
import { collectPages, excelFileName, excelLines } from '@/shared/lib/excel-table'
import { INGESTED_PAGE_SIZE, fetchIngested, type IngestedItem, type IngestedStatusFilter } from './ingested-api'
import { useIngestedList, type useIngestedSummary } from './use-ingested'
import {
  STATUS_FILTERS, accountHealth, accountTitle, accountTotal, attachmentChips, candidateLabel, chipCounts, countText,
  exactTime, fromLine, pageCount, relativeTime, resultText, senderName, statusBadge,
} from './ingested-view'
import { SenderAvatar } from './mail-parts'
import './ingested.css'

const BADGE_ICON = { green: CheckCircle2, amber: AlertTriangle, red: XCircle, grey: CircleSlash, blue: Clock } as const
/** The Excel download reads the whole log in pages of this size (the server's largest). */
const EXCEL_PAGE = 50

/** The email of a row: who sent what (subject, sender, attachments, the mailbox). Pressing it shows the original email. */
function EmailCell({ item, showMailbox, onOpen }: { item: IngestedItem; showMailbox: boolean; onOpen: (item: IngestedItem) => void }) {
  const files = attachmentChips(item)
  const sender = senderName(item.from)
  return <button type="button" className="ig-open" onClick={() => onOpen(item)} title="Open the original email">
    <SenderAvatar name={sender} />
    <span className="ig-main">
      <span className="ig-subject" title={item.subject || '(No subject)'}>{item.subject || '(No subject)'}</span>
      <span className="ig-from" title={fromLine(item.from)}>{fromLine(item.from)}</span>
      {(files.shown.length > 0 || showMailbox) && <span className="ig-meta">
        {files.shown.map((name, index) => <span key={`${name}-${index}`} className="ig-file" title={name}><Paperclip size={11} aria-hidden="true" /><span>{name}</span></span>)}
        {files.extra > 0 && <span className="ig-file is-more" title={`${files.extra} more attachment${files.extra === 1 ? '' : 's'}`}>+{files.extra}</span>}
        {showMailbox && <span className="ig-tag" title={`Received by ${item.accountAddress}`}><Mail size={11} aria-hidden="true" /><span>{item.accountAddress}</span></span>}
      </span>}
    </span>
  </button>
}

/** What became of the email, as a coloured badge (a spinner while it is still being read). */
function ResultBadge({ item }: { item: IngestedItem }) {
  const badge = statusBadge(item)
  const Icon = BADGE_ICON[badge.tone]
  return <span className={cn('ig-badge', `is-${badge.tone}`)}>
    {badge.spinner ? <Loader2 size={13} className="ig-spin" aria-hidden="true" /> : <Icon size={13} aria-hidden="true" />}
    <span>{badge.label}</span>
  </span>
}

/** The candidate an email created or added documents to; only a finished import links one. */
const candidateOf = (item: IngestedItem) => item.status === 'ingested' && item.candidate ? item.candidate : null
const Dash = () => <span className="ig-none" aria-label="None">–</span>

/** The log's columns; the Excel download reads the same list (exportValue is what each cell says). */
function ingestedColumns({ showMailbox, onOpen, onOpenCandidate, openingCandidate }: {
  showMailbox: boolean; onOpen: (item: IngestedItem) => void; onOpenCandidate: (id: string) => void; openingCandidate: boolean
}): Column<IngestedItem>[] {
  return [
    {
      key: 'email', header: 'Email', width: '36%', align: 'text',
      exportValue: (item) => excelLines(item.subject || '(No subject)', fromLine(item.from), item.attachments.map((file) => file.name).join(', '), showMailbox && item.accountAddress),
      render: (item) => <EmailCell item={item} showMailbox={showMailbox} onOpen={onOpen} />,
    },
    { key: 'received', header: 'Received', width: '12%', exportValue: (item) => exactTime(item.receivedAt),
      render: (item) => <time className="ig-time" dateTime={item.receivedAt} title={exactTime(item.receivedAt)}>{relativeTime(item.receivedAt)}</time> },
    { key: 'result', header: 'Result', width: '16%', exportValue: (item) => statusBadge(item).label, render: (item) => <ResultBadge item={item} /> },
    {
      key: 'candidate', header: 'Candidate', width: '15%',
      exportValue: (item) => { const candidate = candidateOf(item); return candidate ? candidateLabel(candidate) || 'Open candidate' : '' },
      render: (item) => {
        const candidate = candidateOf(item)
        return candidate ? <a className="ig-cand" href={`/candidates/${encodeURIComponent(candidate.id)}`} aria-disabled={openingCandidate || undefined} title="Open the candidate"
          onClick={(event) => { if (event.metaKey || event.ctrlKey || event.shiftKey || event.button !== 0) return; event.preventDefault(); if (!openingCandidate) onOpenCandidate(candidate.id) }}>{candidateLabel(candidate) || 'Open candidate'}</a> : <Dash />
      },
    },
    { key: 'note', header: 'Note', width: '21%', align: 'text', exportValue: (item) => resultText(item).detail,
      render: (item) => { const detail = resultText(item).detail; return detail ? <span className="ig-note" title={detail}>{detail}</span> : <Dash /> } },
  ]
}

/**
 * "From email": the candidate-intake log. Header chips (result counts) double as status filters; the mailbox strip filters by account
 * and scales to many mailboxes by scrolling sideways; the list is paged by the server (25 per page).
 */
export function IngestedLog({ summary, identityId, revision, admin, openingCandidate, onOpenMessage, onOpenCandidate, onManage }: {
  summary: ReturnType<typeof useIngestedSummary>
  identityId: string
  revision: number
  admin: boolean
  openingCandidate: boolean
  onOpenMessage: (messageId: string, accountId: string) => void
  onOpenCandidate: (id: string) => void
  onManage: () => void
}) {
  const [account, setAccount] = useState('all')
  const [status, setStatus] = useState<IngestedStatusFilter>('all')
  const [query, setQuery] = useState('')
  const [q, setQ] = useState('')
  const [page, setPage] = useState(0)
  const accounts = summary.data?.accounts ?? []
  const stamp = summary.data ? JSON.stringify([summary.data.ingested, summary.data.review, summary.data.failed, summary.data.ignored, summary.data.pending, summary.data.accounts.length]) : ''
  const list = useIngestedList({ account, status, q, page, pageSize: INGESTED_PAGE_SIZE }, true, identityId, revision, stamp)
  const counts = chipCounts(summary.data)
  // Search waits 300 ms after the last key, and any new search goes back to page one.
  const settled = useRef('')
  useEffect(() => {
    const timer = window.setTimeout(() => {
      const next = query.trim()
      if (next === settled.current) return
      settled.current = next; setQ(next); setPage(0)
    }, 300)
    return () => window.clearTimeout(timer)
  }, [query])
  // A page that no longer exists (the log shrank) goes back to the last one that does.
  useEffect(() => {
    if (!list.data || list.loading || list.data.items.length > 0 || page === 0) return
    setPage(list.data.total > 0 ? pageCount(list.data.total, list.data.pageSize || INGESTED_PAGE_SIZE) - 1 : 0)
  }, [list.data, list.loading, page])
  // A mailbox that was removed falls back to "All accounts".
  useEffect(() => { if (account !== 'all' && summary.data && !accounts.some((item) => item.id === account)) { setAccount('all'); setPage(0) } }, [summary.data, account])
  // Keep the chosen mailbox chip in view when there are more chips than the strip can show.
  const strip = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const chip = strip.current?.querySelector<HTMLElement>('[aria-pressed="true"]')
    if (chip && strip.current) strip.current.scrollTo({ left: Math.max(0, chip.offsetLeft - 40), behavior: 'smooth' })
  }, [account])

  const choose = (next: IngestedStatusFilter) => { setStatus(status === next ? 'all' : next); setPage(0) }
  const pickAccount = (id: string) => { setAccount(id); setPage(0) }
  const clearFilters = () => { setStatus('all'); setAccount('all'); setQuery(''); settled.current = ''; setQ(''); setPage(0) }
  const retry = () => { summary.refresh(); list.refresh() }

  const items = list.data?.items ?? []
  const total = list.data?.total ?? 0
  const pageSize = list.data?.pageSize || INGESTED_PAGE_SIZE
  const filtered = status !== 'all' || account !== 'all' || q !== ''
  const firstLoad = !list.data && (!list.error || !summary.loaded)
  const summaryLine = summary.data ? `${countText(counts.ingested)} candidates created, ${countText(summary.data.review)} need review, ${countText(summary.data.failed)} failed, ${countText(summary.data.pending)} waiting.` : ''
  const allTotal = counts.all
  const unclearedError = !!list.error && !list.data && summary.loaded
  const columns = ingestedColumns({ showMailbox: account === 'all' && accounts.length > 1, onOpen: (row) => onOpenMessage(row.messageId, row.accountId), onOpenCandidate, openingCandidate })
  // Excel: every email of the chosen result, mailbox and search (all pages, newest first as listed), not just this page.
  const logExcel = async () => dataTableExcel(excelFileName('Emails turned into candidates'), columns, await collectPages(async (index) => {
    const result = await fetchIngested({ account, status, q, page: index, pageSize: EXCEL_PAGE })
    return { rows: result.items, total: result.total }
  }, { keyOf: (item) => item.id }))

  return <section className="mb-card ig-card" aria-label="Emails turned into candidates">
    <header className="ig-head">
      <div className="ig-chips" role="group" aria-label="Filter by result">
        {STATUS_FILTERS.map((filter) => <button key={filter.key} type="button" className={cn('ig-chip', `is-${filter.key}`, (status === filter.key) && 'is-active')} aria-pressed={status === filter.key} title={filter.hint} onClick={() => filter.key === 'all' ? (setStatus('all'), setPage(0)) : choose(filter.key)}>
          <span className="ig-chip-label">{filter.label}</span><span className="ig-chip-count">{countText(counts[filter.key])}</span>
        </button>)}
      </div>
      <p className="sr-only" role="status" aria-live="polite">{summaryLine}</p>
      <div className="ig-filterrow">
        <div className="ig-accts-wrap">
          <div ref={strip} className="ig-accts" role="group" aria-label="Filter by mailbox">
            <button type="button" className={cn('ig-acct', account === 'all' && 'is-active')} aria-pressed={account === 'all'} onClick={() => pickAccount('all')}>
              <Inbox size={14} aria-hidden="true" /><span className="ig-acct-name">All accounts</span><span className="ig-acct-count">{countText(allTotal)}</span>
            </button>
            {accounts.map((item) => {
              const health = accountHealth(item)
              return <button key={item.id} type="button" className={cn('ig-acct', account === item.id && 'is-active')} aria-pressed={account === item.id} title={accountTitle(item)} onClick={() => pickAccount(item.id)}>
                <i className={cn('ig-dot', `is-${health.tone}`)} role="img" aria-label={health.label} />
                <span className="ig-acct-name">{item.address}</span>
                {!item.autoImport && item.connectionStatus !== 'disconnected' && <span className="ig-acct-off">Auto-import off</span>}
                <span className="ig-acct-count">{countText(accountTotal(item))}</span>
              </button>
            })}
          </div>
        </div>
        {admin && <Button size="sm" icon={<Settings2 size={14} />} onClick={onManage} title="Connect mailboxes and turn Auto-import on or off">Manage mailboxes</Button>}
      </div>
      <div className="ig-searchrow">
        <SearchInput value={query} onChange={setQuery} placeholder="Search sender, subject, candidate or file" className="ig-search" />
        <ExcelButton disabled={!total || query.trim() !== q} table={logExcel} />
      </div>
    </header>

    {list.error && list.data && <p role="alert" className="mb-note is-error ig-inline-error">{list.error} Showing the last emails we loaded. <button type="button" onClick={retry}>Try again</button></p>}
    {unclearedError
      ? <div role="alert" className="ig-error"><EmptyState icon={<AlertTriangle size={24} />} title="We could not load the email log" description={`${list.error} Nothing was lost.`} action={<Button variant="primary" icon={<RefreshCw size={15} />} onClick={retry}>Try again</Button>} /></div>
      : items.length === 0 && !list.loading && !firstLoad
        ? <EmptyState icon={<Inbox size={22} />} title={filtered ? 'No emails match this view' : 'No emails yet'} description={filtered ? 'Try another result, mailbox or search.' : 'No emails have been turned into candidates yet. New resumes that arrive on your connected mailboxes appear here.'} action={filtered ? <Button onClick={clearFilters}>Clear filters</Button> : undefined} />
        // Rows (and their S.No) are the page the server sent, so the pager follows the loaded page, not the one being asked for.
        : <div className={cn('ig-table tb-blue', list.loading && items.length > 0 && 'is-loading')} aria-busy={list.loading}>
          <DataTable compact sticky maxHeight="none" stackBelow={1280} loading={items.length === 0} rows={items} columns={columns} rowKey={(item) => item.id}
            pageSize={pageSize} server={{ page: list.data?.page ?? page, total, onPageChange: setPage }} />
        </div>}
  </section>
}
