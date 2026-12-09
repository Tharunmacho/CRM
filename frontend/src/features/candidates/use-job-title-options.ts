import { useEffect, useState } from 'react'
import { api } from '@/shared/api/client'
import { jobTitleOptions } from './job-title'

/**
 * The job titles to suggest while typing one (the standard titles and the titles already in use, A to Z), read once when the
 * box appears. Best effort: without the list (an older server, a failed read) any title can still be typed.
 */
export function useJobTitleOptions(): readonly string[] {
  const [titles, setTitles] = useState<string[]>([])
  useEffect(() => {
    const controller = new AbortController()
    api.get<unknown>('/candidates/job-title-options', { signal: controller.signal })
      .then((data) => { if (!controller.signal.aborted) setTitles(jobTitleOptions(data)) })
      .catch(() => { /* No suggestions: typing still works. */ })
    return () => controller.abort()
  }, [])
  return titles
}
