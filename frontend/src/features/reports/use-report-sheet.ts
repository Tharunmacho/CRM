import { useCallback, useEffect, useRef, useState } from 'react'
import { ApiError } from '@/shared/api/client'
import { blankRow, changesOf, isEmptyRow, needsSave, trailingBlank, type DraftRow, type SheetColumn, type SheetStatus } from '@/screens/todos/sheet-model'
import { entryLine, entryRow, lastPageOf, swapRows, type MoveDirection } from './custom-report-model'
import type { EntryFilters, EntryStore } from './custom-reports-api'

const message = (failure: unknown) => failure instanceof ApiError || failure instanceof Error ? failure.message : 'Could not save. Try again.'
const filteredBy = (filters: EntryFilters) => Object.values(filters).some(Boolean)

/**
 * One person's rows of the custom report (or an earlier page) as an editable sheet, the To Do sheet's way (screens/todos/use-sheet.ts): typing is local, a row is saved when its
 * cell loses focus or the typing pauses, one row never has two saves in flight (they queue), a row that fails keeps what was typed and shows
 * its error, and a saved row emptied of every value is deleted. On top of To Do: the rows come a page at a time with the page's filters, and
 * a saved row moves up or down in the person's manual order. `editable` is false for a read-only view (Everyone, an earlier page): nothing is
 * saved. `store` must keep its identity while the same rows are shown (the sheet is remounted when the person changes).
 */
export function useReportSheet(store: EntryStore, columns: SheetColumn[], filters: EntryFilters, index: number, pageSize: number, editable: boolean, onSaved: () => void) {
  const [rows, setRows] = useState<DraftRow[]>([])
  const [total, setTotal] = useState(0)
  const [page, setPage] = useState(index)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState('')
  const [busy, setBusy] = useState(0)
  const [errors, setErrors] = useState<Record<string, string>>({})
  const [moving, setMoving] = useState(false)
  const movingRef = useRef(false)
  const rowsRef = useRef<DraftRow[]>([])
  const columnsRef = useRef(columns)
  columnsRef.current = columns
  const counter = useRef(0)
  const queues = useRef(new Map<string, Promise<void>>())
  const generation = useRef(0)
  const busyRef = useRef(0)
  const savedRef = useRef(onSaved)
  savedRef.current = onSaved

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
  const dirtyRow = useCallback((row: DraftRow) => editable && needsSave(row, columnsRef.current), [editable])

  /** Saves whatever differs for one row, one request at a time, until the server holds what is on screen. */
  const flushRow = useCallback((key: string) => {
    const run = async () => {
      for (let round = 0; round < 6; round += 1) {
        const row = rowsRef.current.find(entry => entry.key === key)
        if (!row || !dirtyRow(row)) { setError(key, ''); return }
        const live = columnsRef.current
        try {
          if (row.id === null) {
            const cells = Object.fromEntries(live.map(column => [column.id, (row.cells[column.id] ?? '').trim()]).filter(([, value]) => value))
            const entry = await track(store.add({ cells, status: row.status }))
            patch(key, current => ({ ...current, id: entry.id, line: entryLine(entry) }))
            setTotal(count => count + 1)
          } else if (isEmptyRow(row, live)) {
            await track(store.remove(row.id))
            commit(rowsRef.current.filter(entry => entry.key !== key))
            setTotal(count => Math.max(0, count - 1))
            setError(key, '')
            savedRef.current()
            return
          } else {
            const changes = changesOf(row, live)
            const statusChanged = row.line !== null && row.status !== row.line.status
            const entry = await track(store.edit(row.id, { ...(changes ? { cells: changes } : {}), ...(statusChanged ? { status: row.status } : {}) }))
            patch(key, current => ({ ...current, line: entryLine(entry) }))
          }
          setError(key, '')
          savedRef.current()
        } catch (failure) {
          setError(key, message(failure))
          return
        }
      }
    }
    const next = (queues.current.get(key) ?? Promise.resolve()).then(run, run)
    queues.current.set(key, next)
    return next
  }, [commit, dirtyRow, patch, store, setError, track])

  const flushAll = useCallback(async () => {
    await Promise.all(rowsRef.current.filter(dirtyRow).map(row => flushRow(row.key)))
  }, [dirtyRow, flushRow])

  /** Reads the page (after saving what is typed). A page with columns and no entries at all starts with one empty row, as in To Do. */
  const load = useCallback(async (quiet: boolean) => {
    const mine = (generation.current += 1)
    if (!quiet) { setLoading(true); setLoadError('') }
    try {
      await flushAll()
      const read = await store.rows(filters, index, pageSize)
      if (mine !== generation.current) return
      queues.current.clear()
      const next = read.items.map(entryRow)
      if (editable && !next.length && !read.total && !filteredBy(filters) && columnsRef.current.length) next.push(blankRow('recruitment', newKey()))
      commit(next)
      setTotal(read.total)
      setPage(read.page)
      setErrors({})
      setLoadError('')
    } catch (failure) {
      if (mine === generation.current) setLoadError(message(failure))
    } finally {
      if (mine === generation.current && !quiet) setLoading(false)
    }
  }, [commit, editable, filters, flushAll, index, newKey, pageSize, store])

  useEffect(() => {
    const timer = window.setTimeout(() => void load(false), 180)
    return () => window.clearTimeout(timer)
  }, [load])

  useEffect(() => {
    const warn = (event: BeforeUnloadEvent) => {
      if (busyRef.current > 0 || rowsRef.current.some(dirtyRow)) { event.preventDefault(); event.returnValue = '' }
    }
    window.addEventListener('beforeunload', warn)
    return () => window.removeEventListener('beforeunload', warn)
  }, [dirtyRow])

  const setCell = useCallback((key: string, columnId: string, value: string) => {
    patch(key, row => ({ ...row, cells: { ...row.cells, [columnId]: value } }))
  }, [patch])

  const setStatus = useCallback((key: string, status: SheetStatus) => {
    const row = rowsRef.current.find(entry => entry.key === key)
    if (!editable || !row || row.status === status) return
    patch(key, entry => ({ ...entry, status }))
    if (!isEmptyRow(row, columnsRef.current)) void flushRow(key) // an empty row keeps the choice until something is typed
  }, [editable, flushRow, patch])

  /** Sets a saved row's "Date & time" (ISO with offset), in the row's save queue so it never races a cell or status save. */
  const setEntryAt = useCallback((key: string, iso: string) => {
    const row = rowsRef.current.find(entry => entry.key === key)
    if (!editable || !row?.id) return Promise.resolve()
    const id = row.id
    const run = async () => {
      try {
        const entry = await track(store.edit(id, { entryAt: iso }))
        patch(key, current => ({ ...current, line: entryLine(entry) }))
        setError(key, '')
        savedRef.current()
      } catch (failure) { setError(key, message(failure)) }
    }
    const next = (queues.current.get(key) ?? Promise.resolve()).then(run, run)
    queues.current.set(key, next)
    return next
  }, [editable, patch, store, setError, track])

  /** One new empty row at the end (or the empty one already there); returns the row to put the cursor in. */
  const addRow = useCallback(() => {
    const existing = trailingBlank(rowsRef.current, 'recruitment')
    if (existing) return existing.key
    const draft = blankRow('recruitment', newKey())
    commit([...rowsRef.current, draft])
    return draft.key
  }, [commit, newKey])

  const removeRow = useCallback(async (key: string) => {
    const row = rowsRef.current.find(entry => entry.key === key)
    if (!row) return
    commit(rowsRef.current.filter(entry => entry.key !== key))
    if (row.id === null) return
    try {
      await track(store.remove(row.id))
      setTotal(count => Math.max(0, count - 1))
      savedRef.current()
    } catch (failure) { setError(key, message(failure)); void load(true) }
  }, [commit, load, store, setError, track])

  /** Swaps a saved row with its neighbour in the page's full order; when the neighbour is not on screen the page is read again. */
  const move = useCallback(async (key: string, direction: MoveDirection) => {
    const row = rowsRef.current.find(entry => entry.key === key)
    if (!editable || !row?.id || movingRef.current) return
    // One move at a time: each answer is applied to the order on screen, so a second click must wait for the first.
    movingRef.current = true; setMoving(true)
    try {
      await flushRow(key)
      const { items } = await track(store.move(row.id, direction))
      if (items.length < 2) return
      const swapped = swapRows(rowsRef.current, items[0].id, items[1].id)
      if (swapped) commit(swapped)
      else await load(true)
      savedRef.current()
    } catch (failure) { setError(key, message(failure)) } finally { movingRef.current = false; setMoving(false) }
  }, [commit, editable, flushRow, load, store, setError, track])

  return {
    rows, total, page, lastPage: lastPageOf(total, pageSize), loading, moving, loadError, errors, saving: busy > 0, dirty: rows.some(dirtyRow),
    setCell, setStatus, setEntryAt, addRow, removeRow, move, save: flushRow, saveAll: flushAll, reload: () => load(false), refresh: () => load(true),
  }
}
