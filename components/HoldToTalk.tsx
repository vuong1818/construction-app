// 2026-12-08 (build 9): the hold-to-talk button under a note field.
//
// Hold, speak, let go: the words are added to the field. A worker using the
// app in Spanish speaks Spanish and the field gets English (lib/voice.ts), with
// what they said shown underneath so they can see it was heard right. If the
// translation is not possible right now, the Spanish goes in instead — never
// nothing.
//
// Renders nothing on a build without the native modules.

import { Ionicons } from '@expo/vector-icons'
import * as Haptics from 'expo-haptics'
import { useRef, useState } from 'react'
import { ActivityIndicator, Alert, Pressable, Text, View } from 'react-native'
import { useLanguage } from '../lib/i18n'
import { isOnline } from '../lib/syncQueue'
import { COLORS } from '../lib/theme'
import { spanishToEnglish, startListening, voiceSupported, type VoiceSession } from '../lib/voice'

export function HoldToTalk({ onText }: { onText: (text: string) => void }) {
  const { t, language } = useLanguage()
  const [supported] = useState(() => voiceSupported())
  const [listening, setListening] = useState(false)
  const [working, setWorking] = useState(false)
  const [heard, setHeard] = useState('')
  const [note, setNote] = useState('')
  const session = useRef<VoiceSession | null>(null)
  const released = useRef(false)

  if (!supported) return null
  const lang: 'en' | 'es' = language === 'es' ? 'es' : 'en'

  async function begin() {
    released.current = false
    setHeard(''); setNote('')
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium).catch(() => {})
    try {
      const s = await startListening(lang, setHeard, !(await isOnline()))
      session.current = s
      setListening(true)
      // Let go before the microphone was even ready.
      if (released.current) await end()
    } catch (e: any) {
      setListening(false)
      Alert.alert(t('holdToTalk'), e?.message === 'permission' ? t('voiceNeedPermission') : t('voiceUnavailable'))
    }
  }

  async function end() {
    released.current = true
    const s = session.current
    if (!s) return
    session.current = null
    setListening(false)
    setWorking(true)
    try {
      const said = await s.stop()
      if (!said) { setNote(t('voiceNothingHeard')); return }
      if (lang === 'es') {
        const english = await spanishToEnglish(said)
        if (english) {
          onText(english)
          setHeard(said)
          setNote(t('voiceAddedInEnglish'))
        } else {
          onText(said)
          setHeard('')
          setNote(t('voiceKeptSpanish'))
        }
      } else {
        onText(said)
        setHeard('')
      }
    } finally {
      setWorking(false)
    }
  }

  return (
    <View style={{ marginTop: 8 }}>
      <Pressable
        onPressIn={begin}
        onPressOut={end}
        disabled={working}
        accessibilityRole="button"
        accessibilityLabel={t('holdToTalk')}
        style={{
          flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 8,
          paddingVertical: 12, borderRadius: 14,
          backgroundColor: listening ? COLORS.red : COLORS.navySoft,
          borderWidth: 1, borderColor: listening ? COLORS.red : COLORS.border,
        }}
      >
        {working
          ? <ActivityIndicator color={COLORS.navy} />
          : <Ionicons name={listening ? 'mic' : 'mic-outline'} size={22} color={listening ? COLORS.white : COLORS.navy} />}
        <Text style={{ color: listening ? COLORS.white : COLORS.navy, fontWeight: '800', fontSize: 15 }}>
          {listening ? t('voiceListening') : working ? t('voiceWorking') : t('holdToTalk')}
        </Text>
      </Pressable>
      {heard ? (
        <Text style={{ color: COLORS.subtext, fontSize: 13, marginTop: 6, fontStyle: 'italic' }} numberOfLines={4}>
          “{heard}”
        </Text>
      ) : null}
      {note ? <Text style={{ color: COLORS.navy, fontSize: 13, marginTop: 4, fontWeight: '600' }}>{note}</Text> : null}
    </View>
  )
}
