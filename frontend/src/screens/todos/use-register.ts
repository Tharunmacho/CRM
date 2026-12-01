import { useCallback, useEffect, useRef, useState } from 'react'
import { ApiError } from '@/shared/api/client'
import { sheetApi } from './sheet-api'
import { CELL_KEYS, SECTIONS, blankRow, changesOf, draftOf, isBlank, needsSave, sortBySection, type CellKey, type DraftRow, type SectionKey, type SheetStatus, type Values } from './sheet-model'

const message = (failure: unknown) => failure instanceof ApiError || failure instanceof Error ? failure.message : 'Could not save. Try again.'

export interface RegisterScope { from: string; to: string; person: string }

/**
 * The Register: every line of the chosen days and person (or the whole team) as ONE flat table, like the client's Daily Task Register sheet.
 * Lines are edited in place and saved like the daily sheet's (on leaving the row, status and the two dropdowns at once). One empty row at the
 * end is where a new line is typed; its module is chosen in the row. New lines are filed under the last day of the period, on `person`'s sheet.
 */
export function useRegister({ from, to, person }: RegisterScope) {
  const [rows, setRows] = useState<DraftRow[]>([])
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState('')
  const [errors, setErrors] = useState<Record<string, string>>({})
  const [busy, setBusy] = useState(0)
  const rowsRef = useRef<DraftRow[]>([])
  const scope = useRef({ to, person })
  const counter = useRef(0)
  const queues = useRef(new Map<string, Promise<void>>())
  const generation = useRef(0)
  const busyRef = useRef(0)
  const canAdd = person !== 'all'

  const newKey = useCallback(() => `reg-${(counter.current += 1)}`, [])
  const commit = useCallback((next: DraftRow[]) => { rowsRef.current = next; setRows(next) }, [])
  const patch = useCallback((key: string, change: (row: DraftRow) => DraftRow) => commit(rowsRef.current.map(row => (row.key === key ? change(row) : row))), [commit])
  const setError = useCallback((key: string, text: string) => setErrors(previous => {
    if (!text) { if (!(key in previous)) return previous; const { [key]: _gone, ...rest } = previous; return rest }
    return { ...previous, [key]: text }
  }), [])
  const track = useCallback(async <T,>(work: Promise<T>) => {
    busyRef.current += 1; setBusy(busyRef.current)
    try { return await work } finally { busyRef.current -= 1; setBusy(busyRef.current) }
  }, [])

  /** Saved lines in reading order (module, then day, then the order typed), then the one empty row to type a new line in. */
  const arrange = useCallback((saved: DraftRow[], drafts: DraftRow[]) => {
    const unsaved = drafts.filter(row => row.id === null)
    const tail = canAdd && !unsaved.some(row => isBlank(row.values)) ? [...unsaved, blankRow('recruitment', newKey())] : unsaved
    return [...sortBySection(saved), ...(canAdd ? tail : [])]
  }, [canAdd, newKey])

  const flushRow = useCallback((key: string) => {
    const run = async () => {
      for (let round = 0; round < 6; round += 1) {
        const row = rowsRef.current.find(entry => entry.key === key)
        if (!row || !needsSave(row)) { setError(key, ''); return }
        try {
          if (row.id === null) {
            const values = Object.fromEntries(CELL_KEYS.map(cell => [cell, row.values[cell].trim()])) as Values
            const line = await track(sheetApi.add({
              ...values, workDate: scope.current.to, section: row.section, status: row.status, ...(row.activity ? { activity: row.activity } : {}),
              ...(scope.current.person && scope.current.person !== 'all' ? { userId: scope.current.person } : {}),
            }))
            patch(key, entry => ({ ...entry, id: line.id, line })) // stays where it was typed until the next reload
            setError(key, '')
            return
          }
          if (isBlank(row.values)) {
            await track(sheetApi.remove(row.id))
            commit(rowsRef.current.filter(entry => entry.key !== key))
            setError(key, '')
            return
          }
          const changes = changesOf(row)
          const statusChanged = row.line !== null && row.status !== row.line.status
          const line = await track(sheetApi.change(row.id, { ...(changes ?? {}), ...(statusChanged ? { status: row.status } : {}) }))
          patch(key, entry => ({ ...entry, line }))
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
  }, [arrange, commit, patch, setError, track])

  const flushAll = useCallback(async () => { await Promise.all(rowsRef.current.filter(needsSave).map(row => flushRow(row.key))) }, [flushRow])

  const load = useCallback(async (quiet: boolean) => {
    const mine = (generation.current += 1)
    if (!quiet) { setLoading(true); setLoadError('') }
    try {
      await flushAll()
      const report = await sheetApi.report(from, to, person)
      if (mine !== generation.current) return
      scope.current = { to, person }
      queues.current.clear()
      commit(arrange(report.rows.map(draftOf), []))
      setErrors({})
    } catch (failure) {
      if (mine === generation.current && !quiet) setLoadError(message(failure))
    } finally {
      if (mine === generation.current && !quiet) setLoading(false)
    }
  }, [arrange, commit, flushAll, from, person, to])

  useEffect(() => { void load(false) }, [load])
  useEffect(() => {
    const warn = (event: BeforeUnloadEvent) => { if (busyRef.current > 0 || rowsRef.current.some(needsSave)) { event.preventDefault(); event.returnValue = '' } }
    window.addEventListener('beforeunload', warn)
    return () => window.removeEventListener('beforeunload', warn)
  }, [])

  const setCell = useCallback((key: string, cell: CellKey, value: string) => {
    patch(key, row => ({ ...row, values: { ...row.values, [cell]: value } }))
    const row = rowsRef.current.find(entry => entry.key === key)
    // typing into the empty end row opens the next one
    if (row && row.id === null && canAdd && !rowsRef.current.some(entry => entry.id === null && isBlank(entry.values))) {
      commit([...rowsRef.current, blankRow('recruitment', newKey())])
    }
  }, [canAdd, commit, newKey, patch])
  const setModule = useCallback((key: string, section: SectionKey) => {
    const row = rowsRef.current.find(entry => entry.key === key)
    if (!row || row.section === section) return
    const keep = SECTIONS.find(item => item.key === section)?.activities.includes(row.activity) ? row.activity : ''
    patch(key, entry => ({ ...entry, section, activity: keep }))
    if (row.id !== null) void flushRow(key)
  }, [flushRow, patch])
  const setActivity = useCallback((key: string, activity: string) => {
    patch(key, entry => ({ ...entry, activity }))
    const row = rowsRef.current.find(entry => entry.key === key)
    if (row?.id !== null && row) void flushRow(key)
  }, [flushRow, patch])
  const setStatus = useCallback((key: string, status: SheetStatus) => {
    const row = rowsRef.current.find(entry => entry.key === key)
    if (!row || row.status === status) return
    patch(key, entry => ({ ...entry, status }))
    if (!isBlank(row.values)) void flushRow(key)
  }, [flushRow, patch])
  const removeRow = useCallback(async (key: string) => {
    const row = rowsRef.current.find(entry => entry.key === key)
    if (!row) return
    commit(rowsRef.current.filter(entry => entry.key !== key))
    if (row.id === null) { if (canAdd && !rowsRef.current.some(entry => entry.id === null)) commit([...rowsRef.current, blankRow('recruitment', newKey())]); return }
    try { await track(sheetApi.remove(row.id)) } catch (failure) { setError(key, message(failure)); void load(true) }
  }, [canAdd, commit, load, newKey, setError, track])

  return {
    rows, loading, loadError, errors, saving: busy > 0, dirty: rows.some(needsSave), canAdd,
    setCell, setModule, setActivity, setStatus, removeRow, save: flushRow, saveAll: flushAll, reload: () => load(false),
  }
}
