import assert from 'node:assert/strict'
import { readFile, readdir } from 'node:fs/promises'
import { test } from 'node:test'

/** Orders carry no generated id any more: they are named by their job and company. */

async function sources(dir) {
  const out = []
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = `${dir}/${entry.name}`
    if (entry.isDirectory()) out.push(...await sources(path))
    else if (/\.(ts|tsx)$/.test(entry.name)) out.push([path, await readFile(path, 'utf8')])
  }
  return out
}

test('no screen reads or shows an order reference', async () => {
  const offenders = []
  for (const [path, text] of await sources(new URL('../src', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'))) {
    if (/orderRef|ORD-\d|\border\??\.ref\b|\bo\.ref\b|\bgroup\.ref\b|\bjob\??\.ref\b/.test(text)) offenders.push(path)
  }
  assert.deepEqual(offenders, [])
})

test('the Order type has no reference field', async () => {
  const types = await readFile(new URL('../src/shared/model/types.ts', import.meta.url), 'utf8')
  const order = types.slice(types.indexOf('export interface Order {'), types.indexOf('}', types.indexOf('export interface Order {')))
  assert.doesNotMatch(order, /\bref\b/)
})
