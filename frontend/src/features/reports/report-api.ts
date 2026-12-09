import { useEffect, useState } from 'react'
import { downloadApiFile } from '@/shared/api/download'
import { api, fileHref, takeEarlyRead } from '@/shared/api/client'
import { peekReport, rememberReport } from '@/shared/state/snapshot-cache'
import { createCoalescer } from '@/shared/lib/coalesce'
import { liveInterval } from '@/shared/state/live'
import { isBusyOnly, isPresenceNoise } from '@/shared/state/live-events'

export interface Option { id: string; label: string }
export interface OrderMetrics { id: string; company: string; client: string; designation: string; status: string; openings: number; matched: number; selected: number; deployed: number }
export interface ReportResult {
  generatedAt: string; timezone: string
  filters: { fromDate: string; toDate: string; clientId: string | null; orderId: string | null; designationId: string | null; staffId: string | null }
  notes: string[]
  summary: { applications: number; active: number; deployed: number; intake: number }
  options: { clients: Option[]; orders: Option[]; designations: Option[]; staff: Option[] }
  pipeline: { stage: number; label: string; reached: number; active: number; progressed: number; closed: number; dropOffPercent: number; lostToNext?: number | null; lostToNextPercent?: number | null }[]
  staff: { id: string; name: string; assigned: number; completedTasks: number; averageStageHours: number | null; durationSamples: number; escalations: number; missedUpdates: number }[]
  stageHours: { stage: number; label: string; completed: number; averageHours: number | null }[]
  sources: { source: string; label: string; count: number }[]
  accounts: { account: string; count: number }[]
  orders: OrderMetrics[]
  rejections: { stage: number; reason: string; label: string; count: number }[]
  advances: { id: string; candidateId: string; candidate: string; orderId: string; order: string; date: string; amount: string; currency: string }[]
  advanceTotals: { currency: string; amount: string }[]
  advanceMonths: { month: string; currency: string; amount: string }[]
}
export interface DashboardTask {
  id: string; title: string; candidateId: string; candidate: string; applicationId: string | null; stage: number | null
  ownerId: string; owner: string; dueAt: string; overdue: boolean; dueToday: boolean; escalated: boolean; notUpdated: boolean
}
/** One placement behind a pipeline overview card. `state` is "current" while it is waiting there, "done" once it has passed. */
export interface OverviewItem {
  applicationId: string; candidateId: string; candidate: string; orderId: string; order: string; designation: string; company: string; client: string
  stage: number; stageLabel: string; status: 'active' | 'closed' | 'deployed' | string; state: 'current' | 'done'; ownerId: string | null; owner: string
  since: string; days: number
}
interface OverviewList { itemsTotal: number; items: OverviewItem[] }
export interface DashboardOverview {
  idleDays: number
  offer: OverviewList & { current: number; issued: number }
  visa: OverviewList & { current: number; received: number; stamped: number }
  departure: OverviewList & { current: number; departed: number }
  idle: OverviewList & { count: number; longestDays: number }
}
/** Lead sheet numbers of the dashboard (`leads` key; absent on an older server or when the lead tables are missing). */
export interface DashboardLeads {
  scope: 'mine' | 'team' | 'person'
  staffId: string | null
  newToday: number
  notContacted: number
  followUpsDue: number
  resumesReceived: number
  converted: { week: number; month: number; quarter: number; year: number; all: number }
  total: number
  assigned: number
  open: number
  convertedTotal: number
  conversionPercent: number | null
  /** Admin and MD only; always the global count of open leads nobody owns. */
  unassigned: number | null
}
export interface DashboardLeadItem {
  id: string; name: string; position: string | null; country: string | null; status: string; ownerName: string | null
  callCount: number; nextFollowUpAt: string | null; at: string | null
}
export interface DashboardLeadList { card: string; period?: string | null; at?: string; total: number; items: DashboardLeadItem[] }
export interface DashboardResult {
  generatedAt: string; timezone: string; date: string; staffId: string | null; staffOptions: Option[]
  today: { total: number; email: number; whatsapp: number; walk_in: number; referral: number; other: number }
  taskCounts: { open: number; dueToday: number; overdue: number; escalated: number; notUpdated: number }
  pipeline: { stage: number; label: string; count: number; applications: { id: string; candidateId: string; candidate: string; order: string }[] }[]
  orders: OrderMetrics[]; tasks: DashboardTask[]; myTasks: DashboardTask[]
  /** Absent in a result saved by an older version of the app; the cards are then simply not shown. */
  overview?: DashboardOverview
  /** Absent on an older server; the Lead sheet cards are then not shown. */
  leads?: DashboardLeads
}

/** Live topics that make a report stale; screens that also show Lead sheet numbers add `leads`. */
const REPORT_TOPICS: readonly string[] = ['reports']
export const LEAD_REPORT_TOPICS: readonly string[] = ['reports', 'leads']

/** How often a visible report re-reads, and the least time between two reads triggered by focus. */
const REFRESH_MS = 30_000
const FOCUS_REFRESH_MIN_MS = 15_000
/** Reports are heavy: when the desk is busy a change burst re-reads them at most this often. */
const LIVE_REPORT_WINDOW_MS = 1_500
/** Staff heartbeats announce `attendance` + `reports` all day (see isPresenceNoise); a report re-reads for those at most this often. */
const PRESENCE_NOISE_GAP_MS = 20_000

/**
 * Clear prior scope immediately, abort on navigation, and refresh visible desks.
 *
 * The newest answer for each user and query is remembered, so returning to a screen (or reloading the page,
 * for the dashboard) shows the previous numbers at once while the server confirms them.
 */
/**
 * A change that only touches these topics (a bulk document read announces `documents` for every page it finishes) is answered at most once per
 * `noisyGapMs`: the first one reads at once, the rest of the burst becomes one read at the end, so a busy extraction never turns one open dashboard
 * into a read every second. Any other topic announced with it makes it ordinary news again.
 */
export interface ReportNoise { noisyTopics: readonly string[]; noisyGapMs?: number }

export function useReportData<T>(path: string | null, sessionId: string, revision = '', topics: readonly string[] = REPORT_TOPICS, noise?: ReportNoise) {
  const [snapshot, setSnapshot] = useState<{ key: string; data: T } | null>(null)
  const [failure, setFailure] = useState<{ key: string; message: string } | null>(null)
  const [reload, setReload] = useState(0)
  const [reading, setReading] = useState<string | null>(null)
  const key = `${sessionId}:${path}:${revision}`
  useEffect(() => {
    // A null path means this read is switched off (for example the report on another tab); nothing is fetched.
    if (!path) return undefined
    let active = true
    let request: AbortController | null = null
    let finishedAt = 0
    let first = true
    const read = async (force = false) => {
      if (request || document.visibilityState === 'hidden') return
      if (!force && Date.now() - finishedAt < FOCUS_REFRESH_MIN_MS) return
      const controller = new AbortController(); request = controller
      setReading(key)
      try {
        // index.html starts the default dashboard read before the app loads; use it for the first read.
        const early = first && path === '/dashboard' ? await takeEarlyRead<T>('dashboard', path) : null
        first = false
        const data = early ?? await api.get<T>(path, { signal: controller.signal })
        if (active) { rememberReport(sessionId, path, revision, data); setSnapshot({ key, data }); setFailure(null) }
      } catch (error) {
        if (active && !controller.signal.aborted) setFailure({ key, message: error instanceof Error ? error.message : 'Unable to load this view.' })
      } finally { finishedAt = Date.now(); if (request === controller) request = null; if (active) setReading(null) }
    }
    void read(true)
    const afterNoise = createCoalescer(() => void read(true), { waitMs: PRESENCE_NOISE_GAP_MS, maxWaitMs: PRESENCE_NOISE_GAP_MS })
    const afterBusy = createCoalescer(() => void read(true), { waitMs: noise?.noisyGapMs ?? 10_000, leading: true })
    // Any business change makes the numbers stale ('reports' follows every change). A read that was already running
    // began before the change, so it is abandoned and a new one starts.
    const stopLive = liveInterval(() => void read(true), REFRESH_MS, topics, {
      debounceMs: LIVE_REPORT_WINDOW_MS,
      safetyMs: REFRESH_MS, // a missed event or a buffered stream is caught within 30 s, never the 2-minute default
      onChange: (change) => {
        if (isPresenceNoise(change)) { afterNoise(); return } // a heartbeat, not a business change: one read later, not one now
        if (isBusyOnly(change, noise?.noisyTopics)) { afterBusy(); return } // a stream of the same kind of event: at most one read per gap
        afterNoise.cancel() // the read below answers it too
        afterBusy.cancel()
        request?.abort(); request = null; void read(true)
      },
    })
    const visible = () => void read()
    document.addEventListener('visibilitychange', visible)
    window.addEventListener('focus', visible)
    return () => { active = false; afterNoise.cancel(); afterBusy.cancel(); request?.abort(); stopLive(); document.removeEventListener('visibilitychange', visible); window.removeEventListener('focus', visible) }
  }, [key, path, reload])
  const remembered = !path ? null : snapshot?.key === key ? snapshot.data : peekReport<T>(sessionId, path, revision)
  return { data: remembered, error: failure?.key === key ? failure.message : '', refreshing: reading === key, refresh: () => setReload(n => n + 1) }
}

export async function downloadReport(report: string, format: 'xlsx' | 'pdf', query: string, order?: Record<string, string[]>) {
  if (format === 'xlsx' && order) {
    const name = `${report}-${new URLSearchParams(query).get('from_date')}.xlsx`
    return downloadApiFile(`/reports/${report}/export.xlsx?${query}`, name, 90_000, order)
  }
  const controller = new AbortController()
  const deadline = window.setTimeout(() => controller.abort(), 90_000)
  try {
  const response = await fetch(fileHref(`/api/reports/${report}/export?${query}&format=${format}`), { credentials: 'include', signal: controller.signal })
  if (!response.ok) {
    const failure = await response.json().catch(() => null)
    throw new Error(typeof failure?.detail === 'string' ? failure.detail : 'The export could not be created. Please try again.')
  }
  const url = URL.createObjectURL(await response.blob())
  const link = document.createElement('a')
  link.href = url; link.download = `${report}-${new URLSearchParams(query).get('from_date')}.${format}`
  document.body.appendChild(link); link.click(); link.remove()
  window.setTimeout(() => URL.revokeObjectURL(url), 1000)
  } catch (error) {
    if (controller.signal.aborted) throw new Error('The export took too long. Try a shorter reporting period or retry.')
    throw error
  } finally { window.clearTimeout(deadline) }
}
