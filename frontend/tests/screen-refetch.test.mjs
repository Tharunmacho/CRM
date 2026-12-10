import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'

/*
 * Screens read only what they show, once: presence heartbeats (announced as `attendance` all day) do not re-read the
 * attendance month or the staff directory on every beat, a linked attendance month is read once, and the inbox does
 * not read saved drafts until the drafts view is open.
 */

const root = fileURLToPath(new URL('../', import.meta.url))
const read = (file) => readFile(path.join(root, file), 'utf8')

test('attendance month and staff directory coalesce heartbeat-only changes like the reports do', async () => {
  for (const file of ['src/features/attendance/components/attendance-workspace.tsx', 'src/features/staff-directory/use-staff-directory.ts', 'src/features/reports/report-api.ts']) {
    const source = await read(file)
    assert.match(source, /PRESENCE_NOISE_GAP_MS/, file)
    assert.match(source, /if \(isPresenceNoise\(change\)\) \{ afterNoise\(\); return \}/, file)
  }
  const events = await read('src/shared/state/live-events.ts')
  assert.match(events, /export const PRESENCE_NOISE_GAP_MS = 20_000/)
})

test('a linked attendance month and person are the first state, so the month is read once', async () => {
  const source = await read('src/features/attendance/components/attendance-workspace.tsx')
  assert.match(source, /useState\(\(\) => linkedMonthOf\(searchParams\) \?\? today\.slice\(0, 7\)\)/)
  assert.match(source, /const \[staffId, setStaffId\] = useState\(\(\) => canManage \? searchParams\.get\('staff'\) \|\| '' : ''\)/)
})

test('the inbox reads saved drafts only in the drafts view', async () => {
  const source = await read('src/screens/inbox/inbox.tsx')
  const effect = source.slice(source.indexOf("if (view !== 'drafts') return undefined"), source.indexOf('/inbox/drafts?'))
  assert.ok(effect.length > 0 && effect.length < 400, 'the drafts read is gated on the drafts view')
  assert.match(source, /\}, \[view, accountId, draftOffset, search, revision, store\.me\.id\]\)/)
})
