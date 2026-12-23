import { useCallback, useEffect, useRef, useState } from 'react'
import { ApiError } from '@/shared/api/client'
import { swapRows } from '@/features/reports/custom-report-model'
import { sheetApi, type SheetRead } from './sheet-api'
import type { ColumnItem } from './todo-columns'
import {
  buildRows, blankRow, changesOf, emptyColumns, ensureRows, isEarlier, isEmptyRow, needsSave, trailingBlank,
  type ColumnsBySection, type SectionKey, type SheetColumn, type SheetLine, type SheetStatus,
  type DraftRow,
} from './sheet-model'

const message = (failure: unknown) => failure instanceof ApiError || failure instanceof Error ? failure.message : 'Could not save. Try again.'

/**
 * One person's sheet for one day, kept as editable rows, plus the columns of every box. Typing is local; a row is saved when the cell loses focus
 * (Tab, Enter, a click elsewhere), the status control saves at once, and one row never has two saves in flight (they queue), so a quick second edit
 * cannot race the first. A row that fails to save keeps what was typed, shows its error and is retried by `saveAll()`. Columns are changed on the
 * server first (Admin/MD only) and then in the page. The sheet is read when it opens and when asked; it does not poll.
 */
export function useSheet(date: string, userId: string | undefined) {
  const [rows, setRows] = useState<DraftRow[]>([])
  const [columns, setColumns] = useState<ColumnsBySection>(emptyColumns)
  const [catalog, setCatalog] = useState<string[]>([])
  const [deleted, setDeleted] = useState<SheetRead['deletedColumns']>([])
  const [earlier, setEarlier] = useState<SheetLine[]>([])
  const [nextPassportSerial, setNextPassportSerial] = useState<number>()
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState('')
  const [owner, setOwner] = useState<{ id: string; name: string } | null>(null)
  const [busy, setBusy] = useState(0)
  const [errors, setErrors] = useState<Record<string, string>>({})
  const rowsRef = useRef<DraftRow[]>([])
  const columnsRef = useRef<ColumnsBySection>(emptyColumns())
  const context = useRef<{ date: string; userId: string | undefined }>({ date, userId })
  const counter = useRef(0)
  const queues = useRef(new Map<string, Promise<void>>())
  const generation = useRef(0)
  const busyRef = useRef(0)
  const movingRef = useRef(false)
  const [moving, setMoving] = useState(false)

  const newKey = useCallback(() => `draft-${(counter.current += 1)}`, [])
  const commit = useCallback((next: DraftRow[]) => { rowsRef.current = next; setRows(next) }, [])
  const commitColumns = useCallback((next: ColumnsBySection) => {
    columnsRef.current = next
    setColumns(next)
    commit(ensureRows(rowsRef.current, newKey, next))
  }, [commit, newKey])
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
  const dirtyRow = useCallback((row: DraftRow) => needsSave(row, columnsRef.current[row.section]), [])

  /** Saves whatever differs for one row, one request at a time, until the server holds what is on screen. */
  const flushRow = useCallback((key: string) => {
    const run = async () => {
      for (let round = 0; round < 6; round += 1) {
        const row = rowsRef.current.find(entry => entry.key === key)
        if (!row || !dirtyRow(row)) { setError(key, ''); return }
        const live = columnsRef.current[row.section]
        try {
          if (row.id === null) {
            const cells = Object.fromEntries(live.map(column => [column.id, (row.cells[column.id] ?? '').trim()]).filter(([, value]) => value))
            const line = await track(sheetApi.add({
              cells, workDate: context.current.date, section: row.section, status: row.status,
              ...(context.current.userId ? { userId: context.current.userId } : {}),
            }))
            const serial = row.section === 'passport' ? live.find(column => column.name.toLowerCase().replace(/[^a-z0-9]/g, '') === 'sno') : undefined
            if (serial && line.cells[serial.id]) {
              const assigned = line.cells[serial.id]
              patch(key, entry => ({ ...entry, id: line.id, line, cells: { ...entry.cells, [serial.id]: assigned } }))
              setNextPassportSerial(next => Math.max(next ?? 0, Number(assigned) + 1))
            } else {
              patch(key, entry => ({ ...entry, id: line.id, line }))
            }
          } else if (isEmptyRow(row, live)) {
            await track(sheetApi.remove(row.id))
            commit(ensureRows(rowsRef.current.filter(entry => entry.key !== key), newKey, columnsRef.current))
            setError(key, '')
            return
          } else {
            const changes = changesOf(row, live)
            const statusChanged = row.line !== null && row.status !== row.line.status
            const line = await track(sheetApi.change(row.id, { ...(changes ? { cells: changes } : {}), ...(statusChanged ? { status: row.status } : {}) }))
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
  }, [commit, dirtyRow, newKey, patch, setError, track])

  const flushAll = useCallback(async () => {
    await Promise.all(rowsRef.current.filter(dirtyRow).map(row => flushRow(row.key)))
    return !rowsRef.current.some(dirtyRow)
  }, [dirtyRow, flushRow])

  const load = useCallback(async (quiet: boolean) => {
    const mine = (generation.current += 1)
    if (!quiet) { setLoading(true); setLoadError('') }
    try {
      await flushAll()
      const read = await sheetApi.read(date, userId)
      if (mine !== generation.current) return
      context.current = { date: read.date, userId: userId }
      queues.current.clear()
      const nextColumns = { ...emptyColumns(), ...read.columns }
      columnsRef.current = nextColumns
      setColumns(nextColumns)
      setNextPassportSerial(read.nextPassportSerial)
      setCatalog(read.catalog)
      setDeleted(read.deletedColumns)
      setEarlier(read.rows.filter(isEarlier))
      commit(buildRows(read.rows, newKey, nextColumns))
      setErrors({})
      setOwner({ id: read.userId, name: read.userName })
      setLoadError('')
    } catch (failure) {
      if (mine === generation.current && !quiet) setLoadError(message(failure))
    } finally {
      if (mine === generation.current && !quiet) setLoading(false)
    }
  }, [commit, date, flushAll, newKey, userId])

  useEffect(() => { void load(false) }, [load])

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
    if (!row || row.status === status) return
    patch(key, entry => ({ ...entry, status }))
    if (!isEmptyRow(row, columnsRef.current[row.section])) void flushRow(key) // an empty row keeps the choice until something is typed
  }, [flushRow, patch])

  /** One new empty row at the end of the section (or the empty one that is already there); returns the row to put the cursor in. */
  const addRow = useCallback((section: SectionKey) => {
    const existing = section === 'passport'
      ? rowsRef.current.find(row => row.section === section && row.id === null && !Object.values(row.cells).some(value => value.trim()))
      : trailingBlank(rowsRef.current, section)
    if (existing) return existing.key
    const draft = blankRow(section, newKey())
    const at = rowsRef.current.reduce((last, row, index) => (row.section === section ? index : last), -1)
    const next = [...rowsRef.current]
    next.splice(section === 'passport' ? 0 : at + 1, 0, draft)
    commit(next)
    return draft.key
  }, [commit, newKey])

  const removeRow = useCallback(async (key: string) => {
    const row = rowsRef.current.find(entry => entry.key === key)
    if (!row) return
    commit(ensureRows(rowsRef.current.filter(entry => entry.key !== key), newKey, columnsRef.current))
    if (row.id === null) return
    try { await track(sheetApi.remove(row.id)) } catch (failure) { setError(key, message(failure)); void load(true) }
  }, [commit, load, newKey, setError, track])

  /** Swaps a saved row with its neighbour in the box's order (the same as the custom report); when the neighbour is hidden by a filter the sheet is read again. */
  const move = useCallback(async (key: string, direction: 'up' | 'down') => {
    const row = rowsRef.current.find(entry => entry.key === key)
    if (!row?.id || movingRef.current) return
    // One move at a time: each answer is applied to the order on screen, so a second click must wait for the first.
    movingRef.current = true; setMoving(true)
    try {
      await flushRow(key)
      const { items } = await track(sheetApi.move(row.id, direction, row.section === 'passport' ? date : undefined))
      if (items.length < 2) return
      const swapped = swapRows(rowsRef.current, items[0].id, items[1].id)
      if (swapped) commit(swapped)
      else await load(true)
    } catch (failure) { setError(key, message(failure)) } finally { movingRef.current = false; setMoving(false) }
  }, [commit, date, flushRow, load, setError, track])

  /* ---- columns (Admin/MD): the server first, then the page */
  /**
   * Applies what the "Customise columns" card holds, in one go: the deleted columns are hidden, the new and renamed ones are saved, then the
   * order is set. A failure re-reads the box so the page shows what the server really has.
   */
  const applyColumns = useCallback(async (section: SectionKey, items: ColumnItem[], removed: SheetColumn[]) => {
    try {
      for (const column of removed) await track(sheetApi.removeColumn(column.id))
      if (removed.length) setDeleted(list => [...removed.map(column => ({ id: column.id, section: column.section, name: column.name, kind: column.kind })), ...list])
      const saved: SheetColumn[] = []
      for (const item of items) {
        if (!item.column && item.restoreId) { saved.push(await track(sheetApi.restoreColumn(item.restoreId))); setDeleted(list => list.filter(entry => entry.id !== item.restoreId)); continue }
        if (!item.column) { saved.push(await track(sheetApi.addColumn(section, { name: item.name, kind: item.kind, options: item.options }))); continue }
        const options = item.kind === 'dropdown' ? item.options : undefined
        const renamed = item.name !== item.column.name
        const reworded = options !== undefined && options.join('\n') !== item.column.options.join('\n')
        saved.push(renamed || reworded ? await track(sheetApi.changeColumn(item.column.id, { ...(renamed ? { name: item.name } : {}), ...(reworded ? { options } : {}) })) : item.column)
      }
      const kept = columnsRef.current[section].filter(column => !removed.some(gone => gone.id === column.id)).map(column => column.id)
      if (saved.length > 1 && saved.map(column => column.id).join() !== kept.join()) await track(sheetApi.orderColumns(section, saved.map(column => column.id)))
      commitColumns({ ...columnsRef.current, [section]: saved.map((column, position) => ({ ...column, position })) })
      setCatalog(names => [...new Map([...names, ...saved.map(column => column.name)].map(name => [name.toLowerCase(), name])).values()].sort((x, y) => x.localeCompare(y)))
    } catch (failure) {
      void load(true)
      throw failure
    }
  }, [commitColumns, load, track])

  /* ---- lines written before columns existed: read-only, but they can be completed and deleted */
  const setEarlierStatus = useCallback(async (id: string, status: SheetStatus) => {
    const line = await track(sheetApi.change(id, { status }))
    setEarlier(list => list.map(item => (item.id === id ? line : item)))
  }, [track])
  const removeEarlier = useCallback(async (id: string) => {
    await track(sheetApi.remove(id))
    setEarlier(list => list.filter(item => item.id !== id))
  }, [track])

  const dirty = rows.some(dirtyRow)
  return {
    rows, columns, catalog, deleted, earlier, loading, nextPassportSerial, loadError, owner, errors, saving: busy > 0, dirty, moving,
    setCell, setStatus, addRow, removeRow, move, save: flushRow, saveAll: flushAll, reload: () => load(false),
    applyColumns, setEarlierStatus, removeEarlier,
  }
}
