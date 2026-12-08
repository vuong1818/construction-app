// 2026-12-08: a last-known copy of a screen's list, so it can open with no
// signal (Material Requests, RFIs). The server is still the source of truth:
// a screen reads this only when it cannot reach the server, and says so.
//
// Keys are per signed-in person and per job, so one worker never sees another's
// copy on a shared phone.

import AsyncStorage from '@react-native-async-storage/async-storage'

export type ScreenCache<T> = { data: T; saved_at: string }

const key = (screen: string, uid: string, projectId: number) => `screenCache:v1:${screen}:${uid}:${projectId}`

export function saveScreenCache<T>(screen: string, uid: string, projectId: number, data: T): void {
  AsyncStorage.setItem(key(screen, uid, projectId), JSON.stringify({ data, saved_at: new Date().toISOString() })).catch(() => {})
}

export async function readScreenCache<T>(screen: string, uid: string, projectId: number): Promise<ScreenCache<T> | null> {
  try {
    const raw = await AsyncStorage.getItem(key(screen, uid, projectId))
    return raw ? (JSON.parse(raw) as ScreenCache<T>) : null
  } catch {
    return null
  }
}
