import { isRealAdmin, normaliseRole } from '@/shared/model/role-labels'
import { compareStaffOrder } from '@/shared/model/staff-order'

/** The named recruiters of the To Do picker. The Admin and the MD are recognised by role, so renaming them keeps their slot. */
const PICKER_NAMES = new Map(['MD', 'Administrator', 'Yuvaraj', 'Srivathsala', 'Sangeetha'].map(name => [name.toLowerCase(), name]))

function pickerName(person: { name: string; role?: string }) {
  const name = person.name.trim()
  if (isRealAdmin(person.role) || normaliseRole(person.role) === 'manager') return name
  return PICKER_NAMES.get(name.toLowerCase()) ?? ''
}

export function todoPickerOptions(people: { id: string; name: string; role?: string }[]) {
  return people.map(person => ({ id: person.id, name: pickerName(person), role: person.role }))
    .filter(person => person.name)
    .sort(compareStaffOrder)
    .map(({ id, name }) => ({ id, name }))
}
