import { MaterialCommunityIcons } from '@expo/vector-icons'
import { router, usePathname } from 'expo-router'
import { useCallback, useEffect, useState } from 'react'
import { Alert, AppState, ScrollView, Text, View } from 'react-native'
import { SafeAreaView } from 'react-native-safe-area-context'
import { fetchAccountHold, forgetAccountHold, openRenewal, showHoldAlert, takeRenewalOpened, type AccountHold } from '../lib/accountHold'
import { useLanguage } from '../lib/i18n'
import { supabase } from '../lib/supabase'
import { COLORS } from '../lib/theme'
import { Button } from './ui'

// What a company on hold sees. (2026-12-12) See lib/accountHold.ts for the rule.
//
//   * Owner / general manager: the RENEW pop-up at sign-in and each time the app
//     is opened.
//   * Home stays open to everybody, so a worker who taps Clock In gets the
//     pop-up there, and anybody already on the clock can clock out.
//   * Every other screen is covered by a notice. A cover, not a replacement:
//     work saved offline keeps syncing underneath. With an open shift nothing is
//     covered until they clock out.
//   * The Me tab stays open: signing out, the password and account deletion.
//     (App Store rules require the last one.)
const ALWAYS_OPEN = ['/', '/sign-in', '/profile', '/change-password']
const RECHECK_MS = 5 * 60 * 1000
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

export default function AccountHoldGate() {
  const { t } = useLanguage()
  const pathname = usePathname()
  const [hold, setHold] = useState<AccountHold | null>(null)
  const [busy, setBusy] = useState(false)

  const check = useCallback(async () => {
    const { data: { session } } = await supabase.auth.getSession()
    if (!session) { forgetAccountHold(); setHold(null); return null }
    const now = await fetchAccountHold()
    if (now) setHold(now) // a failed read changes nothing
    return now
  }, [])

  // Sign-in and app open: the people who can renew are asked to.
  const checkAndAsk = useCallback(async () => {
    if (takeRenewalOpened()) {
      // Back from checkout. The payment takes a few seconds to reach us.
      for (let i = 0; i < 6; i++) {
        const now = await check()
        if (now && !now.on_hold) { Alert.alert(t('accountHoldLiftedTitle'), t('accountHoldLiftedMessage')); return }
        await wait(3000)
      }
      return
    }
    const now = await check()
    if (now?.on_hold && now.can_renew) showHoldAlert(t, now)
  }, [check, t])

  useEffect(() => {
    const ask = () => { checkAndAsk().catch(() => {}) }
    ask()
    const timer = setInterval(() => { check().catch(() => {}) }, RECHECK_MS)
    const app = AppState.addEventListener('change', (s) => { if (s === 'active') ask() })
    // Deferred: calling Supabase inside its own auth callback can deadlock.
    const { data: { subscription } } = supabase.auth.onAuthStateChange((event) => {
      if (event === 'SIGNED_IN' || event === 'SIGNED_OUT') setTimeout(ask, 0)
    })
    return () => { clearInterval(timer); app.remove(); subscription.unsubscribe() }
  }, [check, checkAndAsk])

  if (!hold?.on_hold || hold.open_shift || ALWAYS_OPEN.includes(pathname)) return null

  return (
    <View style={{ position: 'absolute', top: 0, right: 0, bottom: 0, left: 0, zIndex: 100, elevation: 100, backgroundColor: COLORS.background }}>
      <SafeAreaView style={{ flex: 1 }}>
        <ScrollView contentContainerStyle={{ flexGrow: 1, justifyContent: 'center', padding: 24 }}>
          <MaterialCommunityIcons name="pause-circle-outline" size={64} color={COLORS.navy} style={{ alignSelf: 'center' }} />
          <Text accessibilityRole="header" style={{ color: COLORS.navy, fontSize: 24, fontWeight: '800', textAlign: 'center', marginTop: 16 }}>
            {t('accountHoldTitle')}
          </Text>
          <Text style={{ color: COLORS.text, fontSize: 16, lineHeight: 24, textAlign: 'center', marginTop: 12 }}>
            {t('accountHoldSafe')}
          </Text>
          <Text style={{ color: COLORS.subtext, fontSize: 16, lineHeight: 24, textAlign: 'center', marginTop: 12, marginBottom: 28 }}>
            {t(hold.can_renew ? 'accountHoldRenewMessage' : 'accountHoldContact')}
          </Text>
          <Button
            label={t(hold.can_renew ? 'accountHoldRenew' : 'accountHoldCheck')}
            busy={busy}
            onPress={async () => {
              setBusy(true)
              try { if (hold.can_renew) await openRenewal(t); else await check() } finally { setBusy(false) }
            }}
          />
          <Button tone="ghost" label={t('home')} onPress={() => router.navigate('/(tabs)')} style={{ marginTop: 12 }} />
        </ScrollView>
      </SafeAreaView>
    </View>
  )
}
