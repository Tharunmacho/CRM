import { Component, useEffect, useState, type ReactNode } from 'react'
import { useAgency } from '@/shared/state/use-agency'
import { useTheme } from '@/shared/lib/theme'
import { brandLogoSrc, LOGO_HEIGHT, LOGO_WIDTH } from '@/shared/lib/brand-images'

function Bone({ className = '' }: { className?: string }) {
  return <span className={`sk ${className}`} aria-hidden="true" />
}

/**
 * Placeholder for a screen whose records are still arriving. It mirrors the real layout
 * (heading, summary cards, table or detail panels) so the page does not jump on arrival.
 */
export function PageSkeleton({ variant = 'list', label = 'Loading' }: { variant?: 'list' | 'detail'; label?: string }) {
  return (
    <div role="status" aria-label={label} aria-busy="true" className="sk-page">
      <span className="sr-only">{label}…</span>
      {variant === 'detail' && <Bone className="sk-back" />}
      <div className="sk-head">
        <div className="sk-head-copy"><Bone className="sk-title" /><Bone className="sk-line" /></div>
        <div className="sk-actions"><Bone className="sk-button" /><Bone className="sk-button sk-button-primary" /></div>
      </div>
      <div className="sk-cards">
        {[0, 1, 2, 3].map((item) => <div key={item} className="sk-card"><Bone className="sk-line sk-short" /><Bone className="sk-value" /><Bone className="sk-line sk-mid" /></div>)}
      </div>
      {variant === 'detail' ? (
        <div className="sk-panel">
          <Bone className="sk-line sk-mid" />
          <div className="sk-grid">{[0, 1, 2, 3, 4, 5].map((item) => <div key={item}><Bone className="sk-line sk-short" /><Bone className="sk-line" /></div>)}</div>
        </div>
      ) : null}
      <div className="sk-panel sk-panel-flush">
        <div className="sk-toolbar"><Bone className="sk-search" /><Bone className="sk-chip" /><Bone className="sk-chip" /></div>
        {[0, 1, 2, 3, 4, 5].map((item) => (
          <div key={item} className="sk-row">
            <Bone className="sk-avatar" />
            <div className="sk-row-copy"><Bone className="sk-line sk-mid" /><Bone className="sk-line sk-short" /></div>
            <Bone className="sk-line sk-cell" /><Bone className="sk-line sk-cell sk-hide-sm" /><Bone className="sk-pill" />
          </div>
        ))}
      </div>
    </div>
  )
}

/** The outcome of a record read: a skeleton while it runs, a retry panel when it fails (or, with its own title, when it is slow). */
export function SnapshotState({ error, onRetry, retryLabel = 'Try again', variant, label, title = 'We could not load this page' }: {
  error?: string; onRetry?: () => void; retryLabel?: string; variant?: 'list' | 'detail'; label?: string; title?: string
}) {
  if (!error) return <PageSkeleton variant={variant} label={label} />
  return (
    <div role="alert" className="sk-error">
      <p className="sk-error-title">{title}</p>
      <p className="sk-error-copy">{error}</p>
      {onRetry && <button type="button" className="workspace-loading-retry" onClick={onRetry}>{retryLabel}</button>}
    </div>
  )
}

const SLOW_NOTE = 'This is taking longer than usual. Your saved work is safe.'
/** The workspace's slow note waits this long: well past a cold start of a large workspace, well short of the 30-second read timeout. */
const WORKSPACE_SLOW_MS = 15_000

/**
 * The content area while the signed-in person's workspace is on its way. The sidebar and top bar are already usable; the
 * page skeleton stands in here. Only a genuinely long wait adds a note with a retry, and a failed read shows its reason
 * with the same retry, which reads the workspace again (not the whole page) and starts the wait over.
 */
export function WorkspaceLoading({ error, onRetry, variant }: { error: string | null; onRetry: () => void; variant?: 'list' | 'detail' }) {
  const [attempt, setAttempt] = useState(0)
  const [slow, setSlow] = useState(false)
  useEffect(() => {
    setSlow(false)
    const timer = window.setTimeout(() => setSlow(true), WORKSPACE_SLOW_MS)
    return () => window.clearTimeout(timer)
  }, [attempt])
  const retry = () => { setAttempt((value) => value + 1); onRetry() }
  if (error) return <SnapshotState error={error} onRetry={retry} />
  if (slow) return <SnapshotState title="Still opening your workspace" error={SLOW_NOTE} onRetry={retry} />
  return <PageSkeleton variant={variant} label="Opening your workspace" />
}

export function PageLoading({ fullScreen = false, onRetry, retryLabel = 'Retry connection' }: { fullScreen?: boolean; onRetry?: () => void; retryLabel?: string }) {
  const [slow, setSlow] = useState(false)
  const agency = useAgency()
  const { theme } = useTheme()
  useEffect(() => {
    if (slow) return
    const timer = window.setTimeout(() => setSlow(true), 6_000)
    return () => window.clearTimeout(timer)
  }, [slow])
  if (!fullScreen) return slow && onRetry
    ? <SnapshotState title="Still opening this page" error={SLOW_NOTE} onRetry={onRetry} retryLabel={retryLabel} />
    : <PageSkeleton />
  return (
    <div role="status" aria-label="Opening your workspace" className="workspace-loading is-fullscreen">
      <div className="splash">
        <span className="splash-logo" role="img" aria-label={agency.name}>
          <img src={brandLogoSrc(theme)} alt="" width={LOGO_WIDTH} height={LOGO_HEIGHT} decoding="async" />
        </span>
        <div className="splash-track" aria-hidden="true"><span /></div>
        <p className={`splash-note ${slow ? 'is-visible' : ''}`}>{slow ? SLOW_NOTE :' '}</p>
        {slow && onRetry && <button type="button" className="workspace-loading-retry" onClick={() => { setSlow(false); onRetry() }}>{retryLabel}</button>}
      </div>
    </div>
  )
}

/** A failed page download or render should offer recovery instead of a blank screen. */
export class PageBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false }

  static getDerivedStateFromError() {
    return { failed: true }
  }

  componentDidCatch(error: unknown, info: { componentStack?: string | null }) {
    // A tab opened before deployment can still refer to a removed route chunk.
    // Recover on navigation, never during a speculative background prefetch.
    if (error instanceof Error && /failed to fetch dynamically imported module|loading chunk [\w-]+ failed|importing a module script failed|unable to preload css/i.test(error.message)) {
      try {
        const key = 'crm.route-download-retry'
        const now = Date.now()
        if (now - Number(sessionStorage.getItem(key) || 0) > 60_000) {
          sessionStorage.setItem(key, String(now))
          window.location.reload()
          return
        }
      } catch {
        // Keep manual reload available when browser storage is disabled.
      }
    }
    console.error('Page failed to render', error, info.componentStack?.split('\n').slice(0, 6).join('\n'))
  }

  render() {
    if (!this.state.failed) return this.props.children
    return (
      <div className="flex min-h-screen items-center justify-center bg-canvas px-6">
        <div role="alert" className="max-w-sm text-center">
          <h1 className="text-h3 font-semibold text-ink">This page did not open</h1>
          <button
            type="button"
            onClick={() => window.location.reload()}
            className="mt-4 rounded-control bg-navy-600 px-4 py-2 text-[14px] font-medium text-[color:var(--on-primary)] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-navy-500"
          >
            Reload page
          </button>
        </div>
      </div>
    )
  }
}
