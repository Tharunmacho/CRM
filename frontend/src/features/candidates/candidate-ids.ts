/**
 * The ONE ID the agency shows: the Traveller number ("CI 01" ... "CI 94"), and only on the Travelled screen and its exports. No React
 * and no imports, so it is tested on its own.
 *
 * There is no other generated candidate ID any more: not the Data Bank ID ("CI-078") and not the CRM reference ("CND-01092"). A
 * candidate is recognised by name, phone, passport and the like; the server keeps an internal key per row but never sends it to be shown.
 *
 * The Traveller number is not stored: the server ranks everyone who has travelled by date of travel every time it reads the list, so
 * with 94 travelled candidates the numbers are exactly CI 01 .. CI 94 (see backend/app/services/traveller_id.py). This file only
 * formats and parses the text the API sends. Every field is optional and may be null, so nothing here throws.
 */

export interface CandidateIds {
  travellerId?: string | null
}

/** The traveller number as the API sends it: "CI 01" ... "CI 99", "CI 100", "CI 101" (two digits at least, then it just grows). */
export const formatTravellerId = (serial: number): string => {
  if (!Number.isInteger(serial) || serial < 1) throw new RangeError('A traveller number starts at 1.')
  return `CI ${String(serial).padStart(2, '0')}`
}

/** The serial inside a traveller number ("CI 07" -> 7), or null when the text is not one. */
export const travellerSerialOf = (value: unknown): number | null => {
  const match = /^CI (0[1-9]|[1-9][0-9]+)$/.exec(typeof value === 'string' ? value : '')
  return match ? Number(match[1]) : null
}

export const travellerIdOf = (candidate: CandidateIds | null | undefined): string =>
  typeof candidate?.travellerId === 'string' ? candidate.travellerId.trim() : ''

/** True when the (already lower-cased) search text appears in the Traveller number. "ci 7" and "ci7" find "CI 07": the numbers are zero-padded. */
export const matchesTravellerText = (candidate: CandidateIds | null | undefined, text: string): boolean => {
  if (!text) return false
  const id = travellerIdOf(candidate)
  if (!id) return false
  if (id.toLowerCase().includes(text.toLowerCase())) return true
  const typed = /^ci\s*(\d+)$/i.exec(text.trim())
  return Boolean(typed) && Number(typed![1]) >= 1 && travellerSerialOf(id) === Number(typed![1])
}

/** @deprecated No generated ID is shown for a candidate any more; kept only so a caller that has not been updated still compiles. Always ''. */
export const idLine = (_candidate?: unknown): string => ''
/** @deprecated See idLine. Always ''. Search a candidate by name, phone and passport. */
export const idSearchText = (_candidate?: unknown): string => ''
