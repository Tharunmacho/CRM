import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { afterEach, test } from 'node:test'
import ts from 'typescript'

async function loadSource(path) {
  const source = await readFile(new URL(path, import.meta.url), 'utf8')
  const { outputText } = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } })
  return import(`data:text/javascript;base64,${Buffer.from(outputText).toString('base64')}`)
}

const { api, ApiError, postFormResilient, snapshotForm, UploadFailure, statusMessage } = await loadSource('../src/shared/api/client.ts')
const { saveFailureMessage } = await loadSource('../src/features/candidates/save-flow.ts')

const realFetch = globalThis.fetch
afterEach(() => { globalThis.fetch = realFetch })
const noWait = async () => {}
const formWith = (name = 'resume.pdf') => {
  const form = new FormData()
  form.append('kind', 'resume')
  form.append('file', new File(['%PDF-1.4 body'], name, { type: 'application/pdf' }))
  return form
}
const lost = () => { throw new TypeError('Failed to fetch') }
const json = (body, status = 200) => new Response(JSON.stringify(body), { status })

test('a lost connection is retried and the upload then succeeds without the person seeing anything', async () => {
  let calls = 0
  const response = await postFormResilient('/api/ocr/jobs', formWith(), {
    sleep: noWait, retryDelaysMs: [1, 1],
    fetchImpl: async () => { calls += 1; if (calls < 3) lost(); return json({ id: 'job-1' }, 202) },
  })
  assert.equal(calls, 3)
  assert.equal(response.status, 202)
})

test('when every attempt fails the message says what happened and what to do, never "Failed to fetch"', async () => {
  let calls = 0
  await assert.rejects(
    postFormResilient('/api/ocr/jobs', formWith(), { sleep: noWait, retryDelaysMs: [1, 1], failure: 'The file was not saved.', fetchImpl: async () => { calls += 1; lost() } }),
    (error) => {
      assert.ok(error instanceof UploadFailure)
      assert.equal(error.kind, 'network')
      assert.doesNotMatch(error.message, /Failed to fetch/i)
      assert.match(error.message, /Cannot reach the server\. The file was not saved\. Check your internet connection and try again/)
      return true
    },
  )
  assert.equal(calls, 3)
})

test('a file that cannot be read from the computer is named before anything is sent', async () => {
  const broken = { name: 'scan.pdf', type: 'application/pdf', lastModified: 0, arrayBuffer: async () => { throw new DOMException('The requested file could not be read', 'NotReadableError') } }
  const entries = new FormData()
  entries.entries = function* () { yield ['kind', 'resume']; yield ['file', broken] } // a FormData whose file has moved on disk
  let sent = 0
  await assert.rejects(
    postFormResilient('/api/ocr/jobs', entries, { fetchImpl: async () => { sent += 1; return json({}) } }),
    (error) => error.kind === 'unreadable' && /"scan\.pdf" could not be read from your computer/.test(error.message) && /Choose the file again/.test(error.message),
  )
  assert.equal(sent, 0)
  const copy = await snapshotForm(formWith('scan.pdf'))
  assert.equal(copy.get('file').name, 'scan.pdf')
  assert.equal(await copy.get('file').text(), '%PDF-1.4 body')
})

test('a 502/503/504 from the proxy (a deployment restarting) is retried; a 4xx answer is handed back as it is', async () => {
  const statuses = [504, 502, 202]
  const ok = await postFormResilient('/x', formWith(), { sleep: noWait, retryDelaysMs: [1, 1], fetchImpl: async () => json({ id: 'a' }, statuses.shift()) })
  assert.equal(ok.status, 202)
  const refused = await postFormResilient('/x', formWith(), { sleep: noWait, retryDelaysMs: [1, 1], fetchImpl: async () => json({ detail: 'Upload a PDF, Word document or image' }, 415) })
  assert.equal(refused.status, 415)
  assert.match(statusMessage(413), /larger than the server accepts \(25 MB\)/)
  assert.match(statusMessage(504), /busy or restarting \(error 504\)/)
  assert.equal(statusMessage(404), null)
})

test('a request that runs out of time is stopped and is not repeated', async () => {
  let calls = 0
  await assert.rejects(
    postFormResilient('/x', formWith(), {
      timeoutMs: 15, sleep: noWait, retryDelaysMs: [1, 1],
      fetchImpl: (url, init) => { calls += 1; return new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')))) },
    }),
    (error) => error.kind === 'timeout' && /took too long/.test(error.message),
  )
  assert.equal(calls, 1)
})

test('api.form (uploads that create or send something) is sent once and reports a lost connection as an ApiError with a sentence', async () => {
  let calls = 0
  globalThis.fetch = async () => { calls += 1; lost() }
  await assert.rejects(api.form('/leads/import', formWith('leads.xlsx')), (error) => {
    assert.ok(error instanceof ApiError)
    assert.equal(error.status, 0)
    assert.match(error.message, /^Cannot reach the server\./)
    assert.doesNotMatch(error.message, /Failed to fetch/i)
    return true
  })
  assert.equal(calls, 1)
})

test('a proxy page instead of JSON (413) becomes a sentence, not "Request Entity Too Large"', async () => {
  globalThis.fetch = async () => new Response('<html>413 Request Entity Too Large</html>', { status: 413, statusText: 'Request Entity Too Large' })
  await assert.rejects(api.form('/leads/import', formWith()), (error) => error.status === 413 && /larger than the server accepts/.test(error.message))
})

test('saving a candidate: a lost connection is an ApiError sentence, and a write may be given more time than 30 seconds', async () => {
  globalThis.fetch = async () => lost()
  await assert.rejects(api.post('/candidates', { name: 'A' }, { timeoutMs: 90_000 }), (error) => error.status === 0 && /^Cannot reach the server\./.test(error.message))
  globalThis.fetch = (url, init) => new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError'))))
  await assert.rejects(api.post('/candidates', { name: 'A' }, { timeoutMs: 20 }), (error) => error.status === 0 && /took too long/.test(error.message))
})

test('the Add candidate save error keeps what was typed and warns that a slow save may have gone through', () => {
  const lostAnswer = new ApiError(0, 'Cannot reach the server. Check your connection and try again.')
  const text = saveFailureMessage(lostAnswer)
  assert.match(text, /^Cannot reach the server\./)
  assert.match(text, /Nothing you typed was lost/)
  assert.match(text, /may already be saved/)
  assert.equal(saveFailureMessage(new ApiError(422, 'phone: required')), 'phone: required')
  assert.equal(saveFailureMessage(null), 'We could not save this candidate. Please try again.')
})

test('no Add candidate upload path calls fetch directly any more (the raw "Failed to fetch" source)', async () => {
  const hook = await readFile(new URL('../src/features/candidates/use-document-intake.ts', import.meta.url), 'utf8')
  assert.doesNotMatch(hook, /\bawait fetch\(/)
  assert.match(hook, /postFormResilient\(fileHref\('\/api\/ocr\/jobs'\)/)
})
