/** The recruiters in the owner's order. The MD and the Admin are ranked by role (whatever their names), never by this list. */
const recruiterOrder = ['yuvaraj', 'srivathsala', 'sangeetha']

type StaffName = { name: string; role?: string }

function staffRank(person: StaffName): number {
  const name = person.name.trim().toLowerCase()
  if (person.role === 'manager' || name === 'md') return 0
  if (person.role === 'admin' || name === 'administrator') return 1
  return recruiterRank(name) + 2
}

export function compareStaffOrder(a: StaffName, b: StaffName): number {
  return staffRank(a) - staffRank(b) || a.name.localeCompare(b.name)
}

function recruiterRank(name: string): number {
  const index = recruiterOrder.indexOf(name.trim().toLowerCase())
  return index < 0 ? recruiterOrder.length : index
}

/** Task owners: the MD first, then the Admin (by role, whatever their names), then the recruiters in the owner's order. */
export function compareTaskOwnerOrder(a: StaffName, b: StaffName): number {
  return compareStaffOrder(a, b)
}

export function compareRecruiterOrder(a: StaffName, b: StaffName): number {
  return recruiterRank(a.name) - recruiterRank(b.name) || a.name.localeCompare(b.name)
}
