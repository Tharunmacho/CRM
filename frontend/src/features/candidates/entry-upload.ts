import type { IntakeJob, Sorting } from './use-document-intake'

/**
 * The model behind the single "Upload documents" zone on Add candidate. Any file may hold a resume, a passport and
 * an Aadhaar card in any mix; the server classifies the pages, so the page only has to show, per file, how far the
 * reading is and, per kind, what has been found so far. Plain data in, plain data out (no React, no network).
 */
export type DocKind = 'resume' | 'passport' | 'aadhaar'
export const DOC_KINDS: readonly DocKind[] = ['resume', 'passport', 'aadhaar']
export const KIND_NAME: Record<DocKind, string> = { resume: 'Resume', passport: 'Passport', aadhaar: 'Aadhaar' }
/** The draft endpoint accepts 20 job ids; the documents zone leaves room for the photo. */
export const MAX_DOCUMENT_FILES = 12

export type Tone = 'good' | 'warn' | 'bad' | 'busy' | 'muted'
const ACTIVE = new Set(['pending', 'processing', 'retry'])
export const isDocKind = (kind: string): kind is DocKind => (DOC_KINDS as readonly string[]).includes(kind)
/** Files in the documents zone: everything the server reads (resume, passport, Aadhaar), never the photo or the certificates. */
export const isDocumentJob = (job: Pick<IntakeJob, 'kind' | 'status'>) => isDocKind(job.kind) && job.status !== 'dismissed'
/** Only explicitly queued or currently reading jobs require background polling. */
export const isWorking = (job: Pick<IntakeJob, 'status'>) => ACTIVE.has(job.status)

type Scan = NonNullable<NonNullable<IntakeJob['result']>['scans']>[DocKind]
/** Provenance keys older responses stored inside `raw`; they are not read data (same rule as ocr-form). */
const LEGACY_KEYS = new Set(['local_inspection', 'source_sha256', 'source_file', 'provider_page_number'])
function scanHasData(scan: Scan | undefined): boolean {
  return !!scan && (scan.extraction_status === undefined || scan.extraction_status === 'complete')
    && !!scan.raw && Object.keys(scan.raw).some((key) => !LEGACY_KEYS.has(key))
}

const pagesOf = (value: unknown): number[] => Array.isArray(value) ? value.filter((page): page is number => typeof page === 'number' && Number.isFinite(page)) : []

/** "page 4", "pages 1-3, 5". */
export function pagesText(pages: number[]): string {
  const sorted = [...new Set(pages)].sort((a, b) => a - b)
  if (!sorted.length) return ''
  if (sorted.length === 1) return `page ${sorted[0]}`
  const parts: string[] = []
  let start = sorted[0]
  let previous = start
  for (const page of [...sorted.slice(1), Infinity]) {
    if (page === previous + 1) { previous = page; continue }
    parts.push(start === previous ? String(start) : previous === start + 1 ? `${start}, ${previous}` : `${start}–${previous}`)
    start = previous = page
  }
  return `pages ${parts.join(', ')}`
}

/** What the screen knows about the time: `now` (ms) and since when each file has been "next in line" (see `trackNextInLine`). */
export interface QueueClock { now: number; nextSince?: Record<string, number> }
/** "Next in line" is only a first-moments state: after this long it becomes "Starting…". */
export const NEXT_IN_LINE_MS = 20_000
/** An older server tells nothing about the reader: after this long in line the screen says it is still waiting. */
export const NO_READER_INFO_MS = 45_000
export const READER_DOWN = 'The reading service is not running. Ask your administrator to start it.'
export const READER_OLD = 'The document reader is running an older version. Ask your administrator to restart the CRM server.'
/** The server stops after this many failed reading attempts (a newer server says so itself as `maxAttempts`). */
export const MAX_ATTEMPTS = 4
export const STILL_WAITING = 'Taking longer than usual. Press Check again.'
export const READ_FAILED_NOTE = 'Reading failed. The file is saved.'
const maxAttemptsOf = (job: Pick<IntakeJob, 'maxAttempts'>) => typeof job.maxAttempts === 'number' && job.maxAttempts >= 1 ? Math.floor(job.maxAttempts) : MAX_ATTEMPTS
/** "Reading did not finish. Trying again (attempt 2 of 4)." */
export const retryNote = (job: Pick<IntakeJob, 'attempts' | 'maxAttempts'>) => {
  const max = maxAttemptsOf(job)
  return `Reading did not finish. Trying again (attempt ${Math.min(max, Math.max(1, job.attempts ?? 0) + 1)} of ${max}).`
}
/**
 * The short reason the server may send as `lastErrorHint`, shown only when it is plain words: one line, no stack traces,
 * paths, ids or code names, and never longer than a short sentence. Anything else is dropped (the file is safe either way).
 */
export function safeHint(value: unknown): string {
  if (typeof value !== 'string') return ''
  const line = value.replace(/\s+/g, ' ').trim()
  if (!line || line.length > 140) return ''
  if (/traceback|exception|error:|[\\/]\w|https?:|\b[0-9a-f]{8}-[0-9a-f]{4}-|\b[0-9a-f]{24,}\b|\w+Error\b|\bat \S+:\d+/i.test(line)) return ''
  return /[.!?]$/.test(line) ? line : `${line}.`
}

const WAITING = new Set(['pending', 'retry'])
/** Waiting in the reading queue (saved and queued, not yet being read). */
export const isQueued = (job: Pick<IntakeJob, 'status'>) => WAITING.has(job.status)
const aheadOf = (job: Pick<IntakeJob, 'aheadOfYou' | 'queuePosition'>): number | null => {
  const ahead = typeof job.aheadOfYou === 'number' ? job.aheadOfYou : typeof job.queuePosition === 'number' ? job.queuePosition - 1 : null
  return ahead === null || ahead < 0 ? null : ahead
}
const readerDown = (job: Pick<IntakeJob, 'reader' | 'waitingReason'>) => job.reader?.alive === false || job.waitingReason === 'reader_not_running'
/** Next to be read while a reader is alive: the only time "Next in line" is true. */
export const isNextInLine = (job: IntakeJob) => WAITING.has(job.status) && job.reader?.alive === true && !readerDown(job) && aheadOf(job) === 0
/** Remembers since when each file has been next in line (kept while it stays so, forgotten otherwise). */
export function trackNextInLine(previous: Record<string, number>, jobs: IntakeJob[], now: number): Record<string, number> {
  const next: Record<string, number> = {}
  for (const job of jobs) if (isNextInLine(job)) next[job.id] = previous[job.id] ?? now
  return next
}

/** "Waiting, 3 ahead of you" once the server tells the place in line; plain "Queued" before that. */
export function queueText(job: Pick<IntakeJob, 'aheadOfYou' | 'queuePosition'>): string {
  const ahead = typeof job.aheadOfYou === 'number' ? job.aheadOfYou : typeof job.queuePosition === 'number' ? job.queuePosition - 1 : null
  if (ahead === null || ahead < 0) return 'Queued'
  return ahead === 0 ? 'Next in line' : `Waiting, ${ahead} ahead of you`
}

/**
 * Every OTHER kind the server found in a file (`result.kinds`, keyed by the candidate document field the pages are filed in:
 * education_certificate, experience_certificate, medical, signed_offer, visa, pcc, other ...), with its pages, in page order.
 * Resume, passport and Aadhaar are not listed here: they come from `result.scans` as before. These pages are only filed on the
 * candidate when the upload is saved; they are never sent to the document reader.
 */
export function extraKinds(job: Pick<IntakeJob, 'result'>): { kind: string; pages: number[] }[] {
  const raw = (job.result as { kinds?: unknown } | undefined)?.kinds
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return []
  return Object.entries(raw as Record<string, unknown>)
    .filter(([kind]) => /^[a-z][a-z_]{0,40}$/.test(kind) && !isDocKind(kind))
    .map(([kind, pages]) => ({ kind, pages: [...new Set(pagesOf(pages))].sort((a, b) => a - b) }))
    .filter((item) => item.pages.length > 0)
    .sort((a, b) => a.pages[0] - b.pages[0])
}

export interface Finding { kind: DocKind; pages: number[]; read: boolean }
/** What one file turned out to contain, as far as the server has said. A kind is found once pages were assigned to it or it was read. */
export function jobFindings(job: IntakeJob): Finding[] {
  const result = job.result
  if (!result) return []
  const found: Finding[] = []
  for (const kind of DOC_KINDS) {
    const scan = result.scans?.[kind]
    const inspection = scan?.inspection ?? result.inspection
    const pages = pagesOf(scan?.inspection?.selected_pages).length ? pagesOf(scan?.inspection?.selected_pages) : pagesOf((inspection as Record<string, unknown> | undefined)?.[`${kind}_pages`])
    const read = scanHasData(scan)
    if (read || pages.length) found.push({ kind, pages, read })
  }
  return found
}

/** The page sorting the server reported for a file (`result.sorting`), or null for an older server / a file not sorted yet. */
export function sortingOf(job: Pick<IntakeJob, 'result'>): Sorting | null {
  const value = (job.result as { sorting?: unknown } | undefined)?.sorting as Partial<Sorting> | undefined
  if (!value || typeof value !== 'object' || typeof value.pageCount !== 'number' || value.pageCount < 1 || !Array.isArray(value.pages)) return null
  return { ...value, pageCount: value.pageCount, pagesRead: Number(value.pagesRead) || 0, pagesSorted: Number(value.pagesSorted) || 0, step: String(value.step ?? ''), pages: value.pages } as Sorting
}
const SORT_OPEN = new Set(['sorting', 'waiting'])
/** The file is being sorted right now (also while it waits for its next turn between two passes of the reader). */
export const isSorting = (job: Pick<IntakeJob, 'status' | 'result'>): boolean => {
  const sorting = sortingOf(job)
  return !!sorting && SORT_OPEN.has(sorting.step) && ACTIVE.has(job.status)
}
/**
 * "Page 5 of 27 · sorting": the page being read now (else the next one to read), honest about a wait ("waiting for its next turn") and about
 * a page read again after a time-out. Empty when the server has said nothing about the pages.
 */
export function sortingLine(job: Pick<IntakeJob, 'status' | 'result'>): string {
  const sorting = sortingOf(job)
  if (!sorting || !SORT_OPEN.has(sorting.step)) return ''
  const reading = (sorting.reading ?? []).filter((page) => Number.isFinite(page))
  const current = reading.length ? Math.min(...reading) : Math.min(sorting.pageCount, sorting.pagesRead + 1)
  const again = sorting.pages.filter((page) => page.state === 'retry').map((page) => `page ${page.page}: ${page.reason ?? 'time ran out - retrying'}`)
  const head = `Page ${current} of ${sorting.pageCount} · ${sorting.step === 'waiting' ? 'waiting for its next turn' : 'sorting'}`
  return again.length ? `${head} · ${again.slice(0, 2).join(', ')}` : head
}
/** One line per kind found once the file is sorted: "Resume · pages 1–2". Kinds in the order of their first page. */
export function foundLines(job: Pick<IntakeJob, 'result'>): string[] {
  const sorting = sortingOf(job)
  if (!sorting || sorting.step !== 'done') return []
  const groups = new Map<string, number[]>()
  for (const page of sorting.pages) if (page.kind && page.kind !== 'other') groups.set(page.kind, [...(groups.get(page.kind) ?? []), page.page])
  return [...groups].map(([kind, pages]) => `${chipLabel(kind)} · ${pagesText(pages)}`)
}
export interface UnplacedPage { page: number; reason: string }
/** The pages of a sorted file that could not be placed, each with a plain reason: the person picks the right field for each one. */
export function unplacedPages(job: Pick<IntakeJob, 'result'>): UnplacedPage[] {
  const sorting = sortingOf(job)
  if (!sorting || sorting.step !== 'done') return []
  return (sorting.unplaced ?? []).filter((item) => Number.isInteger(item.page) && typeof item.reason === 'string')
    .map((item) => ({ page: item.page, reason: item.reason })).sort((a, b) => a.page - b.page)
}
/** The fields a page can be placed in with one click (the first few are shown as buttons, the rest in a list). */
export const PLACE_CHOICES: readonly string[] = ['resume', 'passport', 'aadhaar', 'education_certificate', 'experience_certificate', 'medical', 'signed_offer', 'visa', 'pcc', 'air_ticket']
export const PLACE_BUTTONS = 6

export interface FileRow {
  id: string
  name: string
  sizeKb: number
  url: string
  state: 'queued' | 'reading' | 'done' | 'review' | 'failed' | 'attached'
  label: string
  tone: Tone
  /** The reason, for a failed or unclear file, or what a stuck queue needs. */
  note: string
  /** A small safe reason from the server (`lastErrorHint`), or ''. Never raw error text. */
  hint: string
  canRetry: boolean
  /** When set, the retry is a text button with this label ("Try now" while retrying, "Try again" once failed) instead of the small icon. */
  retryLabel: string
  /** Offer "Enter details manually" (a file that could not be read; the form is filled by hand). */
  canEnterManually: boolean
  /** Why a queued file is not moving: no reader is running, or an older server said nothing for a long time. null while all is well. */
  stalled: 'reader' | 'unknown' | null
  /** Offer "Check again" (ask the server for the reader state now). */
  canCheckAgain: boolean
  findings: Finding[]
  /** "Page 5 of 27 · sorting" while the pages are being sorted (empty otherwise). */
  sortLine: string
  /** One line per kind found once sorted ("Resume · pages 1–2"). */
  foundLines: string[]
  /** Pages that could not be placed, each with a plain reason and a choice of field. */
  unplaced: UnplacedPage[]
}

/** "245 KB" or "1.2 MB". */
export function sizeText(sizeKb: number): string {
  return sizeKb >= 1024 ? `${(sizeKb / 1024).toFixed(1).replace(/\.0$/, '')} MB` : `${Math.max(1, Math.round(sizeKb))} KB`
}

/** "Resume · Passport": which documents one file turned out to hold, without page numbers. */
export function findingsNames(findings: Finding[]): string {
  return findings.map((item) => KIND_NAME[item.kind]).join(' · ')
}

const NEEDS_LOOK = 'We could not find anything we can read here. Check the file, or type the details yourself.'

/** A file in line, told honestly: never "Next in line" for good, and a dead or unknown reader is said out loud. */
function queuedRow(job: IntakeJob, base: Omit<FileRow, 'state' | 'label' | 'tone'>, clock?: QueueClock): FileRow {
  const now = clock?.now ?? Date.now()
  const queued = { ...base, state: 'queued' as const }
  if (job.status === 'uploaded') return { ...queued, label: 'Waiting to read', tone: 'muted' }
  if (job.status === 'retry' && (job.attempts ?? 0) > 0) {
    // A reading attempt ended without a result: say so, and that it is being tried again. Never "restart the server".
    const down = readerDown(job)
    return {
      ...queued, label: 'Trying again', tone: 'warn', note: down ? `${retryNote(job)} ${READER_DOWN}` : retryNote(job), hint: safeHint(job.lastErrorHint),
      canRetry: true, retryLabel: 'Try now', stalled: down ? 'reader' : null, canCheckAgain: down,
    }
  }
  if (readerDown(job)) return { ...queued, label: 'Waiting', tone: 'warn', note: READER_DOWN, stalled: 'reader', canCheckAgain: true }
  const ahead = aheadOf(job)
  if (!job.reader) {
    // An older server sends nothing about the reader. Say what is known, and own up to it only for a file never tried yet.
    const since = Date.parse(job.queuedAt ?? job.createdAt)
    if ((job.attempts ?? 0) === 0 && Number.isFinite(since) && now - since > NO_READER_INFO_MS) return { ...queued, label: 'Still waiting', tone: 'warn', note: STILL_WAITING, stalled: 'unknown', canCheckAgain: true }
    return { ...queued, label: ahead !== null && ahead > 0 ? queueText(job) : 'Queued', tone: 'muted' }
  }
  const note = job.reader.outdated ? READER_OLD : ''
  if (ahead === 0) {
    const waited = now - (clock?.nextSince?.[job.id] ?? now)
    return { ...queued, label: waited > NEXT_IN_LINE_MS ? 'Starting…' : 'Next in line', tone: 'muted', note }
  }
  return { ...queued, label: queueText(job), tone: 'muted', note }
}

export function fileRow(job: IntakeJob, clock?: QueueClock): FileRow {
  const findings = jobFindings(job)
  const base = { id: job.id, name: job.filename, sizeKb: job.sizeKb, url: job.originalUrl, findings, note: '', hint: '', canRetry: false, retryLabel: '', canEnterManually: false, stalled: null, canCheckAgain: false,
    sortLine: sortingLine(job), foundLines: foundLines(job), unplaced: unplacedPages(job) }
  // A file being sorted between two passes of the reader is not "waiting in line": it is being read, and says which page.
  if (isSorting(job) && job.status !== 'processing') return { ...base, state: 'reading', label: 'Reading', tone: 'busy' }
  switch (job.status) {
    case 'processing': return { ...base, state: 'reading', label: 'Reading', tone: 'busy' }
    case 'pending': case 'retry': case 'uploaded': return queuedRow(job, base, clock)
    case 'failed': return { ...base, state: 'failed', label: 'Reading failed', tone: 'bad', note: READ_FAILED_NOTE, hint: safeHint(job.lastErrorHint), canRetry: true, retryLabel: 'Try again', canEnterManually: true }
    case 'needs_review': return { ...base, state: 'review', label: 'Needs a look', tone: 'warn', note: job.lastError || '', canRetry: true }
    case 'attached': return { ...base, state: 'attached', label: 'Attached', tone: 'good' }
    default: {
      const readSomething = findings.length > 0 || !job.result || extraKinds(job).length > 0
      return readSomething ? { ...base, state: 'done', label: 'Done', tone: 'good' } : { ...base, state: 'review', label: 'Needs a look', tone: 'warn', note: NEEDS_LOOK, canRetry: true }
    }
  }
}

/** One row per file, in the order they were added (so rows never jump while the reading goes on). */
export function fileRows(jobs: IntakeJob[], clock?: QueueClock): FileRow[] {
  return jobs.filter(isDocumentJob)
    .map((job, index) => ({ job, index }))
    .sort((a, b) => a.job.createdAt.localeCompare(b.job.createdAt) || a.index - b.index)
    .map(({ job }) => fileRow(job, clock))
}

export interface FoundChip {
  /** resume, passport or aadhaar (always listed), or the field of another kind found in a file (education_certificate, medical ...). */
  kind: string
  /** idle: not found yet. reading: found, being read. done: read and the form filled. review: found but could not be read. */
  state: 'idle' | 'reading' | 'done' | 'review'
  label: string
  /** "2 pages", "5 pages · 2 files" or "2 files" (empty when the server has not said which pages). */
  detail: string
  /** The pages found, merged over all files (page numbers, for the record). */
  pages: number[]
  /** How many pages of this kind were found over all files (a page counted once per file). */
  pageCount: number
  files: number
  /** True for a kind found beyond the three identity kinds: it is only filed on the candidate, not read. */
  extra?: boolean
}

/** The chip names, plural where the candidate usually has several ("Education certificates"). */
export const CHIP_LABEL: Record<string, string> = {
  resume: 'Resume', passport: 'Passport', aadhaar: 'Aadhaar',
  education_certificate: 'Education certificates', experience_certificate: 'Experience certificates',
  medical: 'Medical', signed_offer: 'Signed offer', visa: 'Visa', pcc: 'Police clearance', photo: 'Photo', other: 'Other',
}
/** The order the chips take after the three identity kinds, so they never jump about while the reading goes on. Unknown kinds go before "Other". */
const CHIP_ORDER = ['education_certificate', 'experience_certificate', 'medical', 'signed_offer', 'visa', 'pcc', 'photo']
const chipRank = (kind: string) => {
  const at = CHIP_ORDER.indexOf(kind)
  return at >= 0 ? at : kind === 'other' ? CHIP_ORDER.length + 1 : CHIP_ORDER.length
}
/** "Education certificates" for a kind; one the screen has no name for gets its field name in plain words. */
export const chipLabel = (kind: string) => CHIP_LABEL[kind] ?? kind.replace(/_/g, ' ').replace(/^./, (letter) => letter.toUpperCase())
const pageCountText = (count: number) => `${count} ${count === 1 ? 'page' : 'pages'}`
const chipDetail = (pageCount: number, files: number) => [pageCount > 0 ? pageCountText(pageCount) : '', files > 1 ? `${files} files` : ''].filter(Boolean).join(' · ')

/**
 * The three identity kinds in a fixed order (found ones carry the state of the reading, the others stay `idle`: the screen shows only
 * the found ones), then one chip for every other kind found in the files in the order of `CHIP_LABEL`, each with its page count.
 */
export function foundChips(jobs: IntakeJob[], labelOf: (kind: string) => string = chipLabel): FoundChip[] {
  const docs = jobs.filter(isDocumentJob)
  const assignments = new Map(docs.map(job => {
    const sorting = sortingOf(job)
    const kinds = job.result?.kinds
    if (isWorking(job)) return [job, undefined] as const
    if (sorting?.step !== 'done') return [job, kinds] as const
    const grouped: Record<string, number[]> = Object.create(null)
    for (const page of sorting.pages) {
      if (page.kind) (grouped[page.kind] ??= []).push(page.page)
    }
    return [job, grouped] as const
  }))
  const identity = DOC_KINDS.map((kind): FoundChip => {
    const hits = docs.flatMap(job => {
      const saved = assignments.get(job)
      const finding = jobFindings(job).find(item => item.kind === kind)
      if (!saved || (!(kind in saved) && sortingOf(job)?.step !== 'done')) return finding ? [{ job, finding }] : []
      const pages = pagesOf(saved[kind])
      return pages.length ? [{ job, finding: { kind, pages, read: scanHasData(job.result?.scans?.[kind]) } }] : []
    })
    const name = labelOf(kind)
    if (!hits.length) return { kind, state: 'idle' as const, label: name, detail: '', pages: [], pageCount: 0, files: 0 }
    const pages = [...new Set(hits.flatMap((hit) => hit.finding.pages))].sort((a, b) => a - b)
    const pageCount = hits.reduce((sum, hit) => sum + new Set(hit.finding.pages).size, 0)
    const read = hits.some((hit) => hit.finding.read)
    const working = hits.some((hit) => isWorking(hit.job))
    const state = read ? 'done' as const : working ? 'reading' as const : 'review' as const
    const label = state === 'review' ? `${name} needs a look` : name
    return { kind, state, label, detail: chipDetail(pageCount, hits.length), pages, pageCount, files: hits.length }
  })
  const more = new Map<string, { pages: number[]; pageCount: number; files: number }>()
  for (const job of docs) {
    for (const found of extraKinds({ result: { kinds: assignments.get(job) ?? job.result?.kinds } })) {
      const seen = more.get(found.kind) ?? { pages: [], pageCount: 0, files: 0 }
      more.set(found.kind, { pages: [...new Set([...seen.pages, ...found.pages])].sort((a, b) => a - b), pageCount: seen.pageCount + found.pages.length, files: seen.files + 1 })
    }
  }
  const extra = [...more].sort((a, b) => chipRank(a[0]) - chipRank(b[0]) || a[0].localeCompare(b[0])).map(([kind, found]): FoundChip => ({
    kind, state: 'done', label: labelOf(kind), detail: chipDetail(found.pageCount, found.files),
    pages: found.pages, pageCount: found.pageCount, files: found.files, extra: true,
  }))
  return [...identity, ...extra]
}

/** What is in the form for the progress strip: a kind counts once found, or while a file of that kind is still being read. */
export function documentPresence(jobs: IntakeJob[]): Record<DocKind, boolean> {
  const chips = foundChips(jobs)
  const docs = jobs.filter(isDocumentJob)
  const result = {} as Record<DocKind, boolean>
  for (const chip of chips) if (isDocKind(chip.kind)) result[chip.kind] = chip.state !== 'idle' || docs.some((job) => job.kind === chip.kind && (isWorking(job) || !job.result))
  return result
}

export interface ReadingStep { key: 'saved' | 'line' | 'sorting' | 'reading'; label: string; state: 'done' | 'active' | 'todo' }
export interface ReadingStatus { steps: ReadingStep[]; text: string }
/** "45 s", "1 min 20 s". */
export function elapsedText(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000))
  return seconds < 60 ? `${seconds} s` : `${Math.floor(seconds / 60)} min${seconds % 60 ? ` ${seconds % 60} s` : ''}`
}
/** After this long on one file the screen says that a long scan takes a few minutes (it is still working). */
export const SLOW_READ_MS = 90_000
/**
 * Where the reading of the dropped files really is, in plain words, from what the server already tells (no guessing): saved, in line for
 * the reader, the pages being sorted by what is on them, then each kind found being read. `text` is one honest sentence for the strip
 * under the drop zone; the steps say which part is done, running or still to come. Pure: `now` (ms) is passed in.
 */
export function readingStatus(jobs: IntakeJob[], now: number = Date.now()): ReadingStatus {
  const docs = jobs.filter(isDocumentJob)
  if (!docs.length) return { steps: [], text: '' }
  const waiting = docs.filter((job) => (job.status === 'uploaded' || job.status === 'pending' || job.status === 'retry') && !isSorting(job))
  const running = docs.filter((job) => job.status === 'processing' || isSorting(job))
  const open = waiting.length + running.length
  const names = foundChips(docs).filter((chip) => chip.state !== 'idle').map((chip) => chip.label.replace(/ needs a look$/, ''))
  const startedAt = running.map((job) => Date.parse(sortingOf(job)?.startedAt ?? job.startedAt ?? '')).filter(Number.isFinite)
  const elapsed = startedAt.length ? now - Math.min(...startedAt) : 0
  const sorting = running.length > 0 && names.length === 0
  const steps: ReadingStep[] = [
    { key: 'saved', label: 'Saved', state: 'done' },
    { key: 'line', label: 'In line for the reader', state: running.length > 0 || waiting.length === 0 ? 'done' : 'active' },
    { key: 'sorting', label: 'Sorting the pages', state: sorting ? 'active' : names.length > 0 || open === 0 ? 'done' : 'todo' },
    { key: 'reading', label: 'Reading what was found', state: open === 0 ? 'done' : names.length > 0 ? 'active' : 'todo' },
  ]
  if (open === 0) return { steps, text: names.length ? `Found ${names.join(', ')}.` : '' }
  if (running.length === 0) {
    const down = waiting.some((job) => job.reader?.alive === false || job.waitingReason === 'reader_not_running')
    return { steps, text: down ? `Saved. ${READER_DOWN}` : 'Saved. Waiting for the reader to pick it up…' }
  }
  const slow = elapsed > SLOW_READ_MS ? ' A long scan takes a few minutes; it is still working.' : ''
  const live = running.map((job) => sortingLine(job)).find(Boolean)
  if (sorting) return { steps, text: live ? `${live}… ${elapsedText(elapsed)}.${slow}` : `Sorting the pages by what is on them… ${elapsedText(elapsed)}.${slow}` }
  return { steps, text: `Found ${names.join(', ')}. Reading ${names.length === 1 ? 'it' : 'them'} now… ${elapsedText(elapsed)}.${slow}` }
}

export interface ReadProgress { total: number; finished: number; working: number; failed: number; percent: number; text: string }
/** "3 of 10 read" over all files in the zone. */
export function readProgress(rows: FileRow[]): ReadProgress {
  const total = rows.length
  const working = rows.filter((row) => row.state === 'queued' || row.state === 'reading').length
  const failed = rows.filter((row) => row.state === 'failed').length
  const finished = total - working
  return { total, finished, working, failed, percent: total ? Math.round((100 * finished) / total) : 0, text: `${finished} of ${total} read` }
}

const SEVERAL_PEOPLE = /different candidate identities|more than one person|people and pages/i
/** The server found several people in the upload (or said so when saving). Only then does "Check people in documents" appear. */
export function severalPeopleFound(jobs: IntakeJob[], suggested = false): boolean {
  if (suggested) return true
  return jobs.some((job) => {
    if (job.lastError && SEVERAL_PEOPLE.test(job.lastError)) return true
    const result = job.result as { warnings?: unknown; people?: unknown; peopleCount?: unknown; scans?: Record<string, { warnings?: unknown }> } | undefined
    if (!result) return false
    if (typeof result.peopleCount === 'number' && result.peopleCount > 1) return true
    if (Array.isArray(result.people) && result.people.length > 1) return true
    const warnings = [result.warnings, ...Object.values(result.scans ?? {}).map((scan) => scan?.warnings)].flatMap((value) => Array.isArray(value) ? value : [])
    return warnings.some((warning) => typeof warning === 'string' && SEVERAL_PEOPLE.test(warning))
  })
}

/** Remove routine OCR advisories only at the upload presentation boundary. */
export function uploadMessage(message: string): string {
  return message
    .replace(/The passport reader sent back nothing for some passport pages[^.]*\.|The document reader answered for only part of the Aadhaar pages[^.]*\.|The details it found were kept; check the rest against (?:the original passport|those pages of the original)\.|personal\/passport text LLM returned no usable fields\.?/gi, '')
    .replace(/Different parts of the resu(?:m(?:e)?)?$|Different parts of the resume gave different values for [\s\S]*?(?:The first was kept; check them against the original\.|$)|Resume: different parts gave different values\. The first was kept; please check\./gi, '')
    .replace(/Some pages could not be read\. Check the original file\.|(?:This document contains different candidate identities|Different candidate identities were found)\.(?: Open Review people and pages before saving(?: any candidate)?\.)?/gi, '').trim()
}
