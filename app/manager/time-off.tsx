// Time off, answered on the phone. (2026-12-08)
//
// A worker's request reached the manager as an email that said "approve it on
// the dashboard", so a manager on a jobsite could not answer it until they got
// back to a desk. This is the web's ManagerTimeOff card (components/
// ManagerTimeOff.js on the today board) for the phone: the same table, the
// same rows (upcoming - end_date today or later), the same answer - a plain
// update of time_off_requests.status to 'approved' or 'denied'.
//
// Who: managers (isManagerRole), as on the web, where the card is shown only on
// the unscoped board, and as RLS requires (time_off_update allows is_manager).
// A supervisor does not see it. Who answered and when is stamped by a database
// trigger (migration 20261208000001), so neither client writes its own name.
//
// A denial can carry a short note, which the worker sees on Request Time Off.
// There is no "your request was answered" email on the web either, so none is
// sent from here.
import { MaterialCommunityIcons } from '@expo/vector-icons'
import { useRouter } from 'expo-router'
import { useCallback, useEffect, useState } from 'react'
import { ActivityIndicator, Alert, Pressable, RefreshControl, ScrollView, Text, View } from 'react-native'
import { SafeAreaView } from 'react-native-safe-area-context'
import { Badge, Button, Card, EmptyState, Field, Sheet } from '../../components/ui'
import { useRealtimeRefetch } from '../../hooks/useRealtimeRefetch'
import { useLanguage } from '../../lib/i18n'
import type { TranslationKey } from '../../lib/locales/en'
import { isManagerRole } from '../../lib/roles'
import { supabase } from '../../lib/supabase'
import { COLORS } from '../../lib/theme'
import { fmtLocalDate } from '../../lib/workWeek'

type Req = {
  id: number
  user_id: string
  user_name: string | null
  start_date: string
  end_date: string
  reason: string | null
  status: string
  partial: boolean | null
  start_time: string | null
  end_time: string | null
  created_at: string | null
  decision_note?: string | null
  decided_by_name?: string | null
}

const STATUS_KEY: Record<string, TranslationKey> = {
  requested: 'statusRequested', approved: 'statusApproved', denied: 'statusDenied',
}
const STATUS_TONE: Record<string, 'warn' | 'ok' | 'danger'> = {
  requested: 'warn', approved: 'ok', denied: 'danger',
}

const day = (d: string) => {
  try { return new Date(d + 'T12:00:00').toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' }) } catch { return d }
}
const clock = (s: string | null) => {
  if (!s) return ''
  const [h, m] = s.split(':').map(Number)
  const d = new Date(); d.setHours(h || 0, m || 0, 0, 0)
  return d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
}
// Inclusive calendar days between two YYYY-MM-DD dates.
const dayCount = (s: string, e: string) => {
  const a = new Date(s + 'T12:00:00').getTime()
  const b = new Date(e + 'T12:00:00').getTime()
  return Math.max(1, Math.round((b - a) / 86_400_000) + 1)
}

export default function TimeOffScreen() {
  const router = useRouter()
  const { t } = useLanguage()
  const [loading, setLoading] = useState(true)
  const [allowed, setAllowed] = useState(false)
  const [rows, setRows] = useState<Req[]>([])
  const [error, setError] = useState('')
  const [refreshing, setRefreshing] = useState(false)
  const [busy, setBusy] = useState<number | null>(null)
  const [denying, setDenying] = useState<Req | null>(null)
  const [note, setNote] = useState('')

  const load = useCallback(async () => {
    const { data: { session } } = await supabase.auth.getSession()
    if (!session?.user) { router.replace('/'); return }
    const { data: me } = await supabase.from('profiles').select('role').eq('id', session.user.id).maybeSingle()
    const ok = isManagerRole((me as any)?.role)
    setAllowed(ok)
    if (!ok) { setLoading(false); return }

    // Local date, not UTC: after 6 pm in the US the UTC date is already
    // tomorrow, and today's request would drop off the list.
    const today = fmtLocalDate(new Date())
    const { data, error: err } = await supabase
      .from('time_off_requests')
      .select('*')
      .gte('end_date', today)
      .order('start_date', { ascending: true })
    if (err) setError(err.message)
    else { setError(''); setRows((data as Req[]) || []) }
    setLoading(false)
  }, [router])

  useEffect(() => { load() }, [load])
  useRealtimeRefetch('time_off_requests', load, undefined, allowed)

  async function onRefresh() { setRefreshing(true); try { await load() } finally { setRefreshing(false) } }

  async function decide(r: Req, status: 'approved' | 'denied', decisionNote?: string) {
    setBusy(r.id)
    try {
      const patch: Record<string, any> = { status }
      if (status === 'denied') patch.decision_note = decisionNote?.trim() || null
      const { error: err } = await supabase.from('time_off_requests').update(patch).eq('id', r.id)
      if (err) throw err
      setDenying(null); setNote('')
      await load()
    } catch (e: any) {
      Alert.alert(t('error'), e?.message || t('somethingWrong'))
    } finally { setBusy(null) }
  }

  function approve(r: Req) {
    const name = r.user_name || t('worker')
    Alert.alert(t('approve'), t('timeOffApproveConfirm', { name }), [
      { text: t('cancel'), style: 'cancel' },
      { text: t('approve'), onPress: () => decide(r, 'approved') },
    ])
  }

  const whenLine = (r: Req) => {
    const dates = r.start_date === r.end_date ? day(r.start_date) : `${day(r.start_date)} – ${day(r.end_date)}`
    if (r.partial) return `${dates} · ${clock(r.start_time)}–${clock(r.end_time)}`
    const n = dayCount(r.start_date, r.end_date)
    return `${dates} · ${n === 1 ? t('timeOffOneDay') : t('timeOffDays', { n })}`
  }

  const pending = rows.filter(r => r.status === 'requested')
  const decided = rows.filter(r => r.status !== 'requested')

  const header = (
    <View style={{ backgroundColor: COLORS.navy, paddingHorizontal: 20, paddingVertical: 18, flexDirection: 'row', alignItems: 'center', gap: 12 }}>
      <Pressable onPress={() => router.back()} accessibilityLabel={t('back')} style={{ width: 44, height: 44, borderRadius: 22, backgroundColor: 'rgba(255,255,255,0.10)', alignItems: 'center', justifyContent: 'center' }}>
        <MaterialCommunityIcons name="arrow-left" size={24} color={COLORS.white} />
      </Pressable>
      <View style={{ flex: 1 }}>
        <Text style={{ color: COLORS.white, fontSize: 22, fontWeight: '900' }}>{t('timeOffTitle')}</Text>
        {allowed && !loading ? (
          <Text style={{ color: '#A8C4EE', fontSize: 13, marginTop: 2 }}>{t('timeOffPendingCount', { n: pending.length })}</Text>
        ) : null}
      </View>
    </View>
  )

  if (loading) {
    return (
      <SafeAreaView style={{ flex: 1, backgroundColor: COLORS.background }} edges={['top']}>
        {header}
        <ActivityIndicator color={COLORS.teal} style={{ marginTop: 40 }} />
      </SafeAreaView>
    )
  }
  if (!allowed) {
    return (
      <SafeAreaView style={{ flex: 1, backgroundColor: COLORS.background }} edges={['top']}>
        {header}
        <EmptyState icon="shield-lock-outline" title={t('managerOnly')} />
      </SafeAreaView>
    )
  }

  return (
    <SafeAreaView style={{ flex: 1, backgroundColor: COLORS.background }} edges={['top']}>
      {header}
      <ScrollView contentContainerStyle={{ padding: 16 }} refreshControl={<RefreshControl refreshing={refreshing} onRefresh={onRefresh} />}>
        {error ? <EmptyState icon="alert-circle-outline" title={t('error')} hint={error} /> : null}

        <Card title={t('timeOffPending')} subtitle={pending.length > 0 ? String(pending.length) : undefined}>
          {pending.length === 0 ? (
            <Text style={{ color: COLORS.subtext }}>{t('timeOffNoPending')}</Text>
          ) : pending.map((r, i) => (
            <View key={r.id} style={{ paddingVertical: 12, borderTopWidth: i === 0 ? 0 : 1, borderTopColor: COLORS.border }}>
              <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                <Text style={{ color: COLORS.navy, fontWeight: '800', fontSize: 16, flexShrink: 1 }}>{r.user_name || '—'}</Text>
                <Badge tone="navy" label={r.partial ? t('fewHours') : t('fullDays')} />
              </View>
              <Text style={{ color: COLORS.text, fontSize: 14, marginTop: 4 }}>{whenLine(r)}</Text>
              {r.reason ? <Text style={{ color: COLORS.subtext, fontSize: 13, marginTop: 4, lineHeight: 18 }}>{r.reason}</Text> : null}
              <View style={{ flexDirection: 'row', gap: 10, marginTop: 10 }}>
                <Button tone="accent" small label={t('approve')} busy={busy === r.id} onPress={() => approve(r)} style={{ flex: 1 }} />
                <Button tone="danger" small label={t('deny')} disabled={busy === r.id} onPress={() => { setNote(''); setDenying(r) }} style={{ flex: 1 }} />
              </View>
            </View>
          ))}
        </Card>

        {decided.length > 0 ? (
          <Card title={t('timeOffDecided')}>
            {decided.map((r, i) => (
              <View key={r.id} style={{ paddingVertical: 10, borderTopWidth: i === 0 ? 0 : 1, borderTopColor: COLORS.border }}>
                <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                  <Text style={{ color: COLORS.navy, fontWeight: '800', fontSize: 15, flexShrink: 1 }}>{r.user_name || '—'}</Text>
                  <Badge tone={STATUS_TONE[r.status] || 'neutral'} label={STATUS_KEY[r.status] ? t(STATUS_KEY[r.status]) : r.status} />
                </View>
                <Text style={{ color: COLORS.text, fontSize: 13, marginTop: 3 }}>{whenLine(r)}</Text>
                {r.decided_by_name ? (
                  <Text style={{ color: COLORS.muted, fontSize: 12, marginTop: 2 }}>
                    {t('timeOffDecidedBy', { status: STATUS_KEY[r.status] ? t(STATUS_KEY[r.status]) : r.status, name: r.decided_by_name })}
                  </Text>
                ) : null}
                {r.decision_note ? <Text style={{ color: COLORS.subtext, fontSize: 12, marginTop: 2 }}>{t('timeOffManagerNote', { note: r.decision_note })}</Text> : null}
              </View>
            ))}
          </Card>
        ) : null}
      </ScrollView>

      <Sheet open={!!denying} onClose={() => setDenying(null)} title={denying ? t('timeOffDenyTitle', { name: denying.user_name || t('worker') }) : undefined}>
        {denying ? <Text style={{ color: COLORS.subtext, marginBottom: 12 }}>{whenLine(denying)}</Text> : null}
        <Field label={t('timeOffDenyNoteLabel')} value={note} onChangeText={setNote} placeholder={t('timeOffDenyNotePlaceholder')} maxLength={300} multiline />
        <View style={{ flexDirection: 'row', gap: 10 }}>
          <Button tone="ghost" label={t('cancel')} onPress={() => setDenying(null)} style={{ flex: 1 }} />
          <Button tone="danger" label={t('deny')} busy={denying != null && busy === denying.id} onPress={() => { if (denying) decide(denying, 'denied', note) }} style={{ flex: 1 }} />
        </View>
      </Sheet>
    </SafeAreaView>
  )
}
