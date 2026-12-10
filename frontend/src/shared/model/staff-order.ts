const recruiterOrder = ['sudhagar', 'gayathri', 'yuvaraj', 'srivathsala', 'sangeetha']

type StaffName = { name: string; role?: string }

function staffRank(person: StaffName): number {
  const name = person.name.trim().toLowerCase()
  if (person.role === 'manager' || name === 'md') return 0
  if (person.role === 'admin' || name === 'administrator') return 1
  const index = recruiterOrder.indexOf(name)
  return index < 0 ? recruiterOrder.length + 2 : index + 2
}

export function compareStaffOrder(a: StaffName, b: StaffName): number {
  return staffRank(a) - staffRank(b) || a.name.localeCompare(b.name)
}
