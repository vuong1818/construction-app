// Multi-language framework for the construction app.
//
// ## Adding a new language (e.g. Vietnamese)
//   1. Create lib/locales/vi.ts that exports a default object satisfying
//        Record<TranslationKey, string>
//      (TypeScript will tell you exactly which keys are missing.)
//   2. Append { code: 'vi', label: 'Vietnamese', nativeLabel: 'Tiếng Việt' }
//      to LANGUAGES below and import it into LOCALES.
//   3. Done — the picker UI is data-driven from LANGUAGES, no other changes.
//
// Translations live in lib/locales/<code>.ts. en.ts is the source of truth
// and defines TranslationKey. Other locales are typed against it so missing
// keys produce a TypeScript error at build time.

import AsyncStorage from '@react-native-async-storage/async-storage'
import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react'
import en, { type TranslationKey } from './locales/en'
import es from './locales/es'
import { supabase } from './supabase'

// ── Registry ────────────────────────────────────────────────────────────────
// Order in this array controls the picker order.
export const LANGUAGES = [
  { code: 'en', label: 'English', nativeLabel: 'English' },
  { code: 'es', label: 'Spanish', nativeLabel: 'Español' },
] as const

export type LanguageCode = (typeof LANGUAGES)[number]['code']

// LOCALES is keyed by code so translate() doesn't need a switch.
const LOCALES: Record<LanguageCode, Record<TranslationKey, string>> = {
  en,
  es,
}

const STORAGE_KEY = 'app_language'

function isSupported(code: string | null | undefined): code is LanguageCode {
  return !!code && LANGUAGES.some(l => l.code === code)
}

// Replace {placeholders} in the template with values from `vars`.
function interpolate(template: string, vars?: Record<string, string | number>): string {
  if (!vars) return template
  return template.replace(/\{(\w+)\}/g, (_, key) => {
    const v = vars[key]
    return v == null ? '' : String(v)
  })
}

// Pure resolver — exported so non-React contexts (services, PDF generators)
// can also translate when given a language code.
export function translate(language: LanguageCode, key: TranslationKey, vars?: Record<string, string | number>): string {
  const fromLang = LOCALES[language]?.[key]
  const fromEn   = LOCALES.en[key]
  const raw      = fromLang ?? fromEn ?? key
  return interpolate(raw, vars)
}

// ── The server's copy of the choice (2026-12-08) ───────────────────────────
// Push notifications are written on the server, which can only send Spanish
// if it knows this person reads Spanish (profiles.language, migration
// 20261208000200_spanish_notifications). The phone is the source of truth;
// this tells the server whenever the choice changes, and once per app start
// per signed-in person — so the server follows the phone used last.
//
// Fire and forget: offline, signed out, or a server without the RPC yet all
// just mean "try again next time". A failure clears the mark so the next
// sign-in or app start retries; nothing waits on it and nothing is shown.
let syncedKey: string | null = null

function pushLanguageToServer(userId: string, code: LanguageCode) {
  const key = `${userId}:${code}`
  if (syncedKey === key) return
  syncedKey = key // set first, so INITIAL_SESSION and SIGNED_IN do not both call
  supabase.rpc('set_my_language', { p_lang: code }).then(
    ({ error }) => { if (error && syncedKey === key) syncedKey = null },
    () => { if (syncedKey === key) syncedKey = null },
  )
}

async function syncLanguageToServer(code?: LanguageCode) {
  try {
    const { data } = await supabase.auth.getSession()
    const uid = data.session?.user?.id
    if (!uid) return
    pushLanguageToServer(uid, code ?? (await getSavedLanguage()))
  } catch { /* never matters enough to surface */ }
}

// ── React context ───────────────────────────────────────────────────────────
type Ctx = {
  language: LanguageCode
  setLanguage: (code: LanguageCode) => Promise<void>
  t: (key: TranslationKey, vars?: Record<string, string | number>) => string
  ready: boolean
}

const LanguageContext = createContext<Ctx>({
  language: 'en',
  setLanguage: async () => {},
  t: (key) => translate('en', key),
  ready: false,
})

export function LanguageProvider({ children }: { children: ReactNode }) {
  const [language, setLang] = useState<LanguageCode>('en')
  const [ready, setReady]   = useState(false)

  useEffect(() => {
    (async () => {
      try {
        const saved = await AsyncStorage.getItem(STORAGE_KEY)
        if (isSupported(saved)) setLang(saved)
      } finally {
        setReady(true)
      }
    })()
  }, [])

  // Once per app start (INITIAL_SESSION) and per sign-in (SIGNED_IN). Token
  // refreshes are ignored. Deferred out of the callback: supabase-js holds its
  // auth lock while listeners run, and an RPC from inside one can deadlock.
  useEffect(() => {
    const { data: { subscription } } = supabase.auth.onAuthStateChange((event, session) => {
      if (event === 'SIGNED_OUT') { syncedKey = null; return }
      if ((event === 'INITIAL_SESSION' || event === 'SIGNED_IN') && session?.user?.id) {
        const uid = session.user.id
        setTimeout(() => { getSavedLanguage().then(code => pushLanguageToServer(uid, code), () => {}) }, 0)
      }
    })
    return () => subscription.unsubscribe()
  }, [])

  const setLanguage = useCallback(async (code: LanguageCode) => {
    setLang(code)
    try { await AsyncStorage.setItem(STORAGE_KEY, code) } catch { /* ignore */ }
    void syncLanguageToServer(code)
  }, [])

  const t = useCallback(
    (key: TranslationKey, vars?: Record<string, string | number>) => translate(language, key, vars),
    [language],
  )

  const value = useMemo<Ctx>(() => ({ language, setLanguage, t, ready }), [language, setLanguage, t, ready])
  return <LanguageContext.Provider value={value}>{children}</LanguageContext.Provider>
}

export function useLanguage() {
  return useContext(LanguageContext)
}

/** The saved language, for code that runs outside React (scheduled notifications). */
export async function getSavedLanguage(): Promise<LanguageCode> {
  try {
    const saved = await AsyncStorage.getItem(STORAGE_KEY)
    if (isSupported(saved)) return saved
  } catch { /* fall through */ }
  return 'en'
}

// ── Backwards compatibility ────────────────────────────────────────────────
// The original lib/i18n.ts exported `t(language, key)` and `Language`. Keep
// those exports here so existing call sites keep compiling while we migrate
// screens to useLanguage(). New code should prefer useLanguage().t(key).

/** @deprecated use LanguageCode */
export type Language = LanguageCode

/** @deprecated use useLanguage().t(key) */
export function t(language: LanguageCode, key: TranslationKey, vars?: Record<string, string | number>): string {
  return translate(language, key, vars)
}

export type { TranslationKey }
