// 2026-12-08 (build 9): hold-to-talk dictation, and Spanish → English.
//
// A crew lead who types slowly in English writes three words in a daily report
// and the office learns nothing. Talking is how the field communicates, so the
// note fields get a hold-to-talk button: speak in Spanish or English, and the
// text that lands in the field is English, which is what the office reads.
//
// Both halves run on the phone and cost nothing per use:
//   - speech to text: the phone's own recognizer (Apple Speech / Android
//     SpeechRecognizer) through expo-speech-recognition;
//   - Spanish → English: Google ML Kit's on-device translator. Its language
//     model (~30 MB) downloads once, the first time, and needs signal for that;
//     after it is on the phone, translation works with no signal.
//
// Both are NATIVE modules new in build 9 (runtime 1.4.0), required lazily so a
// missing one turns the button off instead of crashing the screen.

import { Platform } from 'react-native'

type SpeechModule = typeof import('expo-speech-recognition')['ExpoSpeechRecognitionModule']

function speech(): SpeechModule | null {
  if (Platform.OS === 'web') return null
  try {
    return (require('expo-speech-recognition') as typeof import('expo-speech-recognition')).ExpoSpeechRecognitionModule
  } catch {
    return null
  }
}

export function voiceSupported(): boolean {
  const m = speech()
  if (!m) return false
  try {
    return m.isRecognitionAvailable()
  } catch {
    return false
  }
}

export type VoiceSession = {
  /** Stop listening; resolves with everything heard (may be ''). */
  stop: () => Promise<string>
  cancel: () => void
}

/**
 * Start listening. `onPartial` gets the running transcript for display.
 * Rejects when the microphone or speech permission was refused.
 */
export async function startListening(lang: 'en' | 'es', onPartial: (text: string) => void, offline: boolean): Promise<VoiceSession> {
  const m = speech()
  if (!m) throw new Error('unavailable')
  const perm = await m.requestPermissionsAsync()
  if (!perm.granted) throw new Error('permission')

  // Results arrive as segments; a final one is complete, a later interim one
  // replaces the earlier interim. Keep the finals and the latest interim.
  let finals: string[] = []
  let interim = ''
  let ended = false
  let endWaiters: (() => void)[] = []
  const text = () => [...finals, interim].filter(Boolean).join(' ').trim()

  const subs = [
    m.addListener('result', (e: any) => {
      const t = String(e?.results?.[0]?.transcript || '').trim()
      if (e?.isFinal) { if (t) finals.push(t); interim = '' } else interim = t
      onPartial(text())
    }),
    m.addListener('end', () => {
      ended = true
      endWaiters.forEach((w) => w()); endWaiters = []
    }),
    m.addListener('error', () => {
      ended = true
      endWaiters.forEach((w) => w()); endWaiters = []
    }),
  ]
  const cleanup = () => subs.forEach((s: any) => s?.remove?.())

  m.start({
    lang: lang === 'es' ? 'es-US' : 'en-US',
    interimResults: true,
    continuous: true,
    addsPunctuation: true,
    // With no signal, only the phone's own model can listen.
    requiresOnDeviceRecognition: offline,
  })

  return {
    stop: async () => {
      try { m.stop() } catch { /* already stopped */ }
      // iOS delivers the final text only after stop; wait for "end" (max 4 s).
      if (!ended) {
        await new Promise<void>((resolve) => {
          endWaiters.push(resolve)
          setTimeout(resolve, 4000)
        })
      }
      cleanup()
      return text()
    },
    cancel: () => {
      try { m.abort() } catch { /* ignore */ }
      cleanup()
    },
  }
}

/**
 * Spanish → English on the phone. Resolves null when it cannot (no model yet
 * and no signal to fetch it, or a build without the module); the caller then
 * keeps the Spanish rather than losing what was said.
 */
export async function spanishToEnglish(text: string): Promise<string | null> {
  if (!text.trim() || Platform.OS === 'web') return null
  try {
    const mod = require('@react-native-ml-kit/translate-text') as typeof import('@react-native-ml-kit/translate-text')
    const out = await mod.default.translate({
      text,
      sourceLanguage: mod.TranslateLanguage.SPANISH,
      targetLanguage: mod.TranslateLanguage.ENGLISH,
      downloadModelIfNeeded: true,
    })
    const s = typeof out === 'string' ? out : String((out as any)?.text ?? '')
    return s.trim() || null
  } catch {
    return null
  }
}
