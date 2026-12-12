import { Alert, Linking } from 'react-native'
import { WEB_BASE } from './config'
import type { TranslationKey } from './locales/en'
import { supabase } from './supabase'

// The company's account is on hold: payments stopped and the 5-day grace window
// is over, or the subscription ended. (2026-12-12)
//
// account_hold() in the database decides, for this app and the web portal.
//   * Somebody clocking in is told the account is on hold and to contact the
//     account owner. Nothing is clocked in.
//   * The owner and general managers get a RENEW pop-up when they sign in or
//     open the app. RENEW opens checkout for ONE month, however long the hold
//     was; the server voids what went unpaid before it.
//
// No signal means we don't know, and "don't know" never blocks a clock-in: the
// offline queue has to keep working on a site with no bars.
export type AccountHold = { on_hold: boolean; open_shift: boolean; can_renew: boolean }
type T = (key: TranslationKey) => string

let last: AccountHold | null = null
let alertOpen = false
let renewalOpened = false

/** Null when we could not find out. Gives up after 5 seconds on a weak signal. */
export async function fetchAccountHold(): Promise<AccountHold | null> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const ask = supabase.rpc('account_hold').then(({ data, error }) => (error ? null : (data as AccountHold | null)))
    const giveUp = new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), 5000) })
    const hold = await Promise.race([ask, giveUp])
    if (hold) last = hold
    return hold
  } catch { return null } finally { clearTimeout(timer) }
}

export function forgetAccountHold() { last = null }

/** Did checkout open since the last call? The gate then waits for the payment. */
export function takeRenewalOpened() { const was = renewalOpened; renewalOpened = false; return was }

export async function openRenewal(t: T) {
  try {
    const { data: { session } } = await supabase.auth.getSession()
    const res = await fetch(`${WEB_BASE}/api/billing/checkout`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${session?.access_token || ''}` },
      body: JSON.stringify({ from: 'app' }),
    })
    const json = await res.json().catch(() => ({}))
    if (!res.ok || !json?.url) throw new Error(json?.error || t('somethingWrong'))
    renewalOpened = true
    await Linking.openURL(json.url)
  } catch (e: any) {
    renewalOpened = false
    Alert.alert(t('error'), e?.message || t('somethingWrong'))
  }
}

export function showHoldAlert(t: T, hold: AccountHold) {
  if (alertOpen) return
  alertOpen = true
  const close = () => { alertOpen = false }
  if (hold.can_renew) {
    Alert.alert(t('accountHoldTitle'), t('accountHoldRenewMessage'), [
      { text: t('accountHoldNotNow'), style: 'cancel', onPress: close },
      { text: t('accountHoldRenew'), onPress: () => { close(); openRenewal(t) } },
    ], { cancelable: false })
  } else {
    Alert.alert(t('accountHoldTitle'), t('accountHoldContact'), [{ text: 'OK', onPress: close }], { cancelable: false })
  }
}

/** Call before any clock-in. True = on hold, and the person has been told.
 *  closeSheet: an open sheet to close first. On iOS an alert shown over a closing
 *  Modal is taken down with it, so the alert waits for the sheet to be gone. */
export async function clockInBlockedByHold(t: T, closeSheet?: () => void): Promise<boolean> {
  const hold = await fetchAccountHold()
  if (!hold?.on_hold) return false
  if (closeSheet) { closeSheet(); await new Promise((r) => setTimeout(r, 600)) }
  showHoldAlert(t, hold)
  return true
}

/** Was the account on hold when last asked? Instant, for before a screen opens. */
export function wasOnHold() { return !!last?.on_hold }
