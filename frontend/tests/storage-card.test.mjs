import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import ts from 'typescript'

async function load(relative) {
  const source = await readFile(new URL(relative, import.meta.url), 'utf8')
  const { outputText } = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } })
  return import(`data:text/javascript;base64,${Buffer.from(outputText).toString('base64')}`)
}
const read = (relative) => readFile(new URL(relative, import.meta.url), 'utf8')
const model = await load('../src/features/storage/storage-model.ts')

const bucket = (over) => ({ bucket: 'b', provider: 'p', main: false, sharesServerDisk: false, usedBytes: 0, limitBytes: null, percent: null, full: false, receiving: false, ...over })

test('sizes read in decimal units as providers bill them', () => {
  assert.equal(model.sizeLabel(null), '—')
  assert.equal(model.sizeLabel(512), '512 B')
  assert.equal(model.sizeLabel(6_813_000_000), '6.8 GB')
  assert.equal(model.sizeLabel(102_915_489_792), '103 GB')
})

test('each bucket says whether new files go to it', () => {
  assert.equal(model.bucketState(bucket({ receiving: true })), 'receiving')
  assert.equal(model.bucketState(bucket({ full: true })), 'full')
  assert.equal(model.bucketState(bucket({})), 'standby')
})

test('the advice line follows the disk and the buckets', () => {
  const disk = (percent) => ({ totalBytes: 100, usedBytes: percent, percent })
  assert.equal(model.storageAdvice({ backend: 's3', disk: disk(50), diskFullPercent: 90, buckets: [bucket({ receiving: true })] }).tone, 'ok')
  assert.equal(model.storageAdvice({ backend: 's3', disk: disk(82), diskFullPercent: 90, buckets: [bucket({ receiving: true })] }).tone, 'warn')
  const moved = model.storageAdvice({ backend: 's3', disk: disk(91), diskFullPercent: 90, buckets: [bucket({ main: true, sharesServerDisk: true, full: true }), bucket({ bucket: 'r2', receiving: true })] })
  assert.equal(moved.tone, 'warn'); assert.match(moved.text, /next bucket/)
  assert.equal(model.storageAdvice({ backend: 's3', disk: disk(91), diskFullPercent: 90, buckets: [bucket({ main: true, sharesServerDisk: true, full: true, receiving: true })] }).tone, 'alert')
  assert.equal(model.storageAdvice({ backend: 's3', disk: disk(10), diskFullPercent: 90, buckets: [bucket({ full: true }), bucket({ full: true, receiving: true })] }).tone, 'alert')
})

test('the Storage panel is shown to administrators on the settings page', async () => {
  const page = await read('../src/screens/users/agency-settings.tsx')
  assert.match(page, /isAdminLevel\(store\.me\.role\) && <StorageCard \/>/)
  const card = await read('../src/screens/users/storage-card.tsx')
  assert.match(card, /'\/settings\/storage'/)
})
