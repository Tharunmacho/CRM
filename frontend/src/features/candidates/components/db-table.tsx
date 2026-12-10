import { memo, useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import { ChevronDown, ChevronRight, ChevronUp, ChevronsUpDown } from 'lucide-react'
import { cn } from '@/shared/lib/cn'
import { SERIAL_HEADER } from '@/shared/lib/excel-table'
import { Checkbox } from '@/shared/ui/primitives'
import '@/styles/db-fit.css'
import '@/styles/candidate-tables.css'

export interface DbColumn<T> {
  key: string
  header: string
  /** The full heading when `header` is a shortened one: shown as the header cell's tooltip. */
  headerTitle?: string
  /** Server/client sort key; the header becomes a sort button when set. */
  sortKey?: string
  /** Design width in px. Classic tables turn the widths into shares so they always add up to 100%; the grid table uses them as minimum widths. */
  width: number
  /** Cell alignment. The grid table centres by default (headings are always centred); 'left' is for long free text only. 'right' is treated as centre. */
  align?: 'left' | 'center' | 'right'
  /** Grid table only: pin the column to the left or right edge while the table scrolls sideways. */
  sticky?: 'start' | 'end'
  /** Fit-to-screen tables: when the columns do not fit, the column with the highest number is hidden first (column-fit.ts). Unset = always shown. */
  optional?: number
  /** With `optional`: the column stays hidden until the person switches it on in the Columns menu. */
  off?: boolean
  /** Columns menu group. */
  group?: string
  /** Fit tables: the column keeps exactly `width` px (a button cell) and the other columns share the rest of the row by their widths. */
  fixed?: boolean
  /** Extra class on the column's header and body cells (a screen's own alignment tweaks). */
  className?: string
  render: (row: T, visibleColumns: readonly DbColumn<T>[]) => ReactNode
}

interface Props<T> {
  rows: T[]
  columns: DbColumn<T>[]
  rowKey: (row: T) => string
  onRowClick?: (row: T) => void
  canOpenRow?: (row: T) => boolean
  sort?: { key: string; dir: 'asc' | 'desc' } | null
  onSort?: (key: string) => void
  selectable?: boolean
  selected?: string[]
  onSelectedChange?: (ids: string[]) => void
  rowClassName?: (row: T) => string | undefined
  label: string
  /**
   * 'grid' is the reference-style data table: centred cells, hairline column dividers, zebra rows, roomy two-line cells,
   * a sticky header and pinned edge columns inside its own scroll box. The default keeps the compact fixed-share table.
   */
  variant?: 'classic' | 'grid'
  /**
   * Grid only. Fit-to-screen: one table that is always exactly as wide as its box. Widths are shares, never minimums; nothing is
   * pinned and there is no sideways scroll. Without S.No the row checkbox moves into the first column's cell. The caller picks the
   * columns that fit (column-fit.ts) and the rest are reachable from the Columns menu, the expanded row and the drawer.
   */
  fit?: boolean
  /**
   * Fit mode: the box is narrower than even the required columns (column-fit.ts `fits` is false: a phone, a narrow window). The table keeps
   * its look (and its expandable rows) at exactly the columns' least widths and scrolls sideways in its box: a word is never squeezed, and
   * there are no cards.
   */
  overflow?: boolean
  scrollResetKey?: string
  /** Fit mode: an expandable row. `expandedIds` are the open rows, `onToggleExpand` flips one; `renderExpanded` is the panel under the row. */
  expandedIds?: string[]
  onToggleExpand?: (id: string) => void
  renderExpanded?: (row: T) => ReactNode
  /** Place the row controls inside an existing column, such as a trailing Actions column. */
  controlsColumn?: string
  /**
   * An S.No column, first after the checkbox: row `index` reads `serialStart + index + 1`, so a paged list passes page × page size.
   * With it the checkbox and the expand arrow keep a narrow column of their own instead of sharing the first column's cell.
   */
  serialStart?: number
  /** With `serialStart`: rows that take no number (a closing Total row); the rows after them keep counting on. */
  unnumbered?: (row: T) => boolean
}

const CHECK = 32
const GRID_CHECK = 42
/** The S.No column: room for five digits in the table's figures. */
export const SERIAL_WIDTH = 56
/** The arrow alone, and the arrow beside the tick box, in their own column (a table with S.No): the 20px arrow and the tick box's 36px target, with a little air. */
const EXPAND_ONLY = 36
const EXPAND_AND_CHECK = 60

/** The width a table puts before the caller's columns (checkbox, arrow, S.No): what a fit-to-screen caller keeps aside before choosing its columns. */
export function leadingWidth({ serial, selectable = false, expandable = false, grid = true, fit = true }: { serial: boolean; selectable?: boolean; expandable?: boolean; grid?: boolean; fit?: boolean }): number {
  const opener = grid && fit && expandable
  if (!serial) return selectable && !(grid && fit) ? (grid ? GRID_CHECK : CHECK) : 0
  const controls = opener ? (selectable ? EXPAND_AND_CHECK : EXPAND_ONLY) : selectable ? (grid ? GRID_CHECK : CHECK) : 0
  return controls + SERIAL_WIDTH
}

/** Whether the scroll box has more to show on its left / right, kept current as it scrolls or resizes. */
function useScrollEdges(active: boolean) {
  const ref = useRef<HTMLDivElement>(null)
  const [edges, setEdges] = useState({ start: false, end: false, width: 0 })
  useEffect(() => {
    const box = ref.current
    if (!box) return
    const read = () => {
      const start = box.scrollLeft > 1
      const end = box.scrollLeft + box.clientWidth < box.scrollWidth - 1
      const width = box.clientWidth
      setEdges(current => (current.start === start && current.end === end && current.width === width ? current : { start, end, width }))
    }
    read()
    box.addEventListener('scroll', read, { passive: true })
    if (typeof ResizeObserver === 'undefined') return () => box.removeEventListener('scroll', read)
    const observer = new ResizeObserver(read)
    observer.observe(box)
    if (box.firstElementChild) observer.observe(box.firstElementChild)
    return () => { box.removeEventListener('scroll', read); observer.disconnect() }
  }, [active])
  return [ref, edges] as const
}

/** Add `id` to the ticked rows, or take it away when it is already ticked. */
export function toggleId(selected: readonly string[], id: string): string[] {
  return selected.includes(id) ? selected.filter(value => value !== id) : [...selected, id]
}

/** The table geometry a row needs; one object per columns/scroll-edge change, so rows can be memoised. */
interface RowLayout<T> {
  selectable: boolean
  merged: boolean
  expandable: boolean
  /** The checkbox (and, with S.No, the arrow) have a column of their own. */
  controls: boolean
  controlsColumn?: string
  /** The arrow sits in the first column's cell (a table without S.No). */
  inlineExpand: boolean
  serial: boolean
  /** The checkbox and S.No columns are pinned with the pinned columns; `serialLeft` is where S.No starts. */
  leadPinned: boolean
  serialLeft: number
  cellClass: (column: DbColumn<T>) => string
  cellStyle: (column: DbColumn<T>) => CSSProperties | undefined
}

interface RowProps<T> {
  row: T
  id: string
  /** The row's S.No (only read when the table has the column); null for a row that takes no number. */
  number: number | null
  selected: boolean
  open: boolean
  extraClass?: string
  columns: DbColumn<T>[]
  layout: RowLayout<T>
  clickable: boolean
  onRowClick: (row: T) => void
  onToggleExpand: (id: string) => void
  onToggleSelect: (id: string) => void
}

/**
 * One body row. Memoised on the row, whether it is ticked or open, and the (stable) columns/layout/handlers: ticking one
 * checkbox or opening a popover re-renders that row, not every row on the page.
 */
function DbRowView<T>({ row, id, number, selected, open, extraClass, columns, layout, clickable, onRowClick, onToggleExpand, onToggleSelect }: RowProps<T>) {
  const { selectable, merged, expandable, controls, controlsColumn, inlineExpand, serial, leadPinned, serialLeft, cellClass, cellStyle } = layout
  const opener = (
    <button type="button" className={cn('db-expand', open && 'is-open')} aria-expanded={open} aria-label={open ? 'Hide all fields' : 'Show all fields'} title={open ? 'Hide all fields' : 'Show all fields'} onClick={() => onToggleExpand(id)}>
      <ChevronRight size={15} aria-hidden="true" />
    </button>
  )
  const tick = <Checkbox checked={selected} aria-label="Select this row" onChange={() => onToggleSelect(id)} />
  return (
    <tr className={cn(clickable && 'is-clickable', selected && 'is-selected', open && 'is-open', extraClass)}
      onClick={clickable ? () => onRowClick(row) : undefined}
      tabIndex={clickable ? 0 : undefined}
      onKeyDown={event => { if (clickable && event.target === event.currentTarget && (event.key === 'Enter' || event.key === ' ')) { event.preventDefault(); onRowClick(row) } }}>
      {controls && (
        <td className={cn('db-td-check', leadPinned && 'is-pin-start')} style={leadPinned ? { left: 0 } : undefined} onClick={event => event.stopPropagation()}>
          {expandable && !inlineExpand ? <span className="db-selcell">{opener}{selectable && tick}</span> : tick}
        </td>
      )}
      {serial && <td className={cn('db-td-serial tnum', leadPinned && 'is-pin-start')} style={leadPinned ? { left: serialLeft } : undefined}>{number}</td>}
      {columns.map((column, index) => (
        <td key={column.key} className={cn(cellClass(column), (merged || inlineExpand) && index === 0 && 'is-select')} style={cellStyle(column)}>
          {column.key === controlsColumn
            ? (
              <span className="db-selcell" onClick={event => event.stopPropagation()}>
                {expandable && opener}
                {selectable && tick}
                {column.render(row, columns)}
              </span>
            )
            : (merged || inlineExpand) && index === 0
            ? (
              <span className="db-selcell" onClick={event => event.stopPropagation()}>
                {inlineExpand && opener}
                {merged && tick}
                {column.render(row, columns)}
              </span>
            )
            : column.render(row, columns)}
        </td>
      ))}
    </tr>
  )
}
export const DbRow = memo(DbRowView) as typeof DbRowView

/**
 * One grid for header and body. Classic: fixed layout, equal cell padding, no inner horizontal scroll, long values truncate
 * in their own cell. Grid: see `variant`. Rows are keyboard-focusable and open on Enter or Space when `onRowClick` is set.
 */
export function DbTable<T>({ rows, columns, rowKey, onRowClick, canOpenRow, sort, onSort, selectable, selected = [], onSelectedChange, rowClassName, label, variant = 'classic', fit = false, overflow = false, scrollResetKey, expandedIds, onToggleExpand, renderExpanded, controlsColumn, serialStart, unnumbered }: Props<T>) {
  const grid = variant === 'grid'
  // A grid table whose columns keep their stated pixels: the scrolling (not fit) table, or a fit table wider than its box.
  const spill = grid && (!fit || overflow)
  // A fit table whose columns all state their alignment (the Data Bank, the Lead sheet) is a flush table: header and cells share one padding and one alignment (centred; 'left' only for long free text).
  const flush = grid && fit && columns.length > 0 && columns.every(column => column.align !== undefined)
  const serial = serialStart !== undefined
  const groupedColumn = columns.find(column => column.key === controlsColumn)?.key
  const merged = !groupedColumn && grid && fit && !!selectable && !serial
  const expandable = grid && (fit || !!groupedColumn) && !!renderExpanded && !!onToggleExpand
  const inlineExpand = !groupedColumn && expandable && !serial
  const controls = !groupedColumn && ((!!selectable && !merged) || (expandable && serial))
  const [scrollRef, edges] = useScrollEdges(grid)
  useEffect(() => {
    if (scrollResetKey !== undefined && scrollRef.current) scrollRef.current.scrollTop = 0
  }, [scrollRef, scrollResetKey])
  const ids = useMemo(() => rows.map(rowKey), [rows, rowKey])
  const numbers = useMemo(() => {
    let next = serialStart ?? 0
    return rows.map(row => (unnumbered?.(row) ? null : ++next))
  }, [rows, serialStart, unnumbered])
  const lead = leadingWidth({ serial, selectable: !groupedColumn && !!selectable, expandable: !groupedColumn && expandable, grid, fit })
  const controlWidth = lead - (serial ? SERIAL_WIDTH : 0)
  const total = columns.reduce((sum, column) => sum + column.width, lead)
  const share = (width: number) => `${((width / total) * 100).toFixed(3)}%`
  // A fixed column (the row buttons, the checkbox and S.No) keeps its pixels and the rest divide what is left. (A calc() in a <col> is ignored, so the shares are worked out from the measured box width.)
  const fixedSum = fit && grid ? columns.reduce((sum, column) => sum + (column.fixed ? column.width : 0), lead) : 0
  const fitWidth = (width: number, fixed = false) => {
    if (!fixedSum || !(edges.width > fixedSum)) return share(width)
    if (fixed) return width
    return `${(((edges.width - fixedSum) / edges.width) * (width / (total - fixedSum)) * 100).toFixed(3)}%`
  }
  const colWidth = (width: number, fixed = false) => (spill ? width : fitWidth(width, fixed))
  const selectedSet = useMemo(() => new Set(selected), [selected])
  const allSelected = ids.length > 0 && ids.every(id => selectedSet.has(id))
  const someSelected = !allSelected && ids.some(id => selectedSet.has(id))

  // Everything the rows need from the table's geometry, built once per columns/scroll-edge change so a row can be memoised.
  const layout = useMemo<RowLayout<T>>(() => {
    // Pinned columns: the left ones sit after the checkbox and S.No, the right ones count from the far edge.
    // Left columns are only pinned while they leave most of the scroll box free (about 45%), so a narrow screen never loses the table to them.
    const starts: DbColumn<T>[] = []
    let pinned = lead
    for (const column of columns) {
      if (fit || column.sticky !== 'start' || (edges.width > 0 && pinned + column.width > edges.width * 0.45)) break
      starts.push(column)
      pinned += column.width
    }
    const ends = fit ? [] : columns.filter(column => column.sticky === 'end')
    const offsets = new Map<string, number>()
    const leadPinned = grid && lead > 0 && starts.length > 0
    let left = leadPinned ? lead : 0
    for (const column of starts) { offsets.set(column.key, left); left += column.width }
    let right = 0
    for (const column of [...ends].reverse()) { offsets.set(column.key, right); right += column.width }
    const lastStart = starts[starts.length - 1]?.key
    const firstEnd = ends[0]?.key
    return {
      selectable: !!selectable, merged, expandable, controls, controlsColumn: groupedColumn, inlineExpand, serial, leadPinned, serialLeft: controls ? controlWidth : 0,
      cellClass: (column: DbColumn<T>) => cn(
        column.className,
        column.align === 'left' && 'is-left',
        grid && (column.align ?? 'center') !== 'left' && 'is-center',
        grid && starts.includes(column) && 'is-pin-start',
        grid && !fit && column.sticky === 'end' && 'is-pin-end',
        grid && edges.start && column.key === lastStart && 'is-edge',
        grid && edges.end && column.key === firstEnd && 'is-edge',
      ),
      cellStyle: (column: DbColumn<T>): CSSProperties | undefined => {
        if (!grid || !offsets.has(column.key)) return undefined
        return column.sticky === 'start' ? { left: offsets.get(column.key) } : { right: offsets.get(column.key) }
      },
    }
  }, [columns, fit, grid, selectable, merged, expandable, controls, groupedColumn, inlineExpand, serial, lead, controlWidth, edges.width, edges.start, edges.end])
  const { leadPinned, serialLeft, cellClass, cellStyle } = layout

  // Handlers the memoised rows hold. They read the newest props through a ref, so their identity never changes and a
  // selection toggle or a new onRowClick does not re-render every row.
  const latest = useRef({ selected, onSelectedChange, onRowClick, onToggleExpand })
  latest.current = { selected, onSelectedChange, onRowClick, onToggleExpand }
  const toggleSelect = useCallback((id: string) => latest.current.onSelectedChange?.(toggleId(latest.current.selected, id)), [])
  const clickRow = useCallback((row: T) => latest.current.onRowClick?.(row), [])
  const toggleExpand = useCallback((id: string) => latest.current.onToggleExpand?.(id), [])
  const clickable = !!onRowClick

  const selectAllBox = (
    <Checkbox checked={allSelected} indeterminate={someSelected} aria-label="Select all rows on this page"
      onChange={() => onSelectedChange?.(allSelected ? selected.filter(id => !ids.includes(id)) : [...new Set([...selected, ...ids])])} />
  )
  const table = (
    <table className={cn('db-tbl', grid && 'is-grid', fit && grid && 'is-fit', fit && spill && 'is-overflow', flush && 'is-bank')} aria-label={label} style={spill ? { minWidth: total } : undefined}>
      <colgroup>
        {controls && <col style={{ width: colWidth(controlWidth, true) }} />}
        {serial && <col style={{ width: colWidth(SERIAL_WIDTH, true) }} />}
        {columns.map(column => <col key={column.key} style={{ width: colWidth(column.width, column.fixed) }} />)}
      </colgroup>
      <thead>
        <tr>
          {controls && (
            <th className={cn('db-th-check', leadPinned && 'is-pin-start')} style={leadPinned ? { left: 0 } : undefined}>
              {/* the gap mirrors the rows' arrow, so the select-all box sits exactly over the row boxes */}
              {!selectable
                ? <span className="sr-only">Show all fields</span>
                : expandable && !inlineExpand
                ? <span className="db-selcell"><span className="db-expand-gap" aria-hidden="true" />{selectAllBox}</span>
                : selectAllBox}
            </th>
          )}
          {serial && <th className={cn('db-th-serial', leadPinned && 'is-pin-start')} style={leadPinned ? { left: serialLeft } : undefined}>{SERIAL_HEADER}</th>}
          {columns.map((column, index) => {
            const active = !!column.sortKey && sort?.key === column.sortKey
            const selectAll = merged && index === 0
            const label = column.sortKey
              ? <button type="button" className={cn('db-th-sort', active && 'is-on')} onClick={() => onSort?.(column.sortKey!)}><span className="db-th-label">{column.header}</span>{fit ? <ChevronsUpDown className="db-th-caret is-idle" size={12} aria-hidden="true" /> : active ? (sort!.dir === 'asc' ? <ChevronUp size={13} aria-hidden="true" /> : <ChevronDown size={13} aria-hidden="true" />) : null}</button>
              : column.header || <span className="sr-only">Actions</span>
            return (
              <th key={column.key} className={cn(cellClass(column), (selectAll || (flush && inlineExpand && index === 0)) && 'is-select')} style={cellStyle(column)} title={column.headerTitle}
                aria-sort={column.sortKey ? (active ? (sort!.dir === 'asc' ? 'ascending' : 'descending') : 'none') : undefined}>
                {column.key === groupedColumn && selectable
                  ? <span className="db-selcell">{expandable && <span className="db-expand-gap" aria-hidden="true" />}{selectAllBox}<span>{label}</span></span>
                  : selectAll && !flush
                  ? selectAllBox
                  : flush && index === 0 && (selectAll || inlineExpand)
                  ? <span className="db-selcell">{inlineExpand && <span className="db-expand-gap" aria-hidden="true" />}{selectAll && selectAllBox}{typeof label === 'string' ? <span className="db-th-plain">{label}</span> : label}</span>
                  : label}
              </th>
            )
          })}
        </tr>
      </thead>
      <tbody>
        {rows.map((row, index) => {
          const id = ids[index]
          const open = expandable && !!expandedIds?.includes(id)
          return [
            <DbRow key={id} row={row} id={id} number={numbers[index]} selected={selectedSet.has(id)} open={open} extraClass={rowClassName?.(row)} columns={columns} layout={layout}
              clickable={clickable && (canOpenRow?.(row) ?? true)} onRowClick={clickRow} onToggleExpand={toggleExpand} onToggleSelect={toggleSelect} />,
            open ? (
              <tr key={`${id}:more`} className="db-xrow">
                <td colSpan={columns.length + (controls ? 1 : 0) + (serial ? 1 : 0)}>{renderExpanded!(row)}</td>
              </tr>
            ) : null,
          ]
        })}
      </tbody>
    </table>
  )
  if (!grid) return table
  return (
    <div className="db-scroll" ref={scrollRef} data-start={edges.start || undefined} data-end={edges.end || undefined} role="region" aria-label={`${label} (scrolls sideways when it is wider than the screen)`}>
      {table}
    </div>
  )
}

/** Width of an element, kept current; a fit-to-screen table chooses its columns (and whether it must scroll sideways) from it. */
export function useElementWidth<E extends HTMLElement>() {
  const [element, setElement] = useState<E | null>(null)
  const [width, setWidth] = useState(0)
  useEffect(() => {
    if (!element) return
    const read = () => setWidth(Math.round(element.getBoundingClientRect().width))
    read()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(read)
    observer.observe(element)
    return () => observer.disconnect()
  }, [element])
  return [setElement, width] as const
}
