import { api } from '@/shared/api/client'
import { collectPages } from '@/shared/lib/excel-table'
import type { Candidate } from '@/shared/model/types'
import type { CandidateMatchFilters } from './candidate-matching'

export interface MatchCandidate extends Candidate {
  matchEvidence: { matchedSkills: string[]; missingSkills: string[]; meetsExperience: boolean }
}
export interface MatchResult {
  items: MatchCandidate[]
  total: number
  page: number
  pageSize: number
  requirements: { title: string; skills: string[]; minExperience: number; orderStatus: string }
}

export function matchQuery(orderId: string, query: string, filters: CandidateMatchFilters) {
  const params = new URLSearchParams({
    order_id: orderId, q: query, designation: filters.designation, passport: filters.passport,
    location: filters.location, skill_mode: filters.skillMode, sort: 'name', direction: 'asc',
  })
  if (filters.owner !== 'all') params.set('staff', filters.owner)
  if (filters.minExperience !== '') params.set('min_experience', filters.minExperience)
  filters.skills.forEach(skill => params.append('skills', skill))
  return params.toString()
}

export function fetchMatchPage(query: string, page: number, pageSize: number, signal: AbortSignal) {
  return api.get<MatchResult>(`/candidates/matching?${query}&page=${page}&page_size=${pageSize}`, { signal })
}

export function allMatchCandidates(query: string, signal: AbortSignal) {
  // Matching accepts 100 candidates per page. The table workbook accepts 50,000 data rows.
  return collectPages(async page => {
    const { items, total } = await fetchMatchPage(query, page, 100, signal)
    return { rows: items, total }
  }, { keyOf: candidate => candidate.id, cap: 50_000 })
}
