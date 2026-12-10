import { compareStaffOrder } from '@/shared/model/staff-order'

const PICKER_NAMES = new Map(['MD', 'Administrator', 'Yuvaraj', 'Srivathsala', 'Sangeetha'].map(name => [name.toLowerCase(), name]))

function pickerName(name: string) {
  return PICKER_NAMES.get(name.trim().toLowerCase()) ?? ''
}

export function todoPickerOptions(people: { id: string; name: string }[]) {
  return people.map(person => ({ id: person.id, name: pickerName(person.name) }))
    .filter(person => person.name)
    .sort(compareStaffOrder)
}
