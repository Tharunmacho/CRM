import { useState, type CSSProperties } from 'react'
import { Link } from 'react-router-dom'
import { ArrowRight } from 'lucide-react'
import { INTAKE_SOURCES, colourOf, number } from '@/features/dashboard/components/intake-model'
import { PERIODS, type bankChartCounts, type Period } from '@/features/dashboard/metrics'

interface Slice { key: string; label: string; color: string; value: number }

const percent = (part: number, total: number) => (total ? Math.round(part / total * 1000) / 10 : 0)

const ASSIGNMENTS = [
  { key: 'assigned', label: 'Assigned', color: 'var(--ds-violet)' },
  { key: 'unassigned', label: 'Unassigned', color: 'var(--ds-amber)' },
] as const

const SIZE = 240, STROKE = 20, RADIUS = (SIZE - STROKE) / 2 - 6, CIRCUMFERENCE = 2 * Math.PI * RADIUS

/** The centre shows the whole period's total even when the legend hides or highlights a slice. */
function Donut({ title, total, slices, visible, hover, onHover, loading }: { title: string; total: number; slices: Slice[]; visible: string[]; hover: string | null; onHover: (key: string | null) => void; loading?: boolean }) {
  const parts = slices.filter(slice => visible.includes(slice.key) && slice.value > 0)
  const visibleTotal = parts.reduce((sum, slice) => sum + slice.value, 0)
  const many = parts.length > 1
  // Rounded ends reach half a stroke beyond each arc, so the gap between arcs is a stroke wide plus a little air.
  const gap = many ? STROKE + 5 : 0
  let offset = 0
  return <div className="sg-donut">
    <svg viewBox={`0 0 ${SIZE} ${SIZE}`} role="img" aria-label={`${title}: ${slices.map(slice => `${slice.label} ${slice.value}`).join(', ')}.`} onMouseLeave={() => onHover(null)}>
      <circle cx={SIZE / 2} cy={SIZE / 2} r={RADIUS} className="sg-ring" strokeWidth={STROKE} />
      <circle cx={SIZE / 2} cy={SIZE / 2} r={RADIUS - STROKE / 2 - 8} className="sg-disc" />
      <g transform={`rotate(-90 ${SIZE / 2} ${SIZE / 2})`}>
        {parts.map(slice => {
          const length = slice.value / visibleTotal * CIRCUMFERENCE
          const start = offset
          offset += length
          // A tiny share still shows as a dot; the arc starts half a gap in so the round caps do not touch.
          const drawn = many ? Math.max(0.01, length - gap) : CIRCUMFERENCE
          return <circle key={`${slice.key}:${Math.round(length)}`} cx={SIZE / 2} cy={SIZE / 2} r={RADIUS} fill="none" stroke={slice.color} strokeWidth={hover === slice.key ? STROKE + 5 : STROKE}
            strokeLinecap={many ? 'round' : 'butt'} strokeDasharray={`${drawn} ${CIRCUMFERENCE - drawn}`} strokeDashoffset={-(start + (many ? gap / 2 : 0))}
            className={`sg-arc${hover === slice.key ? ' is-hot' : ''}${hover && hover !== slice.key ? ' is-dim' : ''}`} style={{ '--c': CIRCUMFERENCE, '--d': drawn, '--glow': slice.color } as CSSProperties}
            onMouseEnter={() => onHover(slice.key)} onClick={() => onHover(hover === slice.key ? null : slice.key)} />
        })}
      </g>
    </svg>
    <div className="sg-centre" aria-hidden="true">
      {loading ? <span className="sk sg-wait" /> : <><b>{number(total)}</b>
      <span>{total === 1 ? 'candidate' : 'candidates'}</span></>}
    </div>
  </div>
}

/** One round graph with its legend: a count and a share per slice. The names show or hide a slice. */
function RoundCard({ title, tone, slices, bankPath, loading }: {
  title: string; tone: string; slices: Slice[]; bankPath: string; loading: boolean
}) {
  const [off, setOff] = useState<string[]>([])
  const [hover, setHover] = useState<string | null>(null)
  const visible = slices.map(slice => slice.key).filter(key => !off.includes(key))
  const toggle = (key: string) => setOff(previous => previous.includes(key) ? previous.filter(item => item !== key) : previous.length >= slices.length - 1 ? previous : [...previous, key])
  const all = slices.reduce((sum, slice) => sum + slice.value, 0)
  const shown = slices.filter(slice => visible.includes(slice.key)).reduce((sum, slice) => sum + slice.value, 0)
  const top = slices.reduce((best, slice) => (slice.value > best.value ? slice : best), slices[0])
  return <section className={`sg-card ${tone}${loading ? ' is-loading' : ''}`} aria-label={title} aria-busy={loading || undefined}>
    <div className="sg-body">
      <Donut title={title} total={all} slices={slices} visible={visible} hover={hover} onHover={setHover} loading={loading} />
      <ul className="sg-list" aria-label={`Show or hide a slice of ${title}`}>{slices.map(slice => {
        const on = visible.includes(slice.key)
        return <li key={slice.key}>
          <button type="button" aria-pressed={on} style={{ '--slice': slice.color } as CSSProperties} className={`sg-row${on ? '' : ' is-off'}${slice.value === 0 ? ' is-zero' : ''}${hover === slice.key ? ' is-hot' : ''}`} title={on ? `Hide ${slice.label}` : `Show ${slice.label}`}
            onClick={() => toggle(slice.key)} onMouseEnter={() => on && setHover(slice.key)} onMouseLeave={() => setHover(null)}>
            <i aria-hidden="true" />
            <span className="sg-name">{slice.label}</span>
            <b>{loading ? '–' : number(slice.value)}</b>
            <em>{loading ? '–' : `${percent(slice.value, all)}%`}</em>
            <span className="sg-bar" aria-hidden="true"><s style={{ width: loading ? 0 : `${percent(slice.value, all)}%` }} /></span>
          </button>
        </li>
      })}</ul>
    </div>
    <footer className="sg-foot">
      <p className="sg-insight">{loading ? 'Counting candidates…' : all === 0 ? 'No candidates in this period yet.' : <><b>{top.label}</b> is the largest: {number(top.value)} ({percent(top.value, all)}%).{shown < all ? ` Showing ${number(shown)} of ${number(all)}.` : ''}</>}</p>
      <Link className="sg-open" to={bankPath}>Open Data Bank<ArrowRight size={15} /></Link>
    </footer>
  </section>
}

/** `loading`: the candidates the counts come from are still on their way, so the cards keep their place and show no figures yet (never zeros). */
export function DashboardGraphs({ counts, bankPath, period, setPeriod, loading = false }: {
  counts: ReturnType<typeof bankChartCounts>; bankPath: string; period: Period; setPeriod: (value: Period) => void; loading?: boolean
}) {
  const sources = INTAKE_SOURCES.map(source => ({ ...source, color: colourOf(source.key), value: counts.sources[source.key] }))
  const assignments = ASSIGNMENTS.map(item => ({ ...item, value: counts.assignments[item.key] }))
  return <div className="sg-section">
    <div className="sg-bar-top">
      <h2>Data Bank overview</h2>
      <div className="sg-seg" role="group" aria-label="Period">{PERIODS.map(option => <button key={option.value} type="button" aria-pressed={period === option.value} className={period === option.value ? 'is-active' : ''} onClick={() => setPeriod(option.value)}>{option.short}</button>)}</div>
    </div>
    <div className="sg-grid">
      <RoundCard title="Candidate sources" tone="sg-blue" slices={sources} bankPath={bankPath} loading={loading} />
      <RoundCard title="Recruiter assignment" tone="sg-violet" slices={assignments} bankPath={bankPath} loading={loading} />
    </div>
  </div>
}
