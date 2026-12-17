import { downloadApiFile } from '@/shared/api/download'
import { useReportData } from './report-api'
import { trackerFileName, trackerPath, type TrackerFilters, type TrackerResult } from './client-tracker-model'

const PLACEMENT_TOPICS = ['applications', 'candidates', 'orders', 'companies', 'designations', 'reference_agencies', 'tasks', 'settings', 'users'] as const

/** The tracker rows for these filters, read like a report: the last answer shows at once while the server confirms it. */
export function useClientTracker(filters: TrackerFilters, sessionId: string) {
  return useReportData<TrackerResult>(trackerPath(filters), sessionId, 'movement-filters', PLACEMENT_TOPICS)
}

/** Download the same sheet as a file, with the filters of the screen. */
export function downloadClientTracker(filters: TrackerFilters, format: 'xlsx' | 'csv', day: string) {
  return downloadApiFile(trackerPath(filters, format), trackerFileName(day, format))
}
