import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react'
import { ApiError, api, takeEarlyRead, type InboxUnreadCount } from '@/shared/api/client'
import { createLatestRequest } from '@/shared/api/latest-request'
import { readDesk } from '@/shared/api/desk-read'
import { expandDesk, type DeskWire } from './desk-wire'
import { createIngestionRefresh } from '@/shared/api/ingestion-refresh'
import { agencyDay } from '@/shared/lib/task-time'
import { EMPTY_SETTINGS } from '@/shared/lib/agency'
import { indexWorkspace } from './workspace-index'
import { keepIfSame, reconcile } from './reconcile'
import { deskUnread } from './desk-unread'
import { dropDeleted, markCandidateDeleted, removeCandidate, restoreCandidate, unmarkCandidateDeleted } from './candidate-removal'
import { forgetSnapshots, persistSoon, readPersisted, signedInUserHint } from './snapshot-cache'
import { live, liveInterval } from './live'
import { removeOrder } from './order-removal'
import { orderDeletePath } from '@/features/jobs/order-delete'
import { matchDoneMessage } from '@/features/candidates/initial-call'
import { unassignMessage, type UnassignResult } from '@/features/candidates/data-bank-pools'
import type {
  AgencySettings,
  Application,
  Candidate,
  Client,
  Company,
  Designation,
  Notification,
  Order,
  Remark,
  Role,
  Task,
  TodoItem,
  User,
} from '@/shared/model/types'
import { ADMIN_LEVEL_ROLES } from '@/shared/model/role-labels'

/**
 * The store is now backed by the API. Every collection comes from one bootstrap call,
 * and a mutation posts then reloads, so what the screen shows is always what the
 * database holds — a refresh no longer loses anything.
 *
 * The shape of `useStore()` is unchanged, so the pages and components did not have to
 * move with it.
 */

interface Data {
  agencyTimezone?: string
  /** The agency's name, default currencies, calling code and currency list, from the database. */
  settings: AgencySettings
  ingestionRevision?: string
  users: User[]
  clients: Client[]
  companies: Company[]
  designations: Designation[]
  orders: Order[]
  candidates: Candidate[]
  applications: Application[]
  tasks: Task[]
  remarks: Remark[]
  todos: TodoItem[]
  notifications: Notification[]
}

/** `inboxUnread` rides along with the desk (the sidebar badge); older servers omit it and the first pulse supplies it. */
type Bootstrap = Data & { me: User; inboxUnread?: InboxUnreadCount }

const EMPTY: Data = {
  settings: EMPTY_SETTINGS,
  users: [],
  clients: [],
  companies: [],
  designations: [],
  orders: [],
  candidates: [],
  applications: [],
  tasks: [],
  remarks: [],
  todos: [],
  notifications: [],
}

export type Capability =
  | 'connect_sources'
  | 'manage_records'
  | 'delete_records'
  | 'map_candidates'
  | 'work_any_candidate'
  | 'reassign'
  | 'reopen_stage'
  | 'todo_list'
  | 'user_management'
  | 'export'
  | 'all_reports'
  | 'staff_report'
  | 'view_invoices'

/** Straight from the client specification's capability table. */
const MATRIX: Record<Capability, readonly Role[]> = {
  connect_sources: ADMIN_LEVEL_ROLES,
  manage_records: ['admin', 'manager', 'staff'],
  // Deleting cascades down client → company → order, so staff do not get it.
  delete_records: ADMIN_LEVEL_ROLES,
  map_candidates: ['admin', 'manager', 'staff'],
  work_any_candidate: ADMIN_LEVEL_ROLES,
  // Only an admin or MD assigns, reassigns and unassigns candidates; staff work the candidates assigned to them.
  reassign: ADMIN_LEVEL_ROLES,
  reopen_stage: ADMIN_LEVEL_ROLES,
  todo_list: ['admin', 'manager', 'staff'],
  user_management: ADMIN_LEVEL_ROLES,
  export: ADMIN_LEVEL_ROLES,
  all_reports: ADMIN_LEVEL_ROLES,
  // The weekly per-person performance report (hours, tasks, candidate progress) is the admin's.
  staff_report: ADMIN_LEVEL_ROLES,
  // The agreed service fee, CGST/SGST, invoices, receipts and the Fee collections report are for admin and MD only: recruiters
  // never see them (the server answers 403 and leaves them out of every payload; this only keeps the screens in step).
  view_invoices: ADMIN_LEVEL_ROLES,
}

type Toast = { id: number; message: string; tone: 'ok' | 'warn' } | null

interface StoreValue extends Data {
  /**
   * Always set for anything rendered inside the app shell — app/routes.tsx will not mount a
   * page without a session. The login screen reads `authenticated` instead.
   */
  me: User
  /** The server has said who is signed in (or that nobody is). Their workspace may still be on its way: see `workspaceLoaded`. */
  ready: boolean
  authenticated: boolean
  /**
   * The signed-in person's workspace snapshot has arrived. The shell (sidebar and top bar) opens as soon as the session
   * answers; until this is true its content area shows a page skeleton, so no screen ever renders from empty collections.
   */
  workspaceLoaded: boolean
  /** Why the first workspace read failed, while nothing is on screen yet; the content area shows it with a retry. */
  workspaceError: string | null
  /** Read the workspace again now, abandoning a read that seems stuck (the content area's "Try again"). */
  retryWorkspace: () => Promise<void>
  /** The agency name the sign-in page shows before anyone is signed in (null until the server answers). */
  publicAgency: { name: string; shortName: string | null } | null
  loadError: string | null
  retryStartup: () => Promise<void>
  /** Whether a pending UI operation still belongs to this signed-in account. */
  isCurrentSession: () => boolean
  /** Unread INBOX messages across connected mailboxes; the mail itself is never loaded into the store. */
  inboxUnread: number
  /** Re-read the unread count now, e.g. after leaving the inbox where messages were read. */
  refreshInboxUnread: () => Promise<void>
  toast: Toast

  signIn: (email: string, password: string) => Promise<void>
  signOut: () => Promise<void>
  refresh: (options?: { keepCurrent?: boolean }) => Promise<void>
  /** Route-entry read: share current reads and reuse a snapshot loaded in the last five seconds. */
  ensureFresh: () => Promise<void>
  /** Milliseconds since the workspace snapshot was last read, or Infinity when there is none. */
  snapshotAge: () => number
  notify: (message: string, tone?: 'ok' | 'warn') => void
  dismissToast: () => void

  can: (capability: Capability) => boolean

  candidate: (id: string) => Candidate | undefined
  client: (id: string) => Client | undefined
  company: (id: string) => Company | undefined
  order: (id: string) => Order | undefined
  designation: (id: string) => Designation | undefined
  user: (id: string | null | undefined) => User | undefined
  orderLabel: (id: string) => string
  openTasks: Task[]
  myOpenTasks: Task[]
  visibleTasks: Task[]
  activeApplicationFor: (candidateId: string) => Application | undefined
  applicationsFor: (candidateId: string) => Application[]
  remarksFor: (taskId: string) => Remark[]
  updatedToday: (taskId: string) => boolean

  // Writes. Each posts and then reloads, so nothing is left only in the browser.
  saveDraft: (applicationId: string, data: Record<string, unknown>, lockVersion: number) => Promise<void>
  completeStage: (applicationId: string, lockVersion: number) => Promise<void>
  mapCandidate: (candidateId: string, orderId: string) => Promise<{ refreshed: boolean; closedInitialCall: boolean } | null>
  unmap: (applicationId: string) => Promise<void>
  /** Write on a candidate's task: a remark (default, the Remarks select) or, with kind "note", a note of the Tasks page's NOTES column (never the current remark). */
  addRemark: (taskId: string, body: string, kind?: 'remark' | 'note') => Promise<void>
  /** Delete one note (soft delete on the server: the author, the candidate's recruiter, an Admin or an MD). Throws the server's message. */
  deleteRemark: (remarkId: string) => Promise<void>
  /** "Select remark": the candidate's remark cell reads empty again; the notes and the history stay. */
  clearRemark: (taskId: string) => Promise<void>
  /** The same two writes for a placement that ended (Declined / Rejected / Travelled rows have no open task): by placement id. */
  addEndedRemark: (applicationId: string, body: string, kind?: 'remark' | 'note') => Promise<void>
  clearEndedRemark: (applicationId: string) => Promise<void>
  recordCall: (candidateId: string, interested: string, remarks: string, called?: boolean) => Promise<void>
  markNotificationRead: (id?: string) => Promise<void>
  addCandidate: (payload: Record<string, unknown>, options?: { deferRefresh?: boolean }) => Promise<{ id: string; ownerName?: string | null } | null>
  addClient: (payload: Record<string, unknown>) => Promise<{ id: string } | null>
  addCompany: (payload: Record<string, unknown>) => Promise<{ id: string } | null>
  /** Throw when the server refuses (a candidate still active or deployed below). */
  deleteClient: (id: string) => Promise<void>
  deleteCompany: (id: string) => Promise<void>
  /** Admin only. Throws the server's plain message. `withdrawApplications` is the explicit confirmation to remove the candidates on the job with it. */
  deleteOrder: (id: string, options?: { withdrawApplications?: boolean }) => Promise<void>
  /** Admin only. Throws the server's plain message (e.g. still on an order). */
  deleteCandidate: (id: string, options?: { withdrawFromOrders?: boolean }) => Promise<void>
  addDesignation: (payload: Record<string, unknown>) => Promise<void>
  addOrder: (payload: Record<string, unknown>) => Promise<void>
  addTodo: (payload: Record<string, unknown>) => Promise<void>
  toggleTodo: (id: string) => Promise<void>
  deleteTodo: (id: string) => Promise<void>
  reassign: (candidateIds: string[], toUserId: string, reason: string, restartClockReason?: string) => Promise<void>
  /** Admin only: take candidates back from their recruiter (they wait in "Not assigned"). Toasts what happened; throws the server's refusal. */
  unassign: (candidateIds: string[]) => Promise<UnassignResult>
}

const Ctx = createContext<StoreValue | null>(null)

/**
 * How often the desk asks whether new mail/intake arrived (and re-reads the unread badge) while the live stream
 * is down. With the stream up it asks when mail/WhatsApp/document topics change, plus a slow safety poll.
 */
const PULSE_MS = 20_000
const NOTIFICATIONS_POLL_MS = 30_000

/** Everything the workspace snapshot (/bootstrap) is built from, except notifications, which have their own cheap read. */
const WORKSPACE_TOPICS = ['candidates', 'applications', 'tasks', 'clients', 'companies', 'orders', 'designations', 'users', 'todos', 'settings'] as const
/** Changes arriving within this window are fetched together; kept short because this is the visible latency. */
const WORKSPACE_LIVE_WINDOW_MS = 200
/** How often the workspace is re-read while the live stream is down (while it is up, a 60-second safety read applies). */
const WORKSPACE_POLL_MS = 30_000
/**
 * Route-entry revalidation window: short when polling is all we have. While the live stream is up every workspace change
 * announces itself and marks the snapshot stale at once (below), so an unchanged snapshot can be trusted much longer; the
 * remaining risk is a missed event, which a reconnect (resync) or this window running out at the next route entry covers.
 */
const FRESH_MS = 5_000
/** Saving a candidate takes its turn behind other saves and costs ~20 statements on the hosted database; 30 s was too short for a busy hour. */
const ADD_CANDIDATE_TIMEOUT_MS = 90_000
const FRESH_WHILE_LIVE_MS = 5 * 60_000

/**
 * The last workspace this tab saw for the person the browser says is signed in, if any. It is painted
 * straight away and replaced by the server's answer a moment later (see snapshot-cache.ts for the rules).
 */
function remembered(): { payload: Bootstrap; savedAt: number } | null {
  const userId = signedInUserHint()
  const found = readPersisted<Bootstrap>('bootstrap', userId)
  const value = found?.value
  if (!found || !value || value.me?.id !== userId || !Array.isArray(value.candidates) || !Array.isArray(value.orders)) return null
  return { payload: value, savedAt: found.savedAt }
}

/**
 * Read the workspace alongside the session check instead of after it: the browser says someone is signed in (the
 * readable crm_uid cookie) and this is not the sign-in page, which never loads workspace data. index.html starts its
 * early reads by the same rule.
 */
function workspaceExpected(): boolean {
  return signedInUserHint() !== null && window.location.pathname.replace(/\/+$/, '') !== '/login'
}

export function StoreProvider({ children }: { children: ReactNode }) {
  const [hydrated] = useState(remembered)
  const [data, setData] = useState<Data>(() => {
    if (!hydrated) return EMPTY
    const { me: _who, inboxUnread: _unread, ...rest } = hydrated.payload
    return { ...EMPTY, ...rest }
  })
  const [me, setMe] = useState<User | null>(hydrated?.payload.me ?? null)
  const [ready, setReady] = useState(Boolean(hydrated))
  const [workspaceLoaded, setWorkspaceLoaded] = useState(Boolean(hydrated))
  const [workspaceError, setWorkspaceError] = useState<string | null>(null)
  /** `workspaceLoaded` for the read callbacks, which are not re-created when it changes. */
  const loaded = useRef(Boolean(hydrated))
  const [loadError, setLoadError] = useState<string | null>(null)
  const [toast, setToast] = useState<Toast>(null)
  const [publicAgency, setPublicAgency] = useState<StoreValue['publicAgency']>(null)
  const [inboxUnread, setInboxUnread] = useState(0)
  const readInboxUnread = useRef<() => Promise<void>>(() => Promise.resolve())
  /** The desk response already told us the unread count, so the first /inbox/pulse after load is not needed. */
  const unreadSeeded = useRef(false)
  const requests = useRef(createLatestRequest<Bootstrap>()).current
  /** The session check ("who is signed in?"), kept apart from the workspace reads so it never waits for them. */
  const sessions = useRef(createLatestRequest<User | null>()).current
  const mounted = useRef(false)
  const authVersion = useRef(0)
  const authQueue = useRef<Promise<void>>(Promise.resolve())
  const pendingAuthWrites = useRef(0)
  const currentData = useRef(data)
  currentData.current = data
  const lastLoadedAt = useRef(hydrated?.savedAt ?? 0)
  /**
   * The snapshot last received from the server and the revision it came with. A re-read sends the revision back
   * (If-None-Match); "unchanged" (304) then applies this same snapshot again instead of downloading it. Memory only.
   */
  const deskRef = useRef<{ revision: string; payload: Bootstrap } | null>(null)
  /** The last read answered "unchanged" (304): the stored copy is already this snapshot, so it is not written to storage again. */
  const unchangedRef = useRef(false)
  const index = useMemo(() => indexWorkspace(data), [data.candidates, data.clients, data.companies,
    data.designations, data.orders, data.users, data.applications, data.tasks, data.remarks])

  const notify = useCallback((message: string, tone: 'ok' | 'warn' = 'ok') => {
    setToast({ id: Date.now(), message, tone })
  }, [])

  /** Nobody is signed in, or the session ended: forget the person, their workspace and anything kept for them. */
  const clearSession = useCallback(() => {
    deskRef.current = null
    lastLoadedAt.current = 0
    loaded.current = false
    setMe(null)
    setData(EMPTY)
    setWorkspaceLoaded(false)
    setWorkspaceError(null)
    setLoadError(null)
    forgetSnapshots()
  }, [])

  /**
   * The workspace snapshot. `replace` abandons a read in flight instead of sharing it; a `background` failure leaves a loaded
   * workspace on screen without an error; `early` (startup only) takes over the read index.html may already have started.
   */
  const loadWorkspace = useCallback(
    ({ replace = false, background = false, early = false }: { replace?: boolean; background?: boolean; early?: boolean } = {}) =>
      (replace ? requests.replace : requests.run)(
        async (signal) => {
          const accept = (wire: Bootstrap & DeskWire): Bootstrap => {
            const { desk, revision } = expandDesk(wire)
            deskRef.current = revision ? { revision, payload: desk } : null
            unchangedRef.current = false
            return desk
          }
          const deskPath = '/bootstrap?compact=true&slim=true'
          const started = early ? await takeEarlyRead<Bootstrap & DeskWire>('desk', deskPath) : null
          if (started?.me?.id) return accept(started)
          const answer = await readDesk<Bootstrap & DeskWire>(deskPath, { signal, revision: deskRef.current?.revision })
          if (answer.same) {
            if (deskRef.current) { unchangedRef.current = true; return deskRef.current.payload }
            throw new ApiError(502, 'The server returned an invalid workspace response.')
          }
          if (!answer.payload?.me?.id) {
            throw new ApiError(502, 'The server returned an invalid workspace response.')
          }
          return accept(answer.payload)
        },
        (payload) => {
          lastLoadedAt.current = Date.now()
          loaded.current = true
          // The snapshot names its own person, so the name on screen and the records always come from the same answer.
          setMe((current) => keepIfSame(current, payload.me))
          const { me: _who, inboxUnread: unread, ...rest } = payload
          const seeded = deskUnread({ inboxUnread: unread })
          if (seeded !== null) { unreadSeeded.current = true; setInboxUnread(seeded) }
          // Unchanged records keep their identity, so a refresh that changed nothing renders nothing.
          // A snapshot read before a delete finished must not bring the deleted candidate back.
          setData((current) => reconcile(current, dropDeleted({ ...EMPTY, ...rest })))
          // Serialising the whole workspace is not free: skip it when the server said nothing changed since the copy already stored.
          if (!unchangedRef.current) persistSoon('bootstrap', payload.me.id, () => payload)
          setWorkspaceLoaded(true)
          setWorkspaceError(null)
          setLoadError(null)
          setReady(true)
        },
        (error) => {
          lastLoadedAt.current = 0
          const message = error instanceof Error ? error.message : 'The workspace could not be loaded.'
          if (error instanceof ApiError && error.isUnauthorised) {
            clearSession()
            setReady(true)
          } else if (!loaded.current) {
            // Nothing is on screen yet: the content area says what went wrong and offers a retry, and the sidebar stays usable.
            setWorkspaceError(message)
          } else if (!background) {
            setLoadError(message)
          }
        },
      ),
    [requests, clearSession],
  )

  const refresh = useCallback((options: { keepCurrent?: boolean } = {}) => {
    // This can follow a write outside the store too (for example a file upload).
    // A read that started before that write must not supply the refreshed snapshot.
    lastLoadedAt.current = 0
    return loadWorkspace({ replace: true, background: Boolean(options.keepCurrent) })
  }, [loadWorkspace])

  const ensureFresh = useCallback(() => {
    if (lastLoadedAt.current > 0 && Date.now() - lastLoadedAt.current < (live.isUp() ? FRESH_WHILE_LIVE_MS : FRESH_MS)) return Promise.resolve()
    return loadWorkspace({ background: true })
  }, [loadWorkspace])

  /**
   * Who is signed in, then their workspace. The session answer is small and quick, so `ready` turns true and the shell
   * opens as soon as it arrives; the workspace snapshot, the slow part, fills the content area when it lands. When the
   * browser says someone is signed in, both reads start together (index.html has usually started them already), so the
   * session answer never waits for the snapshot and the snapshot never waits for the session answer.
   * `required`: a sign-in has just succeeded, so an anonymous answer means this browser did not keep the session cookie.
   */
  const startSession = useCallback(
    ({ background = false, early = false, alongside = false, required = false }: { background?: boolean; early?: boolean; alongside?: boolean; required?: boolean }) => {
      const desk = alongside ? loadWorkspace({ background, early }) : null
      void desk?.catch(() => { /* shown in the content area */ })
      return sessions.run(
        async (signal) => {
          const sessionPath = '/auth/session'
          // index.html has usually started this request already, before this code loaded.
          const session = (early ? await takeEarlyRead<{ me: User | null }>('session', sessionPath) : null)
            ?? (await api.get<{ me: User | null }>(sessionPath, { signal }))
          if (session?.me === null) {
            if (required) throw new ApiError(401, 'You were signed in, but this browser did not keep the session. Allow cookies for this site and try again.')
            return null
          }
          if (!session?.me?.id) throw new ApiError(502, 'The server returned an invalid session response.')
          return session.me
        },
        (user) => {
          if (user) {
            // A snapshot that landed first already named its person, together with its records: it is not overruled here.
            setMe((current) => (current && current.id !== user.id ? current : keepIfSame(current, user)))
            setLoadError(null)
            if (!desk) void loadWorkspace({ background, early }).catch(() => { /* shown in the content area */ })
          } else {
            requests.invalidate() // a workspace read still on its way must not bring anything back
            clearSession()
          }
          setReady(true)
        },
        (error) => {
          if (error instanceof ApiError && error.isUnauthorised) {
            requests.invalidate()
            clearSession()
          } else if (!background) {
            setLoadError(error instanceof Error ? error.message : 'The session could not be checked.')
          }
          setReady(true)
        },
      )
    },
    [clearSession, loadWorkspace, requests, sessions],
  )

  const retryStartup = useCallback(async () => {
    requests.invalidate()
    sessions.invalidate()
    lastLoadedAt.current = 0
    setReady(false)
    setLoadError(null)
    setWorkspaceError(null)
    try {
      await startSession({ alongside: workspaceExpected() })
    } catch {
      // startSession renders the failure and leaves retry available.
    }
  }, [requests, sessions, startSession])

  const retryWorkspace = useCallback(async () => {
    setWorkspaceError(null)
    lastLoadedAt.current = 0
    try {
      await loadWorkspace({ replace: true })
    } catch {
      // The content area shows the failure again, with the same retry.
    }
  }, [loadWorkspace])

  // Signed out: the sign-in page still names the agency. The session probe stays free of database work, so the
  // name comes from its own tiny public read, and only here, never for a signed-in visit.
  useEffect(() => {
    if (!ready || me || publicAgency) return
    const controller = new AbortController()
    api.get<{ name?: string; shortName?: string | null }>('/settings/public', { signal: controller.signal })
      .then((found) => { if (found?.name) setPublicAgency({ name: found.name, shortName: found.shortName ?? null }) })
      .catch(() => { /* the page falls back to a neutral label */ })
    return () => controller.abort()
  }, [ready, me, publicAgency])

  // StrictMode replays this effect in development. Both setups share the same requests.
  useEffect(() => {
    mounted.current = true
    // With a remembered workspace on screen, a failed check keeps it instead of replacing it with an error.
    void startSession({ background: Boolean(hydrated), early: true, alongside: workspaceExpected() }).catch(() => {
      // The failure is displayed by the route/login screen.
    })
    return () => {
      mounted.current = false
      queueMicrotask(() => {
        if (!mounted.current) {
          requests.invalidate()
          sessions.invalidate()
          authVersion.current += 1
        }
      })
    }
  }, [startSession, requests, sessions, hydrated])

  // Email intake can finish while any authenticated screen is open. One small request answers both "did
  // intake change?" (the revision, compared with the one loaded with the workspace) and "how many unread?"
  // (the sidebar badge), so the full snapshot is only downloaded when something really changed. It starts once the
  // workspace has landed, which has just delivered the current revision, so there is no immediate read: the first one waits a moment.
  useEffect(() => {
    if (!ready || !me || loadError || !workspaceLoaded) {
      if (!me) { setInboxUnread(0); unreadSeeded.current = false }
      return
    }
    const version = authVersion.current
    let legacy = false
    const applyUnread = (unread: InboxUnreadCount | null | undefined, signal: AbortSignal) => {
      if (!signal.aborted && version === authVersion.current && typeof unread?.total === 'number') setInboxUnread(unread.total)
    }
    const readPulse = async (signal: AbortSignal): Promise<{ revision?: string }> => {
      if (!legacy) {
        try {
          const result = await api.inbox.pulse({ signal })
          applyUnread(result?.unread, signal)
          return { revision: result?.revision }
        } catch (error) {
          // A server without /inbox/pulse answers 404/405, or serves the app shell for unknown paths (502 here).
          if (!(error instanceof ApiError) || ![404, 405, 502].includes(error.status)) throw error
          legacy = true
        }
      }
      const [revision, unread] = await Promise.all([
        api.inbox.revision({ signal }),
        api.inbox.unreadCount({ signal }).catch(() => null),
      ])
      applyUnread(unread, signal)
      return revision
    }
    const observer = createIngestionRefresh({
      currentRevision: () => currentData.current.ingestionRevision,
      readRevision: readPulse,
      refresh: () => loadWorkspace({ background: true }),
      isCurrentSession: () =>
        mounted.current && version === authVersion.current && pendingAuthWrites.current === 0,
    })
    // Retain usable data and retry next time if the probe/refresh fails. The promise goes back to the timer so a failing
    // server is asked less often instead of every 20 seconds (the timer backs off and pauses while the tab is hidden).
    const read = () => (document.visibilityState === 'visible' ? observer.check() : undefined)
    const readOnce = () => { void read()?.catch(() => {}) }
    readInboxUnread.current = async () => {
      if (document.visibilityState !== 'visible') return
      try { await observer.check() } catch { /* Keep the last known count; the next poll retries. */ }
    }
    // The desk response carried the unread count: wait for the first scheduled poll instead of asking 1.2 s after load.
    const first = unreadSeeded.current ? undefined : window.setTimeout(readOnce, 1_200)
    const stopLive = liveInterval(read, PULSE_MS, ['mail', 'whatsapp', 'documents'], { onChange: readOnce, debounceMs: 2_500 }) // events cannot make the badge poll more than once per 2.5 s (the server memo lasts 3-10 s)
    document.addEventListener('visibilitychange', readOnce)
    return () => {
      observer.dispose()
      if (first !== undefined) window.clearTimeout(first)
      stopLive()
      document.removeEventListener('visibilitychange', readOnce)
      readInboxUnread.current = () => Promise.resolve()
    }
  }, [me?.id, ready, loadError, workspaceLoaded, loadWorkspace])

  useEffect(() => {
    if (!me || !ready || !workspaceLoaded) return
    const version = authVersion.current
    const controller = new AbortController()
    let running = false
    let again = false
    const check = async () => {
      if (document.visibilityState !== 'visible') return
      // A notice that lands while a read is in flight (an allocation request sent just now) must not be dropped:
      // that read may have started before the commit, so ask once more when it finishes.
      if (running) { again = true; return }
      running = true
      try {
        const items = await api.get<Notification[]>('/notifications', { signal: controller.signal })
        if (!controller.signal.aborted && version === authVersion.current) {
          const knownIds = new Set(currentData.current.notifications.map(item => item.id))
          const hasNew = items.some(item => !knownIds.has(item.id))
          setData((current) => {
            const readIds = new Set(current.notifications.filter(item => item.read).map(item => item.id))
            // Most polls find nothing new: keep the same objects so nothing on screen re-renders.
            return reconcile(current, { ...current, notifications: items.map(item => ({ ...item, read: item.read || readIds.has(item.id) })) })
          })
          if (hasNew) await loadWorkspace({ background: true })
        }
      } catch (error) {
        if (!controller.signal.aborted && error instanceof ApiError && error.isUnauthorised) void loadWorkspace({ background: true }).catch(() => {})
      } finally {
        running = false
        if (again && !controller.signal.aborted) { again = false; void check() }
      }
    }
    const stopLive = liveInterval(() => void check(), NOTIFICATIONS_POLL_MS, ['notifications'])
    return () => { controller.abort(); stopLive() }
  }, [me?.id, ready, workspaceLoaded, loadWorkspace])

  // One live stream for the whole signed-in session (see live-events.ts). It opens once the workspace has landed, as it
  // did when the session and the workspace arrived together, so it never competes with the snapshot read at startup.
  useEffect(() => {
    if (!me?.id || !workspaceLoaded) return
    live.start()
    return () => live.stop()
  }, [me?.id, workspaceLoaded])

  // The server announced a committed change to something the workspace shows: re-read it now instead of waiting for
  // the next poll. `replace` abandons a read that began before the change, whose snapshot may not contain it.
  useEffect(() => {
    if (!me?.id || !ready || !workspaceLoaded) return
    const version = authVersion.current
    // At most one live-triggered read runs at a time. Events that arrive while it is in flight (a bulk change, a document
    // being read page by page) are remembered and answered by ONE follow-up read, instead of each event aborting the read
    // before it and starting another: against a slow database that loop never delivers a snapshot at all.
    let running = false
    let again = false
    // Returns the read's promise so the poller can see a failure and back off (up to 8x) while the server is down, instead of asking every 30 s.
    // (The snapshot is marked stale by the event subscription below, not by every timer tick: a tick that finds nothing new leaves it fresh.)
    const reload = (): Promise<void> | void => {
      if (version !== authVersion.current || pendingAuthWrites.current > 0) return
      if (running) { again = true; return }
      running = true
      const attempt = loadWorkspace({ replace: true, background: true }).then(() => undefined)
      void attempt.catch(() => {}).finally(() => {
        running = false
        if (again) { again = false; void Promise.resolve(reload()).catch(() => {}) }
      })
      return attempt
    }
    // The snapshot is stale the moment the server says so, not 200 ms later when the read starts: a route entered in that gap must reload.
    const stopStale = live.subscribe(WORKSPACE_TOPICS, () => { lastLoadedAt.current = 0 }, { debounceMs: 0 })
    // Same trigger, plus a timer: every 30 s while the live stream is down (a proxy that swallows it, a dropped connection) and the
    // 60-second safety read while it is up, so Clients, Jobs, Candidates, Users and Settings never sit stale until the next page change.
    // The read sends the revision back (If-None-Match), so an unchanged workspace costs a 304, not a download.
    const stopReload = liveInterval(reload, WORKSPACE_POLL_MS, WORKSPACE_TOPICS, { debounceMs: WORKSPACE_LIVE_WINDOW_MS, safetyMs: 60_000 })
    return () => { stopStale(); stopReload() }
  }, [me?.id, ready, workspaceLoaded, loadWorkspace])

  const queueAuthWrite = useCallback((write: () => Promise<unknown>) => {
    pendingAuthWrites.current += 1
    const result = authQueue.current.then(write).finally(() => {
      pendingAuthWrites.current -= 1
    })
    // Serialize cookie changes, including a sign-in started while logout is pending.
    authQueue.current = result.then(() => undefined, () => undefined)
    return result
  }, [])

  /** Run a write, reload, and turn a failure into something the user can read. */
  const run = useCallback(
    async <T,>(work: () => Promise<T>, success?: string): Promise<T | null> => {
      const version = authVersion.current
      try {
        const result = await work()
        if (version !== authVersion.current) return null
        try { await refresh({ keepCurrent: true }) }
        catch {
          if (version === authVersion.current) notify('Saved. The workspace could not refresh; reload to see the latest records.', 'warn')
          return version === authVersion.current ? result : null
        }
        if (version !== authVersion.current) return null
        if (success) notify(success)
        return result
      } catch (err) {
        const e = err as ApiError
        if (version === authVersion.current) notify(e.message || 'Something went wrong', 'warn')
        throw e
      }
    },
    [refresh, notify],
  )

  const signIn = useCallback(
    async (email: string, password: string) => {
      const version = ++authVersion.current
      requests.invalidate()
      sessions.invalidate()
      clearSession()
      setReady(false)
      try {
        await queueAuthWrite(() => api.post('/auth/login', { email, password }))
        // Done once the server confirms who signed in: the shell opens, and the workspace, already on its way, fills it.
        if (version === authVersion.current) await startSession({ alongside: true, required: true })
      } catch (error) {
        if (version === authVersion.current) setReady(true)
        throw error
      }
    },
    [clearSession, queueAuthWrite, requests, sessions, startSession],
  )

  const signOut = useCallback(async () => {
    const version = ++authVersion.current
    requests.invalidate()
    sessions.invalidate()
    forgetSnapshots()
    lastLoadedAt.current = 0
    setReady(false)
    setLoadError(null)
    try {
      await queueAuthWrite(() => api.post('/auth/logout'))
    } catch {
      // The cookie may already be gone; clearing local state still signs you out here.
    } finally {
      if (version === authVersion.current) {
        clearSession()
        setToast(null)
        setReady(true)
      }
    }
  }, [clearSession, queueAuthWrite, requests, sessions])

  const value = useMemo<StoreValue>(() => {
    const version = authVersion.current
    const isCurrentSession = () =>
      me !== null && version === authVersion.current && pendingAuthWrites.current === 0
    const openTasks = data.tasks.filter((t) => !t.completedAt && !t.cancelledAt)
    const can = (c: Capability) => (me ? MATRIX[c].includes(me.role) : false)

    return {
      ...data,
      // Deleted accounts stay in the lookup index (history still shows their name) but never in a list or picker.
      users: data.users.filter((person) => !person.deleted),
      me: me as User,
      ready,
      workspaceLoaded,
      workspaceError,
      retryWorkspace,
      authenticated: me !== null,
      publicAgency,
      loadError,
      retryStartup,
      isCurrentSession,
      inboxUnread,
      refreshInboxUnread: () => readInboxUnread.current(),
      toast,
      signIn,
      signOut,
      // Callbacks retained by an upload/dialog from an old session must not
      // refresh or show notifications in the account that signed in afterward.
      refresh: (options) => (isCurrentSession() ? refresh(options) : Promise.resolve()),
      ensureFresh: () => (isCurrentSession() ? ensureFresh() : Promise.resolve()),
      snapshotAge: () => (lastLoadedAt.current > 0 ? Date.now() - lastLoadedAt.current : Infinity),
      notify: (message, tone) => {
        if (version === authVersion.current) notify(message, tone)
      },
      dismissToast: () => setToast(null),
      can,

      candidate: (id) => index.candidates.get(id),
      client: (id) => index.clients.get(id),
      company: (id) => index.companies.get(id),
      order: (id) => index.orders.get(id),
      designation: (id) => index.designations.get(id),
      user: (id) => (id ? index.users.get(id) : undefined),
      orderLabel: (id) => {
        const o = index.orders.get(id)
        if (!o) return '—'
        const des = index.designations.get(o.designationId)
        const co = index.companies.get(o.companyId)
        return `${des?.title ?? 'Role'} · ${co?.name ?? 'Company'}`
      },
      openTasks,
      myOpenTasks: openTasks.filter((t) => t.ownerId === me?.id),
      // Staff see their own work; admin and MD see the whole desk.
      visibleTasks: me?.role === 'staff' ? data.tasks.filter((t) => t.ownerId === me.id) : data.tasks,
      activeApplicationFor: (candidateId) =>
        index.activeApplications.get(candidateId),
      applicationsFor: (candidateId) => index.applications.get(candidateId) ?? [],
      remarksFor: (taskId) => index.remarks.get(taskId) ?? [],
      updatedToday: (taskId) =>
        (index.remarks.get(taskId) ?? []).some((r) => r.authorId === index.tasks.get(taskId)?.ownerId && agencyDay(r.createdAt, data.agencyTimezone) === agencyDay(new Date(), data.agencyTimezone)),

      saveDraft: async (applicationId, draft, lockVersion) => {
        await run(
          () => api.put(`/applications/${applicationId}/draft`, { data: draft, lock_version: lockVersion }),
          'Saved',
        )
      },
      completeStage: async (applicationId, lockVersion) => {
        await run(
          () => api.post(`/applications/${applicationId}/complete`, { lock_version: lockVersion }),
          'Stage completed',
        )
      },
      mapCandidate: async (candidateId, orderId) => {
        let closedInitialCall = false
        try {
          const created = await api.post<{ closed_initial_call?: boolean } | null>('/applications', { candidate_id: candidateId, order_id: orderId })
          closedInitialCall = created?.closed_initial_call === true
        }
        catch (error) {
          if (isCurrentSession()) notify(error instanceof Error ? error.message : 'Mapping failed', 'warn')
          throw error
        }
        if (!isCurrentSession()) return null
        try {
          await refresh({ keepCurrent: true })
          if (!isCurrentSession()) return null
          notify(matchDoneMessage(closedInitialCall))
          return { refreshed: true, closedInitialCall }
        } catch {
          if (!isCurrentSession()) return null
          notify('Candidate mapped. The directory could not refresh; refresh the results to see the change.', 'warn')
          return { refreshed: false, closedInitialCall }
        }
      },
      unmap: async (applicationId) => {
        await run(
          () => api.post(`/applications/${applicationId}/unmap`),
          'Removed from the order. Open tasks were cancelled and the candidate is back on the Tasks list.',
        )
      },
      addRemark: async (taskId, body, kind = 'remark') => {
        await run(() => api.post(`/tasks/${taskId}/remarks`, kind === 'note' ? { body, kind } : { body }), kind === 'note' ? 'Note added' : 'Remark added')
      },
      deleteRemark: async (remarkId) => {
        await run(() => api.del(`/remarks/${encodeURIComponent(remarkId)}`), 'Note deleted')
      },
      clearRemark: async (taskId) => {
        await run(() => api.post(`/tasks/${encodeURIComponent(taskId)}/remarks/clear`))
      },
      addEndedRemark: async (applicationId, body, kind = 'remark') => {
        await run(() => api.post(`/applications/${encodeURIComponent(applicationId)}/ended-remarks`, kind === 'note' ? { body, kind } : { body }), kind === 'note' ? 'Note added' : 'Remark added')
      },
      clearEndedRemark: async (applicationId) => {
        await run(() => api.post(`/applications/${encodeURIComponent(applicationId)}/ended-remarks/clear`))
      },
      recordCall: async (candidateId, interested, remarks, called = true) => {
        await run(
          () => api.post(`/candidates/${candidateId}/call`, { called, interested, remarks }),
          interested === 'no'
            ? 'Marked not interested. The candidate is on the Declined tab of the Tasks page.'
            : interested === 'rejected'
              ? 'Rejected. The candidate is on the Rejected tab of the Tasks page.'
              : 'Call outcome recorded',
        )
      },
      markNotificationRead: async (id) => {
        await api.post(id ? `/notifications/${id}/read` : '/notifications/read-all')
        if (isCurrentSession()) setData((current) => ({ ...current, notifications: current.notifications.map((n) => !id || n.id === id ? { ...n, read: true } : n) }))
      },
      addCandidate: async (payload, options) => {
        const created = await api.post<{ id: string; ownerName?: string | null }>('/candidates', payload, { timeoutMs: ADD_CANDIDATE_TIMEOUT_MS })
        if (!isCurrentSession()) return null
        // A refresh failure must not discard the saved ID and create a duplicate on retry.
        // `deferRefresh`: the caller starts its own refresh once it has finished its follow-up writes (see Add candidate), so the
        // person is not kept waiting for a whole workspace download here and the workspace is not downloaded twice.
        if (!options?.deferRefresh) {
          try { await refresh({ keepCurrent: true }) }
          catch { if (isCurrentSession()) notify('Candidate saved. The directory could not refresh; reopen it to try again.', 'warn') }
        }
        return isCurrentSession() ? created : null
      },
      addClient: (payload) => run(() => api.post<{ id: string }>('/clients', payload), 'Client saved'),
      addCompany: (payload) => run(() => api.post<{ id: string }>('/companies', payload), 'Company saved'),
      deleteClient: async (id) => {
        await run(() => api.del(`/clients/${id}`), 'Client deleted')
      },
      deleteCompany: async (id) => {
        await run(() => api.del(`/companies/${id}`), 'Company deleted')
      },
      deleteOrder: async (id, options) => {
        // The dialog shows the server's reason when it refuses, so a refusal is only thrown here. Once the server has
        // confirmed, the job and its candidates' applications leave every list at once (counts follow), then a quiet
        // refresh brings anything else that changed (a candidate back on the Tasks list).
        const version = authVersion.current
        await api.del(orderDeletePath(id, options?.withdrawApplications))
        if (version !== authVersion.current) return
        setData((current) => removeOrder(current, id))
        notify('Job deleted')
        void refresh({ keepCurrent: true }).catch(() => undefined)
      },
      deleteCandidate: async (id, options) => {
        // Optimistic: the candidate leaves every list now (the call below only has to confirm it), and comes
        // back with the server's reason if it refuses. The server's answer already says what changed, so there is
        // no full workspace reload; the live feed refreshes other desks and the lists that are fetched by search.
        const version = authVersion.current
        const { removed } = removeCandidate(currentData.current, id)
        markCandidateDeleted(id)
        setData((current) => removeCandidate(current, id).data)
        notify('Candidate deleted')
        try {
          await api.del(`/candidates/${id}${options?.withdrawFromOrders ? '?withdrawFromOrders=true' : ''}`)
        } catch (err) {
          unmarkCandidateDeleted(id)
          if (version === authVersion.current) {
            setData((current) => restoreCandidate(current, removed))
            notify((err as ApiError).message || 'We could not delete this candidate. Please try again.', 'warn')
            void refresh({ keepCurrent: true }).catch(() => undefined)
          }
          throw err
        }
      },
      addDesignation: async (payload) => {
        await run(() => api.post('/designations', payload), 'Designation saved')
      },
      addOrder: async (payload) => {
        await run(() => api.post('/orders', payload), 'Order created')
      },
      addTodo: async (payload) => {
        await run(() => api.post('/todos', payload), 'To-do added')
      },
      toggleTodo: async (id) => {
        const item = currentData.current.todos.find(todo => todo.id === id)
        if (item) await run(() => api.patch(`/todos/${id}`, { done: !item.done }))
      },
      deleteTodo: async (id) => {
        await run(() => api.del(`/todos/${id}`))
      },
      reassign: async (candidateIds, toUserId, reason, restartClockReason) => {
        await run(() => api.post('/candidates/reassign', { candidateIds, toUserId, reason, ...(restartClockReason ? { restartClock: true, restartReason: restartClockReason } : {}) }), 'Reassigned')
      },
      unassign: async (candidateIds) => {
        const result = await run(() => api.post<UnassignResult>('/candidates/unassign', { candidateIds }))
        const answer = result ?? { unassigned: 0, alreadyUnassigned: 0, refused: [] }
        if (result) { const message = unassignMessage(answer); notify(message.text, message.tone) }
        return answer
      },
    }
  }, [data, index, me, ready, workspaceLoaded, workspaceError, retryWorkspace, loadError, publicAgency, retryStartup, inboxUnread, toast, signIn, signOut, refresh, ensureFresh, notify, run])

  return <Ctx.Provider value={value}>{children}</Ctx.Provider>
}

/** The store when there is one, null outside the provider (small display components that only read a setting use this). */
export function useOptionalStore() {
  return useContext(Ctx)
}

export function useStore() {
  const v = useContext(Ctx)
  if (!v) throw new Error('useStore must be used inside StoreProvider')
  return v
}
