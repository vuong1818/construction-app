import AsyncStorage from '@react-native-async-storage/async-storage'
import { supabase } from '../lib/supabase'
import { OffsiteReason } from '../lib/clockLocation'
import { getTodayRange, getWorkWeekRange } from '../lib/time'
import { isOnline, queueClockIn, queueClockOut } from '../lib/syncQueue'
import { cancelShiftReminders, scheduleShiftReminders } from '../lib/shiftReminders'
import {
  getUserFullName,
  getUserProfile,
  requireSessionUser,
  signOutLocal,
} from './authService'

export type ClockLocationPayload = {
  lat: number | null
  lng: number | null
  snapshotUrl: string | null
  offsite: boolean
  offsiteReason: OffsiteReason | null
  offsiteNote: string | null
}

// keep your existing types

export async function loadDashboardData(
  previousSelectedProjectId?: number | null
) {
  const user = await requireSessionUser()
  const profile = (await getUserProfile(user.id)) ?? {
    full_name: null,
    role: null,
  }

  const projectsResult = await supabase
    .from('projects')
    .select('*')
    .order('created_at', { ascending: false })

  if (projectsResult.error) {
    throw new Error(projectsResult.error.message)
  }

  const projects = projectsResult.data || []
  const selectedProjectId =
    previousSelectedProjectId &&
    projects.some((project) => project.id === previousSelectedProjectId)
      ? previousSelectedProjectId
      : projects[0]?.id ?? null

  const { weekStart, weekEnd } = getWorkWeekRange()

  const weeklyResult = await supabase
    .from('time_entries')
    .select('*')
    .eq('user_id', user.id)
    .gte('clock_in_time', weekStart.toISOString())
    .lte('clock_in_time', weekEnd.toISOString())
    .order('clock_in_time', { ascending: false })

  if (weeklyResult.error) {
    throw new Error(weeklyResult.error.message)
  }

  const activeResult = await supabase
    .from('time_entries')
    .select('*')
    .eq('user_id', user.id)
    .is('clock_out_time', null)
    .order('created_at', { ascending: false })
    .limit(1)

  if (activeResult.error) {
    throw new Error(activeResult.error.message)
  }

  const { start, end } = getTodayRange()
  const todayResult = await supabase
    .from('time_entries')
    .select('*')
    .eq('user_id', user.id)
    .gte('clock_in_time', start.toISOString())
    .lte('clock_in_time', end.toISOString())
    .order('clock_in_time', { ascending: false })
    .limit(1)

  if (todayResult.error) {
    throw new Error(todayResult.error.message)
  }

  return {
    profile,
    projects,
    weeklyTimeEntries: weeklyResult.data || [],
    activeEntry: activeResult.data?.[0] || null,
    todayEntry: todayResult.data?.[0] || null,
    selectedProjectId,
  }
}

// The name stamped on a time entry, without letting a dead network block the
// clock-in (2026-12-07). The lookup used to run BEFORE the offline check and
// throw on any error, so with no signal the queue was never reached and the
// worker could not clock in at all. Online: ask, and remember the answer.
// Offline, or the ask fails: the name this phone last saw for them (or null).
async function nameForClockIn(userId: string, online: boolean): Promise<string | null> {
  const key = `clockInName:${userId}`
  if (online) {
    try {
      const name = await getUserFullName(userId)
      if (name) AsyncStorage.setItem(key, name).catch(() => {})
      return name
    } catch { /* fall through to the cached name */ }
  }
  return AsyncStorage.getItem(key).catch(() => null)
}

// Returns { queued: true } when the device is offline and the clock-in
// was stashed in the local sync queue (will replay automatically when
// connectivity returns). Returns { queued: false } when the row hit
// the server immediately. Throws only on non-network errors (RLS
// rejection, validation, etc.) — those can't be fixed by waiting.
export async function clockIn(
  projectId: number,
  location: ClockLocationPayload,
): Promise<{ queued: boolean }> {
  const user = await requireSessionUser()
  const online = await isOnline()
  const userName = await nameForClockIn(user.id, online)

  // The clock_in_time honors the device clock at the moment the worker
  // tapped Clock In, NOT the moment the row reaches the server. That's
  // the whole point of the queue — a worker on a no-signal jobsite
  // clocked in at 7:00am, even if the row syncs at 9:30am when they
  // get to lunch.
  const payload = {
    project_id: projectId,
    user_id: user.id,
    user_name: userName,
    clock_in_time: new Date().toISOString(),
    clock_in_lat: location.lat,
    clock_in_lng: location.lng,
    clock_in_snapshot_url: location.snapshotUrl,
    clock_in_offsite: location.offsite,
    clock_in_offsite_reason: location.offsiteReason,
    clock_in_offsite_note: location.offsiteNote,
  }

  if (!online) {
    await queueClockIn(payload)
    // The id is not known until the row syncs; the reminders look the shift up.
    scheduleShiftReminders(null, payload.clock_in_time)
    return { queued: true }
  }

  const { data: inserted, error } = await supabase.from('time_entries').insert(payload).select('id').single()
  if (error) {
    // Fetch failures from supabase-js surface as { error: { message: '...' } }.
    // If the message looks network-shaped, fall back to the queue rather
    // than failing the user — they'll see the same "queued, will sync"
    // confirmation as the offline path.
    const msg = (error.message || '').toLowerCase()
    if (msg.includes('network') || msg.includes('fetch') || msg.includes('failed to fetch')) {
      await queueClockIn(payload)
      scheduleShiftReminders(null, payload.clock_in_time)
      return { queued: true }
    }
    throw new Error(error.message)
  }
  // From twelve hours on the phone asks "still working?" every hour; at the
  // company cap the office closes the shift. Scheduled now, locally, so it
  // fires with the app closed and no signal.
  scheduleShiftReminders((inserted?.id as number) ?? null, payload.clock_in_time)
  return { queued: false }
}

/**
 * Clock out. Offline-safe the same way clockIn is: with no signal, or when
 * the update fails in a network-shaped way, the clock-out is queued with the
 * moment the worker tapped and replayed when the phone reconnects. The entry
 * id is known here (the shift was opened with signal), which is what the
 * queue could not do for a switch.
 */
export async function clockOut(timeEntryId: number, location: ClockLocationPayload): Promise<{ queued: boolean }> {
  const fields = {
    clock_out_time: new Date().toISOString(),
    clock_out_lat: location.lat,
    clock_out_lng: location.lng,
    clock_out_snapshot_url: location.snapshotUrl,
    clock_out_offsite: location.offsite,
    clock_out_offsite_reason: location.offsiteReason,
    clock_out_offsite_note: location.offsiteNote,
  }

  const online = await isOnline()
  if (!online) {
    await queueClockOut({ time_entry_id: timeEntryId, ...fields })
    cancelShiftReminders()
    return { queued: true }
  }

  const { error } = await supabase.from('time_entries').update(fields).eq('id', timeEntryId)
  if (error) {
    const msg = (error.message || '').toLowerCase()
    if (msg.includes('network') || msg.includes('fetch') || msg.includes('failed to fetch')) {
      await queueClockOut({ time_entry_id: timeEntryId, ...fields })
      cancelShiftReminders()
      return { queued: true }
    }
    throw new Error(error.message)
  }
  cancelShiftReminders()
  return { queued: false }
}

/**
 * Change Job Site — close the open entry and open one on another project at the
 * SAME instant, so the day splits into two contiguous halves with no gap.
 *
 * Both halves carry the same GPS fix and map snapshot: one physical location, one
 * moment. The offsite reason (if the worker isn't at the new site) belongs to the
 * new entry's clock-in — leaving the old site's fence is expected, not an exception.
 *
 * Not queued for offline: a switch is two dependent writes and the second needs the
 * first's row id. Workers with no signal clock out and back in as before.
 */
export async function switchProject(
  currentEntryId: number,
  newProjectId: number,
  location: ClockLocationPayload,
): Promise<{ newEntryId: number }> {
  const user = await requireSessionUser()
  const userName = await getUserFullName(user.id)
  const at = new Date().toISOString()

  const { error: outErr } = await supabase
    .from('time_entries')
    .update({
      clock_out_time: at,
      clock_out_lat: location.lat,
      clock_out_lng: location.lng,
      clock_out_snapshot_url: location.snapshotUrl,
      clock_out_offsite: false,
      clock_out_offsite_reason: null,
      clock_out_offsite_note: null,
    })
    .eq('id', currentEntryId)
  if (outErr) throw new Error(outErr.message)

  const { data: inserted, error: inErr } = await supabase
    .from('time_entries')
    .insert({
      project_id: newProjectId,
      user_id: user.id,
      user_name: userName,
      clock_in_time: at,
      clock_in_lat: location.lat,
      clock_in_lng: location.lng,
      clock_in_snapshot_url: location.snapshotUrl,
      clock_in_offsite: location.offsite,
      clock_in_offsite_reason: location.offsiteReason,
      clock_in_offsite_note: location.offsiteNote,
      switched_from_entry_id: currentEntryId,
    })
    .select('id')
    .single()

  if (inErr) {
    // Re-open the original entry so the worker isn't left clocked out of everything.
    await supabase.from('time_entries')
      .update({ clock_out_time: null, clock_out_lat: null, clock_out_lng: null, clock_out_snapshot_url: null })
      .eq('id', currentEntryId)
    throw new Error(inErr.message)
  }

  await supabase.from('time_entries')
    .update({ switched_to_entry_id: inserted.id })
    .eq('id', currentEntryId)

  // The new shift starts its own clock for the still-working asks.
  scheduleShiftReminders(inserted.id as number, at)
  return { newEntryId: inserted.id as number }
}

export async function logoutAndClockOutIfNeeded(activeEntryId?: number | null) {
  if (activeEntryId) {
    // Best-effort clock-out on logout — no location capture (background, no UI).
    await clockOut(activeEntryId, {
      lat: null, lng: null, snapshotUrl: null,
      offsite: false, offsiteReason: null, offsiteNote: null,
    })
  }

  await signOutLocal()
}

