/**
 * S.No, the first column of every table. DataTable draws its own (shared/ui/table.tsx); a hand-built <table> (the reports, the statements,
 * fee collections, the To Do report) uses SerialCol / SerialHead / SerialCell, which table-theme.css (.tbl-serial) gives the same look:
 * 56px, centred, the number muted in tabular figures. Nothing but its own stylesheet is imported, so a test can render these as they are.
 */
import '@/styles/table-serial.css'

/** The width of the S.No column: four digits and its heading with 8px each side. */
export const SERIAL_WIDTH = 56

/** The S.No of a row: its place in the whole list, so page 2 of a 25-row page starts at 26. */
export function serialOf(index: number, page: number, pageSize: number, start = 0) {
  return start + page * pageSize + index + 1
}

/** The S.No column in a colgroup. */
export const SerialCol = () => <col className="tbl-serial-col" style={{ width: SERIAL_WIDTH }} />

/** The S.No heading (rowSpan when the header has two rows). */
export const SerialHead = ({ rowSpan }: { rowSpan?: number }) => <th scope="col" rowSpan={rowSpan} className="tbl-serial">S.No</th>

/** A row's number; a total row passes none and keeps the column empty (no label in the stacked phone layout either). */
export const SerialCell = ({ n }: { n?: number }) => <td className="tbl-serial" data-label={n == null ? undefined : 'S.No'}>{n}</td>
