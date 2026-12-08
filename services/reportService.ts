import { supabase } from '../lib/supabase'

export type CreateDailyReportInput = {
  projectId: number
  reportDate: string
  workCompleted: string
  issues: string
  materialsUsed: string
  weather: string
}

async function requireSessionUser() {
  const {
    data: { session },
  } = await supabase.auth.getSession()

  if (!session?.user) {
    throw new Error('You must be signed in.')
  }

  return session.user
}

export function validateReportInput(input: CreateDailyReportInput) {
  if (!input.projectId || Number.isNaN(input.projectId)) {
    throw new Error('Invalid project.')
  }

  if (!input.reportDate.trim()) {
    throw new Error('Report date is required.')
  }

  if (!/^\d{4}-\d{2}-\d{2}$/.test(input.reportDate.trim())) {
    throw new Error('Report date must be in YYYY-MM-DD format.')
  }

  if (!input.workCompleted.trim()) {
    throw new Error('Work completed is required.')
  }

  if (input.workCompleted.trim().length > 4000) {
    throw new Error('Work completed is too long.')
  }

  if (input.issues.trim().length > 4000) {
    throw new Error('Issues / Delays is too long.')
  }

  if (input.materialsUsed.trim().length > 4000) {
    throw new Error('Materials Used is too long.')
  }

  if (input.weather.trim().length > 1000) {
    throw new Error('Weather is too long.')
  }
}

export async function getCurrentUserFullName(userId: string) {
  const { data, error } = await supabase
    .from('profiles')
    .select('full_name')
    .eq('id', userId)
    .maybeSingle()

  if (error) {
    throw new Error(error.message)
  }

  return data?.full_name || null
}

// 2026-12-08: options for the offline queue (lib/syncQueue.ts), which files a
// report saved with no signal once signal is back.
//   expectUserId  — the worker who wrote it. If someone else is signed in on
//                   this phone now, refuse (the op stays queued) rather than
//                   file it under the wrong name; RLS would refuse it anyway.
//   reuseExisting — a save that "failed" with no signal may still have reached
//                   the server with only the reply lost, and the queue may be
//                   retrying after a crash. Before inserting, look for this
//                   worker's report on this project and date with the same
//                   work text, and hand that one back instead of filing it twice.
export type CreateDailyReportOptions = {
  expectUserId?: string
  reuseExisting?: boolean
}

export async function createDailyReport(input: CreateDailyReportInput, opts: CreateDailyReportOptions = {}) {
  validateReportInput(input)

  const user = await requireSessionUser()
  if (opts.expectUserId && opts.expectUserId !== user.id) {
    throw new Error('This report was written by someone else on this phone. It will send when they sign in.')
  }

  if (opts.reuseExisting) {
    // The text is compared here rather than in the filter: up to 4000
    // characters in a query string can outrun the URL limit, and a lookup that
    // always fails would hold the report in the queue forever.
    const { data: existing, error: lookErr } = await supabase
      .from('daily_reports')
      .select('id, work_completed')
      .eq('project_id', input.projectId)
      .eq('created_by', user.id)
      .eq('report_date', input.reportDate.trim())
      .order('id', { ascending: false })
      .limit(20)
    if (lookErr) throw new Error(lookErr.message)
    const same = (existing || []).find((r: any) => (r.work_completed || '').trim() === input.workCompleted.trim())
    if (same) return { id: same.id as number }
  }

  const fullName = await getCurrentUserFullName(user.id)

  const payload = {
    project_id: input.projectId,
    report_date: input.reportDate.trim(),
    created_by: user.id,
    created_by_name: fullName,
    work_completed: input.workCompleted.trim(),
    issues: input.issues.trim() || null,
    materials_used: input.materialsUsed.trim() || null,
    weather: input.weather.trim() || null,
  }

  const { data, error } = await supabase
    .from('daily_reports')
    .insert(payload)
    .select('id')
    .single()

  if (error) {
    throw new Error(error.message)
  }

  return data
}

export async function updateDailyReport(reportId: number, input: CreateDailyReportInput) {
  validateReportInput(input)
  await requireSessionUser()

  const { data, error } = await supabase
    .from('daily_reports')
    .update({
      report_date: input.reportDate.trim(),
      work_completed: input.workCompleted.trim(),
      issues: input.issues.trim() || null,
      materials_used: input.materialsUsed.trim() || null,
      weather: input.weather.trim() || null,
      // No updated_at here: daily_reports has never had that column, and
      // PostgREST refuses the whole update over an unknown one — which is why
      // editing a report from the phone failed while creating one worked.
    })
    .eq('id', reportId)
    .select('id')
    .single()

  if (error) {
    throw new Error(error.message)
  }

  return data
}