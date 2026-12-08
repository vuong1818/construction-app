// 2026-12-08 (build 9): job-site reminders.
//
// The most common timesheet fix is a clock-in that never happened: the worker
// got to the job, got busy, and remembered at lunch. The second is the
// clock-out at home that night. The phone knows when it arrives at a job and
// when it leaves one, so it can ask at the right moment:
//
//   arrive at a job, not clocked in     → "You're at <job>. Clock in?"
//   arrive at a job, clocked in to ANOTHER → "Change job site to <job>?"
//   leave the job you are clocked in to  → "You left <job>. Clock out?"
//
// Reminders only. Nothing is clocked in or out by this file; the tap opens
// Home, where the big button does it with the usual location check.
//
// OPT-IN, off by default (Profile → Job-site reminders). It needs "Always"
// location, which iOS asks for in two steps and Android sends to Settings for.
// The OS does the watching (region monitoring): no GPS runs in the background
// and nothing about where the worker goes is sent anywhere — the app only
// hears "entered / left job N", and only for the jobs below.
//
// iOS watches at most 20 regions per app, so the 20 jobs nearest to where the
// phone last was are registered, refreshed every time Home loads.
//
// expo-task-manager is a native module new in build 9 (runtime 1.4.0): it is
// required lazily and every entry point fails quietly without it.

import AsyncStorage from '@react-native-async-storage/async-storage'
import * as Location from 'expo-location'
import * as Notifications from 'expo-notifications'
import { Platform } from 'react-native'
import { t, type LanguageCode } from './i18n'

export const GEOFENCE_TASK = 'siteofficeiq-job-geofence'
const STATE_KEY = 'geofenceReminders:v1'
const MAX_REGIONS = 20
const MIN_RADIUS = 150    // smaller than this and GPS drift fires false exits
const MAX_RADIUS = 805    // 0.5 mi, the clock-in geofence's own default
const DAY_START_HOUR = 5  // no "clock in?" for driving past a job at night
const DAY_END_HOUR = 19

export type GeofenceProject = {
  id: number
  name: string
  latitude?: number | null
  longitude?: number | null
  geofence_radius_meters?: number | null
}

type State = {
  enabled: boolean
  userId: string | null
  language: LanguageCode
  /** Job names by id, for the notification text. */
  names: Record<string, string>
  /** Every active job with a pin, as Home last loaded them. */
  projects: GeofenceProject[]
  clockedInProjectId: number | null
  clockedInEntryId: number | null
  /** "Clock in?" already asked: project id → local date. */
  askedIn: Record<string, string>
  /** "Clock out?" / "change job?" already asked, per shift. */
  askedOutEntry: number | null
  askedSwitch: string | null
}

const EMPTY: State = {
  enabled: false, userId: null, language: 'en', names: {}, projects: [],
  clockedInProjectId: null, clockedInEntryId: null,
  askedIn: {}, askedOutEntry: null, askedSwitch: null,
}

async function readState(): Promise<State> {
  try {
    const raw = await AsyncStorage.getItem(STATE_KEY)
    return raw ? { ...EMPTY, ...JSON.parse(raw) } : { ...EMPTY }
  } catch {
    return { ...EMPTY }
  }
}

async function writeState(patch: Partial<State>): Promise<State> {
  const next = { ...(await readState()), ...patch }
  await AsyncStorage.setItem(STATE_KEY, JSON.stringify(next)).catch(() => {})
  return next
}

function taskManager(): typeof import('expo-task-manager') | null {
  try {
    return require('expo-task-manager') as typeof import('expo-task-manager')
  } catch {
    return null
  }
}

function localDate(d = new Date()): string {
  const p = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
}

async function notify(title: string, body: string): Promise<void> {
  await Notifications.scheduleNotificationAsync({
    // No project_id: the tap opens Home, where the clock button is.
    content: { title, body, data: { kind: 'geofence_reminder' } },
    trigger: null,
  }).catch(() => {})
}

// ── The background task ─────────────────────────────────────────────────────
// Must be defined when the JS bundle loads, including the headless start iOS
// and Android do to deliver a region event, so app/_layout.tsx imports this
// file at the top.
async function onRegionEvent(eventType: number, regionId: string | undefined): Promise<void> {
  if (!regionId) return
  const s = await readState()
  if (!s.enabled) return
  const id = Number(regionId)
  const name = s.names[regionId] || '—'
  const lang = s.language

  if (eventType === Location.GeofencingEventType.Enter) {
    if (s.clockedInProjectId == null) {
      const hour = new Date().getHours()
      if (hour < DAY_START_HOUR || hour >= DAY_END_HOUR) return
      const today = localDate()
      if (s.askedIn[regionId] === today) return
      await writeState({ askedIn: { ...s.askedIn, [regionId]: today } })
      await notify(t(lang, 'geofenceArriveTitle'), t(lang, 'geofenceArriveBody', { project: name }))
    } else if (s.clockedInProjectId !== id) {
      const key = `${s.clockedInEntryId}:${id}`
      if (s.askedSwitch === key) return
      await writeState({ askedSwitch: key })
      await notify(t(lang, 'geofenceSwitchTitle'), t(lang, 'geofenceSwitchBody', { project: name }))
    }
  } else if (eventType === Location.GeofencingEventType.Exit) {
    if (s.clockedInProjectId !== id || s.clockedInEntryId == null) return
    if (s.askedOutEntry === s.clockedInEntryId) return
    await writeState({ askedOutEntry: s.clockedInEntryId })
    await notify(t(lang, 'geofenceLeaveTitle'), t(lang, 'geofenceLeaveBody', { project: name }))
  }
}

const TM = taskManager()
if (TM && Platform.OS !== 'web') {
  try {
    TM.defineTask(GEOFENCE_TASK, async ({ data, error }: any) => {
      if (error || !data) return
      try {
        await onRegionEvent(data.eventType, data.region?.identifier)
      } catch {
        /* a reminder is never worth a crash */
      }
    })
  } catch {
    /* defined twice on a fast refresh — harmless */
  }
}

// ── Called by the app ───────────────────────────────────────────────────────
export function geofenceSupported(): boolean {
  return Platform.OS !== 'web' && !!TM
}

export async function geofenceEnabled(): Promise<boolean> {
  return (await readState()).enabled
}

/**
 * Turn reminders on: asks for location "Always". Resolves 'denied' when the
 * worker did not allow it (the switch then stays off), 'unavailable' on a
 * build without the native module.
 */
export async function enableGeofenceReminders(): Promise<'ok' | 'denied' | 'unavailable'> {
  if (!geofenceSupported()) return 'unavailable'
  const fg = await Location.requestForegroundPermissionsAsync()
  if (fg.status !== 'granted') return 'denied'
  const bg = await Location.requestBackgroundPermissionsAsync()
  if (bg.status !== 'granted') return 'denied'
  const s = await writeState({ enabled: true })
  await register(s)
  return 'ok'
}

export async function disableGeofenceReminders(): Promise<void> {
  await writeState({ enabled: false })
  try {
    if (await Location.hasStartedGeofencingAsync(GEOFENCE_TASK)) await Location.stopGeofencingAsync(GEOFENCE_TASK)
  } catch {
    /* not running */
  }
}

/** Home calls this on every change of the shift, so the task knows the state. */
export async function setGeofenceClockState(entry: { id: number; project_id: number | null } | null): Promise<void> {
  const s = await readState()
  const projectId = entry?.project_id ?? null
  const entryId = entry?.id ?? null
  if (s.clockedInProjectId === projectId && s.clockedInEntryId === entryId) return
  await writeState({ clockedInProjectId: projectId, clockedInEntryId: entryId })
}

function metersBetween(aLat: number, aLng: number, bLat: number, bLng: number): number {
  const R = 6371000
  const toRad = (d: number) => (d * Math.PI) / 180
  const dLat = toRad(bLat - aLat)
  const dLng = toRad(bLng - aLng)
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(aLat)) * Math.cos(toRad(bLat)) * Math.sin(dLng / 2) ** 2
  return 2 * R * Math.asin(Math.sqrt(h))
}

/** Watch the 20 jobs nearest to where the phone last was. */
async function register(s: State): Promise<void> {
  if (!s.enabled || !geofenceSupported()) return
  const bg = await Location.getBackgroundPermissionsAsync()
  if (bg.status !== 'granted') {
    // Taken away in Settings: the switch goes back to off and says so.
    await disableGeofenceReminders()
    return
  }
  const withPin = s.projects.filter(
    (p) => typeof p.latitude === 'number' && typeof p.longitude === 'number',
  ) as (GeofenceProject & { latitude: number; longitude: number })[]
  const here = await Location.getLastKnownPositionAsync().catch(() => null)
  const dist = (p: { latitude: number; longitude: number }) =>
    here ? metersBetween(here.coords.latitude, here.coords.longitude, p.latitude, p.longitude) : 0
  const chosen = [...withPin].sort((a, b) => dist(a) - dist(b)).slice(0, MAX_REGIONS)

  await writeState({ names: Object.fromEntries(chosen.map((p) => [String(p.id), p.name])) })
  if (!chosen.length) {
    if (await Location.hasStartedGeofencingAsync(GEOFENCE_TASK).catch(() => false)) {
      await Location.stopGeofencingAsync(GEOFENCE_TASK).catch(() => {})
    }
    return
  }
  await Location.startGeofencingAsync(GEOFENCE_TASK, chosen.map((p) => ({
    identifier: String(p.id),
    latitude: p.latitude,
    longitude: p.longitude,
    radius: Math.min(MAX_RADIUS, Math.max(MIN_RADIUS, p.geofence_radius_meters ?? MAX_RADIUS)),
    notifyOnEnter: true,
    notifyOnExit: true,
  })))
}

/**
 * Home calls this after every load with signal: remembers the jobs and, when
 * reminders are on, re-registers the nearest ones. Never throws.
 */
export async function syncGeofences(userId: string, language: LanguageCode, projects: GeofenceProject[]): Promise<void> {
  try {
    const prev = await readState()
    // A different person signed in on this phone: never carry the last one's
    // reminders over.
    if (prev.userId && prev.userId !== userId) {
      await disableGeofenceReminders()
      await AsyncStorage.setItem(STATE_KEY, JSON.stringify({ ...EMPTY, userId })).catch(() => {})
    }
    const s = await writeState({
      userId, language,
      projects: projects.map((p) => ({
        id: p.id, name: p.name, latitude: p.latitude ?? null, longitude: p.longitude ?? null,
        geofence_radius_meters: p.geofence_radius_meters ?? null,
      })),
    })
    await register(s)
  } catch {
    /* reminders are a convenience; never block Home */
  }
}

/** Sign-out: stop watching and forget this person. */
export async function resetGeofenceReminders(): Promise<void> {
  await disableGeofenceReminders()
  await AsyncStorage.removeItem(STATE_KEY).catch(() => {})
}
