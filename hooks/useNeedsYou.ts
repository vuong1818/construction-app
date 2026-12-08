// "Needs you": the one list a manager or supervisor opens in the morning.
// (2026-12-08)
//
// Only the things that are waiting on this person, each one something they can
// deal with from the row itself:
//
//   missed_clock_out  a shift still open from an earlier day   → set the clock-out time
//   time_off          a request nobody has answered            → approve / deny
//   missing_report    people worked a job yesterday, no report → open the job
//   materials         material requests not ordered yet        → open the requests
//   overdue_tasks     tasks past their date, not completed     → open the task(s)
//
// Where it comes from. today_board() is the spine: it decides who may ask
// (manager or supervisor), and for a supervisor it already narrows everything
// to the jobs in project_supervisors - the same scope the web's today board
// uses. Its `projects` list (active jobs in that scope) is the scope every
// other read here is limited to, and its clocked_in strip gives the open
// shifts. The rest are plain reads under RLS (can_see_project for tasks and
// reports, is_supervisor_assigned for time entries, is_manager for time off),
// filtered to those job ids so a supervisor who also works on another crew's
// job does not get that job's chores.
//
// Time off is managers only, as on the web (the card is on the unscoped
// board), in board_waiting(), and in RLS (time_off_update needs is_manager).
//
// "Not clocked in yet today" is deliberately absent: nothing in the schema
// says who was EXPECTED to work today (no roster or per-day crew assignment;
// task bars are a plan, not attendance), and a list that guesses would be
// wrong every day somebody is off.
//
// Several rows of the same kind on one job are folded into one row ("4 tasks
// overdue on Elm St"), so a backlog does not bury the shift that has to be
// fixed before payroll.
import { useCallback, useEffect, useRef, useState } from 'react'
import type { OpenShift } from '../components/SetClockOutSheet'
import { logError } from '../lib/logger'
import { isManagerRole } from '../lib/roles'
import { FIRST_ASK_HOURS } from '../lib/shiftReminders'
import { supabase } from '../lib/supabase'
import type { TimeOffReq } from '../lib/timeOff'
import { fmtLocalDate } from '../lib/workWeek'
import { useRealtimeRefetch } from './useRealtimeRefetch'

type Row = Record<string, any>

export type NeedsYouItem =
  | { kind: 'missed_clock_out'; key: string; shift: OpenShift; day: string; projectId: number | null; projectName: string | null }
  | { kind: 'time_off'; key: string; req: TimeOffReq }
  | { kind: 'missing_report'; key: string; day: string; projectId: number; projectName: string; people: number }
  | { kind: 'materials'; key: string; projectId: number; projectName: string; count: number; item: string; who: string | null }
  | { kind: 'overdue_tasks'; key: string; projectId: number; projectName: string; count: number; taskId: number; title: string; due: string | null }

export type NeedsYouResult = {
  board: Row
  items: NeedsYouItem[]
  // A read after today_board() failed: the list may be short, so the screen
  // must not say "All clear" with confidence.
  partial: boolean
}

const qtyLabel = (qty: any, unit: string | null) => {
  const n = Number(qty)
  if (!n) return ''
  return `${Number.isInteger(n) ? n : n.toFixed(2).replace(/0+$/, '')} ${unit || ''}`.trim()
}

export async function loadNeedsYou(): Promise<NeedsYouResult> {
  const { data, error } = await supabase.rpc('today_board')
  if (error) throw error
  const board = (data || {}) as Row

  const now = new Date()
  const today = fmtLocalDate(now)
  const yDate = new Date(now); yDate.setDate(yDate.getDate() - 1)
  const yesterday = fmtLocalDate(yDate)
  // Local midnights, so "yesterday" is the crew's yesterday and not UTC's.
  const startToday = new Date(now.getFullYear(), now.getMonth(), now.getDate())
  const startYesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1)

  const projects: Row[] = board.projects || []
  const ids: number[] = projects.map(p => Number(p.id)).filter(n => Number.isFinite(n))
  const jobName: Record<number, string> = {}
  for (const p of projects) jobName[Number(p.id)] = p.name

  let partial = false
  const failed = (what: string, err: unknown) => { partial = true; logError(`needsYou.${what}`, err) }

  // ── Missed clock-outs: on the clock since an earlier local day ──────────
  // ...and for at least FIRST_ASK_HOURS (12), the point where the phone
  // already asks the worker "Still working?". A night shift that started at
  // 10 pm and is still going at 6 am is not a forgotten clock-out.
  const missed: NeedsYouItem[] = ((board.strip?.clocked_in || []) as Row[])
    .filter(c => c.since && fmtLocalDate(new Date(c.since)) < today
      && now.getTime() - new Date(c.since).getTime() >= FIRST_ASK_HOURS * 3_600_000)
    .map(c => ({
      kind: 'missed_clock_out' as const,
      key: `mco:${c.id}`,
      shift: { id: Number(c.id), user_name: c.name ?? null, clock_in_time: c.since },
      day: fmtLocalDate(new Date(c.since)),
      projectId: c.project_id ?? null,
      projectName: c.project_name ?? null,
    }))

  const none = Promise.resolve({ data: [] as any[], error: null as any })
  const [offRes, matRes, taskRes, workedRes, reportRes] = await Promise.all([
    isManagerRole(board.role)
      ? supabase.from('time_off_requests').select('*').eq('status', 'requested').gte('end_date', today).order('start_date', { ascending: true })
      : none,
    ids.length
      ? supabase.from('material_requests').select('id, project_id, item_name, qty, unit, requested_by, created_at')
          .eq('status', 'requested').in('project_id', ids).order('created_at', { ascending: true })
      : none,
    ids.length
      ? supabase.from('project_tasks').select('id, project_id, title, task_date, end_date')
          .in('project_id', ids).neq('status', 'completed')
          .or(`end_date.lt.${today},and(end_date.is.null,task_date.lt.${today})`)
          .order('end_date', { ascending: true, nullsFirst: false })
      : none,
    ids.length
      ? supabase.from('time_entries').select('project_id, user_id')
          .in('project_id', ids).gte('clock_in_time', startYesterday.toISOString()).lt('clock_in_time', startToday.toISOString())
      : none,
    ids.length
      ? supabase.from('daily_reports').select('project_id').in('project_id', ids).eq('report_date', yesterday)
      : none,
  ])

  // ── Time off waiting ────────────────────────────────────────────────────
  if (offRes.error) failed('time_off', offRes.error)
  const timeOff: NeedsYouItem[] = ((offRes.data || []) as TimeOffReq[]).map(r => ({ kind: 'time_off' as const, key: `to:${r.id}`, req: r }))

  // ── Yesterday's report missing where people were on the clock ────────────
  if (workedRes.error) failed('worked', workedRes.error)
  if (reportRes.error) failed('reports', reportRes.error)
  const reports: NeedsYouItem[] = []
  if (!workedRes.error && !reportRes.error) {
    const people = new Map<number, Set<string>>()
    for (const e of (workedRes.data || []) as Row[]) {
      if (e.project_id == null) continue
      const s = people.get(e.project_id) ?? new Set<string>()
      s.add(e.user_id); people.set(e.project_id, s)
    }
    const reported = new Set(((reportRes.data || []) as Row[]).map(r => r.project_id))
    for (const [pid, who] of people) {
      if (reported.has(pid)) continue
      reports.push({ kind: 'missing_report', key: `rep:${pid}`, day: yesterday, projectId: pid, projectName: jobName[pid] || '—', people: who.size })
    }
  }

  // ── Material requests not ordered, one row per job ───────────────────────
  if (matRes.error) failed('materials', matRes.error)
  const mats = (matRes.data || []) as Row[]
  const requesterIds = Array.from(new Set(mats.map(m => m.requested_by).filter(Boolean))) as string[]
  const names: Record<string, string> = {}
  if (requesterIds.length) {
    const { data: ps, error: pErr } = await supabase.from('profiles').select('id, full_name').in('id', requesterIds)
    if (pErr) logError('needsYou.requesters', pErr)
    for (const p of (ps || []) as Row[]) names[p.id] = p.full_name
  }
  const matByJob = new Map<number, Row[]>()
  for (const m of mats) { const l = matByJob.get(m.project_id) ?? []; l.push(m); matByJob.set(m.project_id, l) }
  const materials: NeedsYouItem[] = Array.from(matByJob, ([pid, list]) => {
    const first = list[0]
    const q = qtyLabel(first.qty, first.unit)
    return {
      kind: 'materials' as const, key: `mat:${pid}`, projectId: pid, projectName: jobName[pid] || '—', count: list.length,
      item: q ? `${first.item_name} (${q})` : first.item_name, who: first.requested_by ? names[first.requested_by] ?? null : null,
    }
  })

  // ── Overdue tasks, one row per job ───────────────────────────────────────
  if (taskRes.error) failed('tasks', taskRes.error)
  const taskByJob = new Map<number, Row[]>()
  for (const tk of (taskRes.data || []) as Row[]) { const l = taskByJob.get(tk.project_id) ?? []; l.push(tk); taskByJob.set(tk.project_id, l) }
  const tasks: NeedsYouItem[] = Array.from(taskByJob, ([pid, list]) => ({
    kind: 'overdue_tasks' as const, key: `task:${pid}`, projectId: pid, projectName: jobName[pid] || '—', count: list.length,
    taskId: Number(list[0].id), title: list[0].title, due: list[0].end_date || list[0].task_date || null,
  }))

  // Payroll first (an open shift grows every hour), then people waiting for
  // an answer, then yesterday's paperwork, then the backlog.
  return { board, items: [...missed, ...timeOff, ...reports, ...materials, ...tasks], partial }
}

/**
 * The list, kept live. `enabled` false (not a manager/supervisor yet, or not
 * known) does nothing - today_board() would refuse anyway.
 */
export function useNeedsYou(enabled: boolean = true) {
  const [result, setResult] = useState<NeedsYouResult | null>(null)
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(enabled)

  const load = useCallback(async () => {
    if (!enabled) return
    try {
      const r = await loadNeedsYou()
      setResult(r); setError('')
    } catch (e: any) {
      setError(e?.message || 'error')
      logError('needsYou.load', e)
    } finally { setLoading(false) }
  }, [enabled])

  useEffect(() => { load() }, [load])

  // Clock-ins arrive in bursts at 7 am; fold a burst of changes into one reload.
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const soon = useCallback(() => {
    if (timer.current) clearTimeout(timer.current)
    timer.current = setTimeout(() => { timer.current = null; load() }, 800)
  }, [load])
  useEffect(() => () => { if (timer.current) clearTimeout(timer.current) }, [])

  useRealtimeRefetch('time_entries', soon, undefined, enabled)
  useRealtimeRefetch('time_off_requests', soon, undefined, enabled)
  useRealtimeRefetch('material_requests', soon, undefined, enabled)
  useRealtimeRefetch('project_tasks', soon, undefined, enabled)
  useRealtimeRefetch('daily_reports', soon, undefined, enabled)
  useRealtimeRefetch('rfis', soon, undefined, enabled)

  return {
    board: result?.board ?? null,
    items: result?.items ?? [],
    partial: result?.partial ?? false,
    error,
    loading,
    reload: load,
  }
}
