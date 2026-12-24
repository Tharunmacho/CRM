/** The Storage panel: where documents are kept and how full each place is (GET /api/settings/storage). */
export interface StorageBucket {
  bucket: string
  provider: string | null
  main: boolean
  sharesServerDisk: boolean
  usedBytes: number | null
  limitBytes: number | null
  percent: number | null
  full: boolean
  receiving: boolean
}

export interface StorageStatus {
  backend: 's3' | 'local'
  disk: { totalBytes: number; usedBytes: number; percent: number | null } | null
  diskFullPercent: number
  buckets: StorageBucket[]
}

/** 6.8 GB, 512 MB, 0 B: decimal units, as storage providers bill them. */
export function sizeLabel(bytes: number | null | undefined): string {
  if (bytes == null) return '—'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let value = bytes
  let unit = 0
  while (value >= 1000 && unit < units.length - 1) { value /= 1000; unit += 1 }
  return `${unit === 0 || value >= 100 ? Math.round(value) : value.toFixed(1)} ${units[unit]}`
}

export type BucketState = 'receiving' | 'full' | 'standby'

export function bucketState(row: StorageBucket): BucketState {
  return row.receiving ? 'receiving' : row.full ? 'full' : 'standby'
}

export const STATE_LABEL: Record<BucketState, string> = {
  receiving: 'New files go here',
  full: 'Full: keeps its files',
  standby: 'Ready when needed',
}

/** One line for the head of the panel: what needs doing, if anything. */
export function storageAdvice(status: StorageStatus): { tone: 'ok' | 'warn' | 'alert'; text: string } {
  const disk = status.disk?.percent ?? null
  const allFull = status.buckets.length > 0 && status.buckets.every(b => b.full)
  if (allFull) return { tone: 'alert', text: 'Every bucket is at its limit. Add another bucket to the server settings so new files have room.' }
  if (disk != null && disk >= status.diskFullPercent) {
    return { tone: status.buckets.some(b => !b.sharesServerDisk && !b.full) ? 'warn' : 'alert',
      text: status.buckets.some(b => !b.sharesServerDisk && !b.full)
        ? `The server disk is ${disk}% full, so new files go to the next bucket.`
        : `The server disk is ${disk}% full. Add a bucket on another provider so new files have room.` }
  }
  if (disk != null && disk >= status.diskFullPercent - 10) return { tone: 'warn', text: `The server disk is ${disk}% full. New files move to the next bucket at ${status.diskFullPercent}%.` }
  return { tone: 'ok', text: 'There is room for new files.' }
}
