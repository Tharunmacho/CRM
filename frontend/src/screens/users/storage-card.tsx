import { useEffect, useState } from 'react'
import { HardDrive, RefreshCw } from 'lucide-react'
import { api } from '@/shared/api/client'
import { Badge, EmptyState, Panel } from '@/shared/ui/display'
import { DataTable, type Column } from '@/shared/ui/table'
import { Button } from '@/shared/ui/primitives'
import { STATE_LABEL, bucketState, sizeLabel, storageAdvice, type StorageBucket, type StorageStatus } from '@/features/storage/storage-model'
import { PanelHead, failureText } from './user-ui'
import '@/styles/storage-card.css'

const TONE = { receiving: 'green', full: 'amber', standby: 'navy' } as const

/** Settings > Storage: the server disk and every bucket documents are kept in, how full each is and which takes new files. */
export function StorageCard() {
  const [status, setStatus] = useState<StorageStatus | null>(null)
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(true)
  const [version, setVersion] = useState(0)
  useEffect(() => {
    let active = true
    setLoading(true); setError('')
    api.get<StorageStatus>('/settings/storage')
      .then(value => { if (active) setStatus(value) })
      .catch(err => { if (active) setError(failureText(err)) })
      .finally(() => { if (active) setLoading(false) })
    return () => { active = false }
  }, [version])

  const columns: Column<StorageBucket>[] = [
    { key: 'bucket', header: 'Bucket', width: '22%', align: 'center', value: b => b.bucket, render: b => <span className="sg-bucket"><strong>{b.bucket}</strong>{b.main && <Badge tone="neutral" variant="chip">Main</Badge>}</span> },
    { key: 'provider', header: 'Provider', width: '22%', align: 'center', value: b => b.provider ?? '', render: b => <span className="sg-provider">{b.provider ?? '—'}</span> },
    { key: 'used', header: 'Stored', width: '11%', align: 'center', value: b => sizeLabel(b.usedBytes) },
    { key: 'limit', header: 'Limit', width: '11%', align: 'center', value: b => b.limitBytes ? sizeLabel(b.limitBytes) : (b.sharesServerDisk ? 'Server disk' : 'No limit') },
    {
      key: 'percent', header: 'Full', width: '14%', align: 'center', value: b => b.percent == null ? '' : `${b.percent}%`,
      render: b => b.percent == null ? <span className="uv-none" aria-label="None">—</span>
        : <span className="sg-meter" title={`${b.percent}% of the limit`}><span className="sg-bar"><span style={{ width: `${Math.min(100, b.percent)}%` }} data-full={b.full || undefined} /></span>{b.percent}%</span>,
    },
    { key: 'state', header: 'Status', align: 'center', value: b => STATE_LABEL[bucketState(b)], render: b => <Badge tone={TONE[bucketState(b)]}>{STATE_LABEL[bucketState(b)]}</Badge> },
  ]
  const advice = status ? storageAdvice(status) : null
  const disk = status?.disk
  return <Panel flush className="uv-panel sg-panel tb-blue ops-fit">
    <PanelHead id="sg-title" title="Storage"
      actions={<Button size="sm" variant="secondary" icon={<RefreshCw className="h-4 w-4" />} disabled={loading} onClick={() => setVersion(v => v + 1)}>Check again</Button>} />
    {error && <p role="alert" className="uv-error as-inline">{error}</p>}
    {status && <div className="sg-summary">
      {disk && <div className="sg-disk" aria-label={`Server disk ${disk.percent}% full`}>
        <HardDrive size={16} aria-hidden="true" />
        <span>Server disk</span>
        <span className="sg-bar sg-bar-wide"><span style={{ width: `${Math.min(100, disk.percent ?? 0)}%` }} data-full={(disk.percent ?? 0) >= status.diskFullPercent || undefined} /></span>
        <strong>{sizeLabel(disk.usedBytes)} of {sizeLabel(disk.totalBytes)} ({disk.percent}%)</strong>
      </div>}
      {advice && <p role="status" className={`sg-advice sg-${advice.tone}`}>{advice.text}</p>}
    </div>}
    {status && status.backend === 's3' && <DataTable compact pageSize={50} rows={status.buckets} columns={columns} rowKey={b => b.bucket}
      empty={<EmptyState title="No buckets" />} />}
    {status && status.backend === 'local' && <EmptyState title="Documents are kept on this server's disk" />}
  </Panel>
}
