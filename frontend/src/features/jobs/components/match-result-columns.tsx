import { Link } from 'react-router-dom'
import { ExternalLink } from 'lucide-react'
import { canWorkCandidate, workRefusal, type AccessActor } from '@/features/candidates/candidate-access'
import { normalizedSkills } from '@/features/candidates/candidate-skills'
import type { MatchCandidate } from '@/features/jobs/match-results'
import { CheckboxInput } from '@/shared/ui/primitives'
import type { Column } from '@/shared/ui/table'

interface MatchColumnOptions {
  me: AccessActor
  recruiter: (candidate: MatchCandidate) => string | undefined
  selected: string[]
  disabled: boolean
  toggle: (id: string) => void
}

export function matchResultColumns({ me, recruiter, selected, disabled, toggle }: MatchColumnOptions): Column<MatchCandidate>[] {
  return [
    {
      key: 'candidate', header: 'Candidate', width: '190px', pin: 'none', value: candidate => candidate.name,
      render: candidate => <div className="jv-match-identity">
        <label className="jv-match-pick">
          <CheckboxInput checked={selected.includes(candidate.id)} disabled={disabled || !canWorkCandidate(me, candidate)}
            aria-label={`Select ${candidate.name}`} onChange={() => toggle(candidate.id)} />
          <strong>{candidate.name}</strong>
        </label>
        <Link className="jv-match-link" to={`/candidates/${candidate.id}`} target="_blank" rel="noopener noreferrer">
          View profile <ExternalLink size={14} aria-label="Opens in a new tab" />
        </Link>
      </div>,
    },
    { key: 'jobTitle', header: 'Job title', width: '152px', value: candidate => candidate.jobTitle?.trim() || 'Review job title' },
    { key: 'preferences', header: 'Preferred jobs', width: '152px', value: candidate => candidate.designations.join(', ') },
    { key: 'experience', header: 'Experience (years)', width: '132px', value: candidate => candidate.totalExperience },
    { key: 'location', header: 'Current location', width: '145px', value: candidate => candidate.currentCity || 'Location not added' },
    { key: 'recruiter', header: 'Recruiter', width: '148px', value: candidate => recruiter(candidate) || 'No recruiter' },
    { key: 'matchedSkills', header: 'Has these skills', width: '164px', value: candidate => candidate.matchEvidence.matchedSkills.join(', ') },
    { key: 'missingSkills', header: 'Skills not on profile', width: '170px', value: candidate => candidate.matchEvidence.missingSkills.join(', ') },
    { key: 'skills', header: 'Profile skills', width: '180px', value: candidate => normalizedSkills(candidate.skills).join(', ') || 'No skills added' },
    {
      key: 'notes', header: 'Notes', width: '230px', align: 'text',
      value: candidate => [
        workRefusal(me, candidate, recruiter(candidate)),
        !candidate.passportNo?.trim() && 'Passport number missing',
        !candidate.matchEvidence.meetsExperience && 'Not enough experience',
        candidate.status === 'not_interested' && 'Said no to an earlier order',
      ].filter(Boolean).join('\n'),
    },
  ]
}
