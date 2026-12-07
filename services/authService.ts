import AsyncStorage from '@react-native-async-storage/async-storage'
import { isAuthRetryableFetchError, type Session, type User } from '@supabase/supabase-js'
import { supabase } from '../lib/supabase'

export type AppProfile = {
  id: string
  full_name: string | null
  role: string | null
}

// Weak signal is not "signed out" (2026-12-07). Once the access token is an
// hour old, supabase.auth.getSession() refreshes it over the network, and when
// that request cannot get out it answers { session: null } with a RETRYABLE
// error — while leaving the saved session untouched in AsyncStorage. Callers
// that read null as "signed out" were sending crews on bad jobsite signal back
// to the sign-in screen, where signing in then failed too. On a retryable
// failure we hand back the saved session; the auto-refresh ticker renews it
// when the network returns. Any other error (revoked, expired refresh token)
// really is signed out — auth-js has already removed the session.
async function storedSession(): Promise<Session | null> {
  try {
    const key = (supabase.auth as unknown as { storageKey?: string }).storageKey
    if (!key) return null
    const raw = await AsyncStorage.getItem(key)
    if (!raw) return null
    const saved = JSON.parse(raw) as Session
    return saved?.user?.id && saved?.refresh_token ? saved : null
  } catch {
    return null
  }
}

export async function getSession() {
  const {
    data: { session },
    error,
  } = await supabase.auth.getSession()

  if (session) return session
  if (error && isAuthRetryableFetchError(error)) return storedSession()
  if (error) {
    throw new Error(error.message)
  }

  return null
}

/**
 * The signed-in user from the session on this phone, or null when nobody is.
 * Use this instead of supabase.auth.getUser() for routing and for "whose rows":
 * getUser() always asks the server, so one dropped request looked like a
 * sign-out. The database still checks every query against the real token.
 */
export async function currentUser(): Promise<User | null> {
  try {
    return (await getSession())?.user ?? null
  } catch {
    return null
  }
}

export async function requireSessionUser() {
  const session = await getSession()

  if (!session?.user) {
    throw new Error('You must be signed in.')
  }

  return session.user
}

/**
 * Keep both names so older and newer files both work.
 */
export async function getProfile(userId: string): Promise<AppProfile | null> {
  const { data, error } = await supabase
    .from('profiles')
    .select('id, full_name, role')
    .eq('id', userId)
    .maybeSingle()

  if (error) {
    throw new Error(error.message)
  }

  return data
}

export async function getUserProfile(userId: string): Promise<AppProfile | null> {
  return getProfile(userId)
}

export async function requireProfile(userId: string): Promise<AppProfile> {
  const profile = await getProfile(userId)

  if (!profile) {
    return {
      id: userId,
      full_name: null,
      role: null,
    }
  }

  return profile
}

export async function getCurrentUserProfile(): Promise<AppProfile> {
  const user = await requireSessionUser()
  return requireProfile(user.id)
}

export async function getCurrentUserFullName(): Promise<string | null> {
  const profile = await getCurrentUserProfile()
  return profile.full_name
}

export async function getUserFullName(userId: string): Promise<string | null> {
  const profile = await getProfile(userId)
  return profile?.full_name ?? null
}

export async function getCurrentUserRole(): Promise<string> {
  const profile = await getCurrentUserProfile()
  return profile.role || 'worker'
}

export async function signOutLocal() {
  const { error } = await supabase.auth.signOut({ scope: 'local' })

  if (error) {
    throw new Error(error.message)
  }
}

/**
 * Optional default export so both named imports and namespace imports work.
 * Example:
 *   import * as authService from '../services/authService'
 */
const authService = {
  getSession,
  requireSessionUser,
  getProfile,
  getUserProfile,
  requireProfile,
  getCurrentUserProfile,
  getCurrentUserFullName,
  getUserFullName,
  getCurrentUserRole,
  signOutLocal,
}

export default authService