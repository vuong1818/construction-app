import { useMemo, useState } from 'react'
import { Alert } from 'react-native'
import { useLanguage } from '../lib/i18n'
import { supabase } from '../lib/supabase'
import { isNetworkError, isOnline, queueDailyReport } from '../lib/syncQueue'
import type { LocalPhoto } from '../services/photoUpload'
import {
  createDailyReport,
  updateDailyReport,
  validateReportInput,
  type CreateDailyReportInput,
} from '../services/reportService'

type ReportInitial = Partial<{
  reportDate: string
  workCompleted: string
  issues: string
  materialsUsed: string
  weather: string
}>

type UseNewReportParams = {
  projectId?: number
  reportId?: number       // when set, save UPDATES this report instead of creating
  initial?: ReportInitial // seed values when editing
  onSaved?: (reportId?: number) => void | Promise<void>
  // 2026-12-08: a NEW report saved with no signal is kept on the phone (with
  // these staged photos) and sent later by lib/syncQueue.ts. onQueued runs
  // instead of onSaved, after the worker has been told.
  photos?: LocalPhoto[]
  forward?: boolean
  onQueued?: () => void | Promise<void>
}

type UseNewReportResult = {
  reportDate: string
  workCompleted: string
  issues: string
  materialsUsed: string
  weather: string
  saving: boolean
  setReportDate: (value: string) => void
  setWorkCompleted: (value: string) => void
  setIssues: (value: string) => void
  setMaterialsUsed: (value: string) => void
  setWeather: (value: string) => void
  handleSave: () => Promise<void>
  canSave: boolean
}

export function useNewReport({
  projectId,
  reportId,
  initial,
  onSaved,
  photos,
  forward,
  onQueued,
}: UseNewReportParams): UseNewReportResult {
  const { t } = useLanguage()
  const [reportDate, setReportDate] = useState(
    initial?.reportDate || new Date().toISOString().split('T')[0]
  )
  const [workCompleted, setWorkCompleted] = useState(initial?.workCompleted || '')
  const [issues, setIssues] = useState(initial?.issues || '')
  const [materialsUsed, setMaterialsUsed] = useState(initial?.materialsUsed || '')
  const [weather, setWeather] = useState(initial?.weather || '')
  const [saving, setSaving] = useState(false)

  const canSave = useMemo(() => {
    return Boolean(projectId) && Boolean(reportDate.trim()) && Boolean(workCompleted.trim()) && !saving
  }, [projectId, reportDate, workCompleted, saving])

  // Keep the report (and its staged photos) on the phone until there is signal.
  async function saveOffline(input: CreateDailyReportInput) {
    // Same checks the server path makes, so a report that could never be
    // accepted is refused now, not stuck in the queue forever.
    validateReportInput(input)
    // The session is on the phone; this needs no signal.
    const { data: { session } } = await supabase.auth.getSession()
    if (!session?.user) throw new Error('You must be signed in.')
    await queueDailyReport({ userId: session.user.id, report: input, photos, forward })
    Alert.alert(t('savedOfflineTitle'), t('savedOfflineBody'))
    await onQueued?.()
  }

  async function handleSave() {
    if (!projectId) {
      Alert.alert('Error', 'Invalid project.')
      return
    }

    try {
      setSaving(true)

      const input = { projectId, reportDate, workCompleted, issues, materialsUsed, weather }
      // The saved id goes back to the caller so photos picked before the report
      // existed can be attached to it now that it does.
      let savedId = reportId
      if (reportId) {
        await updateDailyReport(reportId, input)
      } else {
        // No signal at all: don't make the worker wait out a timeout.
        if (!(await isOnline())) {
          await saveOffline(input)
          return
        }
        try {
          const created = await createDailyReport(input)
          savedId = created?.id
        } catch (e: any) {
          // Connected but nothing gets through (one bar in a stairwell). The
          // insert may even have landed with the reply lost; the queue checks
          // for that before filing it, so it cannot end up there twice.
          if (!isNetworkError(e)) throw e
          await saveOffline(input)
          return
        }
      }
      await onSaved?.(savedId)
    } catch (error: any) {
      Alert.alert('Error', error?.message || 'Could not save report.')
    } finally {
      setSaving(false)
    }
  }

  return {
    reportDate,
    workCompleted,
    issues,
    materialsUsed,
    weather,
    saving,
    setReportDate,
    setWorkCompleted,
    setIssues,
    setMaterialsUsed,
    setWeather,
    handleSave,
    canSave,
  }
}