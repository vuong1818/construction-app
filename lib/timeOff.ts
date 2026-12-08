// Answering a time-off request, in one place. (2026-12-08)
//
// Used by the Time Off screen and by the "Needs you" list on the Today screen,
// so Approve and Deny do exactly the same thing wherever they are pressed: a
// plain update of time_off_requests.status (RLS time_off_update allows
// is_manager), with a denial's short note in decision_note. Who answered and
// when is stamped by a database trigger (migration 20261208000001), so the
// phone never writes its own name.
import type { TranslationKey } from './locales/en'
import { supabase } from './supabase'

export type TimeOffReq = {
  id: number
  user_id: string
  user_name: string | null
  start_date: string
  end_date: string
  reason: string | null
  status: string
  partial: boolean | null
  start_time: string | null
  end_time: string | null
  created_at: string | null
  decision_note?: string | null
  decided_by_name?: string | null
}

type T = (key: TranslationKey, vars?: Record<string, string | number>) => string

/** Approve or deny. Throws the server's error so the caller can show it. */
export async function decideTimeOff(id: number, status: 'approved' | 'denied', note?: string): Promise<void> {
  const patch: Record<string, any> = { status }
  if (status === 'denied') patch.decision_note = note?.trim() || null
  const { error } = await supabase.from('time_off_requests').update(patch).eq('id', id)
  if (error) throw error
}

const day = (d: string) => {
  try { return new Date(d + 'T12:00:00').toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' }) } catch { return d }
}
const clock = (s: string | null) => {
  if (!s) return ''
  const [h, m] = s.split(':').map(Number)
  const d = new Date(); d.setHours(h || 0, m || 0, 0, 0)
  return d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
}
// Inclusive calendar days between two YYYY-MM-DD dates.
const dayCount = (s: string, e: string) => {
  const a = new Date(s + 'T12:00:00').getTime()
  const b = new Date(e + 'T12:00:00').getTime()
  return Math.max(1, Math.round((b - a) / 86_400_000) + 1)
}

/** "Mon, Dec 8 – Wed, Dec 10 · 3 days", or the hours for a partial day. */
export function timeOffWhen(r: Pick<TimeOffReq, 'start_date' | 'end_date' | 'partial' | 'start_time' | 'end_time'>, t: T): string {
  const dates = r.start_date === r.end_date ? day(r.start_date) : `${day(r.start_date)} – ${day(r.end_date)}`
  if (r.partial) return `${dates} · ${clock(r.start_time)}–${clock(r.end_time)}`
  const n = dayCount(r.start_date, r.end_date)
  return `${dates} · ${n === 1 ? t('timeOffOneDay') : t('timeOffDays', { n })}`
}
