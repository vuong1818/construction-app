import { MaterialCommunityIcons } from '@expo/vector-icons'
import { router, usePathname } from 'expo-router'
import { useCallback, useEffect, useState } from 'react'
import { AppState, ScrollView, Text, View } from 'react-native'
import { SafeAreaView } from 'react-native-safe-area-context'
import { useLanguage } from '../lib/i18n'
import { supabase } from '../lib/supabase'
import { COLORS } from '../lib/theme'
import { Button } from './ui'

// The company's account is on hold: payments stopped and the grace window is
// over, or the subscription ended. (2026-12-12)
//
// The web portal has always stopped managers at its billing page; this app never
// asked, so a company could stop paying and its crews would carry on for months.
// account_hold() in the database decides, for both apps.
//
// What it deliberately does NOT do:
//   * Delete or sign out anything. It is a cover over the screens, not a
//     replacement for them, so work saved offline keeps syncing underneath and
//     renewing puts everybody back where they were.
//   * Trap somebody on the clock. With an open shift the app works normally until
//     they clock out.
//   * Lock on a failed read. No signal means we don't know, and "don't know"
//     never keeps a crew out.
//   * Cover the Me tab: signing out, the password and account deletion stay
//     reachable. (App Store rules require the last one.)
const ALWAYS_OPEN = ['/', '/sign-in', '/profile', '/change-password']
const RECHECK_MS = 5 * 60 * 1000

export default function AccountHoldGate() {
  const { t } = useLanguage()
  const pathname = usePathname()
  const [held, setHeld] = useState(false)
  const [checking, setChecking] = useState(false)

  const check = useCallback(async () => {
    const { data: { session } } = await supabase.auth.getSession()
    if (!session) { setHeld(false); return }
    const { data, error } = await supabase.rpc('account_hold')
    if (error || !data) return
    const hold = data as { on_hold: boolean; open_shift: boolean }
    setHeld(hold.on_hold && !hold.open_shift)
  }, [])

  useEffect(() => {
    const run = () => { check().catch(() => {}) }
    run()
    const timer = setInterval(run, RECHECK_MS)
    const app = AppState.addEventListener('change', (s) => { if (s === 'active') run() })
    // Deferred: calling Supabase inside its own auth callback can deadlock.
    const { data: { subscription } } = supabase.auth.onAuthStateChange((event) => {
      if (event === 'SIGNED_IN' || event === 'SIGNED_OUT') setTimeout(run, 0)
    })
    return () => { clearInterval(timer); app.remove(); subscription.unsubscribe() }
  }, [check])

  if (!held || ALWAYS_OPEN.includes(pathname)) return null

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
            {t('accountHoldContact')}
          </Text>
          <Button
            label={t('accountHoldCheck')}
            busy={checking}
            onPress={async () => { setChecking(true); try { await check() } finally { setChecking(false) } }}
          />
          <Button tone="ghost" label={t('accountHoldMe')} onPress={() => router.navigate('/(tabs)/profile')} style={{ marginTop: 12 }} />
        </ScrollView>
      </SafeAreaView>
    </View>
  )
}
