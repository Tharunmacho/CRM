import { useCallback, useEffect, useRef, useState } from 'react'
import { ApiError } from '@/shared/api/client'
import { sheetApi } from './sheet-api'
import {
  CELL_KEYS, buildRows, blankRow, changesOf, ensureRows, isBlank, needsSave, trailingBlank,
  type CellKey, type DraftRow, type SectionKey, type SheetStatus, type Values,
} from './sheet-model'

const POLL_MS = 45_000
const message = (failure: unknown) => failure instanceof ApiError || failure instanceof Error ? failure.message : 'Could not save. Try again.'

/**
 * One person's sheet for one day, kept as editable rows. Typing is local; a row is saved when the cell loses focus (Tab, Enter, a click
 * elsewhere), the status control saves at once, and one row never has two saves in flight (they queue), so a quick second edit cannot race the
 * first. A row that fails to save keeps what was typed, shows its error and is retried by `retry()`.
 */
export function useSheet(date: string, userId: string | undefined) {
  const [rows, setRows] = useState<DraftRow[]>([])
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState('')
  const [owner, setOwner] = useState<{ id: string; name: string } | null>(null)
  const [today, setToday] = useState('')
  const [busy, setBusy] = useState(0)
  const [errors, setErrors] = useState<Record<string, string>>({})
  const rowsRef = useRef<DraftRow[]>([])
  const context = useRef<{ date: string; userId: string | undefined }>({ date, userId })
  const counter = useRef(0)
  const queues = useRef(new Map<string, Promise<void>>())
  const generation = useRef(0)
  const busyRef = useRef(0)

  const newKey = useCallback(() => `draft-${(counter.current += 1)}`, [])
  const commit = useCallback((next: DraftRow[]) => { rowsRef.current = next; setRows(next) }, [])
  const patch = useCallback((key: string, change: (row: DraftRow) => DraftRow) => {
    commit(rowsRef.current.map(row => (row.key === key ? change(row) : row)))
  }, [commit])
  const setError = useCallback((key: string, text: string) => setErrors(previous => {
    if (!text) { if (!(key in previous)) return previous; const { [key]: _gone, ...rest } = previous; return rest }
    return { ...previous, [key]: text }
  }), [])
  const track = useCallback(async <T,>(work: Promise<T>) => {
    busyRef.current += 1; setBusy(busyRef.current)
    try { return await work } finally { busyRef.current -= 1; setBusy(busyRef.current) }
  }, [])

  /** Saves whatever differs for one row, one request at a time, until the server holds what is on screen. */
  const flushRow = useCallback((key: string) => {
    const run = async () => {
      for (let round = 0; round < 6; round += 1) {
        const row = rowsRef.current.find(entry => entry.key === key)
        if (!row || !needsSave(row)) { setError(key, ''); return }
        try {
          if (row.id === null) {
            const values = Object.fromEntries(CELL_KEYS.map(cell => [cell, row.values[cell].trim()])) as Values
            const line = await track(sheetApi.add({
              ...values, workDate: context.current.date, section: row.section, status: row.status, ...(row.activity ? { activity: row.activity } : {}),
              ...(context.current.userId ? { userId: context.current.userId } : {}),
            }))
            patch(key, entry => ({ ...entry, id: line.id, line }))
          } else if (isBlank(row.values)) {
            await track(sheetApi.remove(row.id))
            commit(ensureRows(rowsRef.current.filter(entry => entry.key !== key), newKey))
            setError(key, '')
            return
          } else {
            const changes = changesOf(row)
            const statusChanged = row.line !== null && row.status !== row.line.status
            const line = await track(sheetApi.change(row.id, { ...(changes ?? {}), ...(statusChanged ? { status: row.status } : {}) }))
            patch(key, entry => ({ ...entry, line }))
          }
          setError(key, '')
        } catch (failure) {
          setError(key, message(failure))
          return
        }
      }
    }
    const next = (queues.current.get(key) ?? Promise.resolve()).then(run, run)
    queues.current.set(key, next)
    return next
  }, [commit, newKey, patch, setError, track])

  const flushAll = useCallback(async () => {
    await Promise.all(rowsRef.current.filter(needsSave).map(row => flushRow(row.key)))
  }, [flushRow])

  const load = useCallback(async (quiet: boolean) => {
    const mine = (generation.current += 1)
    if (!quiet) { setLoading(true); setLoadError('') }
    try {
      await flushAll()
      const read = await sheetApi.read(date, userId)
      if (mine !== generation.current) return
      context.current = { date: read.date, userId: userId }
      queues.current.clear()
      commit(buildRows(read.rows, newKey))
      setErrors({})
      setOwner({ id: read.userId, name: read.userName })
      setToday(read.today)
      setLoadError('')
    } catch (failure) {
      if (mine === generation.current && !quiet) setLoadError(message(failure))
    } finally {
      if (mine === generation.current && !quiet) setLoading(false)
    }
  }, [commit, date, flushAll, newKey, userId])

  useEffect(() => { void load(false) }, [load])

  // A page left open keeps up with changes made elsewhere (a manager editing, a second window), but never while somebody is typing.
  useEffect(() => {
    const timer = window.setInterval(() => {
      const typing = document.activeElement instanceof HTMLElement && !!document.activeElement.closest('.td-sheet')
        && ['TEXTAREA', 'INPUT'].includes(document.activeElement.tagName)
      if (document.visibilityState === 'hidden' || typing || busyRef.current > 0 || rowsRef.current.some(needsSave)) return
      void load(true)
    }, POLL_MS)
    return () => window.clearInterval(timer)
  }, [load])

  useEffect(() => {
    const warn = (event: BeforeUnloadEvent) => {
      if (busyRef.current > 0 || rowsRef.current.some(needsSave)) { event.preventDefault(); event.returnValue = '' }
    }
    window.addEventListener('beforeunload', warn)
    return () => window.removeEventListener('beforeunload', warn)
  }, [])

  const setCell = useCallback((key: string, cell: CellKey, value: string) => {
    patch(key, row => ({ ...row, values: { ...row.values, [cell]: value } }))
  }, [patch])

  const setActivity = useCallback((key: string, activity: string) => {
    const row = rowsRef.current.find(entry => entry.key === key)
    if (!row || row.activity === activity) return
    patch(key, entry => ({ ...entry, activity }))
    if (row.id !== null && !isBlank(row.values)) void flushRow(key) // a saved line keeps its activity at once; an empty row keeps it until something is typed
  }, [flushRow, patch])

  const setStatus = useCallback((key: string, status: SheetStatus) => {
    const row = rowsRef.current.find(entry => entry.key === key)
    if (!row || row.status === status) return
    patch(key, entry => ({ ...entry, status }))
    if (!isBlank(row.values)) void flushRow(key) // an empty row keeps the choice until something is typed
  }, [flushRow, patch])

  /** One new empty row at the end of the section (or the empty one that is already there); returns the row to put the cursor in. */
  const addRow = useCallback((section: SectionKey) => {
    const existing = trailingBlank(rowsRef.current, section)
    if (existing) return existing.key
    const draft = blankRow(section, newKey())
    const at = rowsRef.current.reduce((last, row, index) => (row.section === section ? index : last), -1)
    const next = [...rowsRef.current]
    next.splice(at + 1, 0, draft)
    commit(next)
    return draft.key
  }, [commit, newKey])

  const removeRow = useCallback(async (key: string) => {
    const row = rowsRef.current.find(entry => entry.key === key)
    if (!row) return
    commit(ensureRows(rowsRef.current.filter(entry => entry.key !== key), newKey))
    if (row.id === null) return
    try { await track(sheetApi.remove(row.id)) } catch (failure) { setError(key, message(failure)); void load(true) }
  }, [commit, load, newKey, setError, track])

  const dirty = rows.some(needsSave)
  return {
    rows, loading, loadError, owner, today, errors, saving: busy > 0, dirty,
    setCell, setActivity, setStatus, addRow, removeRow, save: flushRow, saveAll: flushAll, reload: () => load(false),
  }
}
