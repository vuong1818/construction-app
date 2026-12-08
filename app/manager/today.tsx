// The today board on the phone, with "Needs you" first. (2026-12-08)
//
// A manager or supervisor opens this in the morning and the first thing on it
// is one list of only what is waiting on them - a missed clock-out, a time-off
// request, yesterday's missing report, materials not ordered, overdue tasks -
// each with the button that deals with it right there. The list is built in
// hooks/useNeedsYou.ts on top of today_board(), so a supervisor sees only the
// jobs they supervise. Below it, the rest of the board as before: who is
// where, what is happening today, the other things waiting, one row per job.
import { Ionicons, MaterialCommunityIcons } from '@expo/vector-icons'
import { useRouter } from 'expo-router'
import { useEffect, useState, type ReactNode } from 'react'
import { ActivityIndicator, Alert, Pressable, RefreshControl, ScrollView, Text, View } from 'react-native'
import { SafeAreaView } from 'react-native-safe-area-context'
import { InboxCard } from '../../components/InboxCard'
import { SetClockOutSheet, type OpenShift } from '../../components/SetClockOutSheet'
import { Badge, Button, Card, EmptyState, Field, MoneyTile, Sheet, WaitingRow } from '../../components/ui'
import { useNeedsYou, type NeedsYouItem } from '../../hooks/useNeedsYou'
import { useLanguage } from '../../lib/i18n'
import { COLORS } from '../../lib/theme'
import { decideTimeOff, timeOffWhen, type TimeOffReq } from '../../lib/timeOff'
import { fmtLocalDate, getWorkWeekStartDay, workWeekStartDate } from '../../lib/workWeek'

type Row = Record<string, any>
const money = (n: any) => (Number(n) || 0).toLocaleString('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 0 })
const timeOf = (ts: string) => new Date(ts).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })
const ageOf = (d: string) => {
  const days = Math.floor((Date.now() - new Date(d.slice(0, 10) + 'T12:00:00').getTime()) / 86400000)
  return days <= 0 ? 'today' : days === 1 ? '1 day' : days < 14 ? `${days} days` : `${Math.floor(days / 7)} weeks`
}

function waitingRoute(w: Row): string {
  const p = w.project_id ? `/project/${w.project_id}` : '/projects'
  switch (w.kind) {
    case 'rfi': return `${p}/rfis`
    case 'request': return `${p}/material-requests`
    case 'shift': return '/manager/time-clock'
    case 'inspection': return `${p}/inspections`
    case 'invite': return '/manager/workers'
    // Answered on the phone now (2026-12-08); Payroll never had the list.
    case 'time_off': return '/manager/time-off'
    default: return p
  }
}

// Kinds the Needs-you list already carries, with a button; the "Also
// waiting" card below leaves them out so nothing is listed twice.
const IN_NEEDS_YOU = new Set(['time_off', 'request'])

const shortDay = (d: string) => {
  try { return new Date(d + 'T12:00:00').toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' }) } catch { return d }
}

export default function TodayScreen() {
  const router = useRouter()
  const { t, language } = useLanguage()
  const { board, items, partial, error, reload } = useNeedsYou(true)
  const [refreshing, setRefreshing] = useState(false)
  const [weekStart, setWeekStart] = useState<Date>(() => workWeekStartDate(new Date(), 5))
  const [fixing, setFixing] = useState<OpenShift | null>(null)
  const [denying, setDenying] = useState<TimeOffReq | null>(null)
  const [note, setNote] = useState('')
  const [busy, setBusy] = useState<number | null>(null)

  useEffect(() => { getWorkWeekStartDay().then(d => setWeekStart(workWeekStartDate(new Date(), d))).catch(() => {}) }, [])

  async function onRefresh() { setRefreshing(true); try { await reload() } finally { setRefreshing(false) } }

  // Time off: the same answer as the Time Off screen (lib/timeOff.ts).
  async function decide(r: TimeOffReq, status: 'approved' | 'denied', decisionNote?: string) {
    setBusy(r.id)
    try {
      await decideTimeOff(r.id, status, decisionNote)
      setDenying(null); setNote('')
      await reload()
    } catch (e: any) {
      Alert.alert(t('error'), e?.message || t('somethingWrong'))
    } finally { setBusy(null) }
  }
  function approve(r: TimeOffReq) {
    Alert.alert(t('approve'), t('timeOffApproveConfirm', { name: r.user_name || t('worker') }), [
      { text: t('cancel'), style: 'cancel' },
      { text: t('approve'), onPress: () => decide(r, 'approved') },
    ])
  }

  // One plain sentence per row, a second line with the details, and the one
  // thing to do about it.
  function renderItem(it: NeedsYouItem, i: number) {
    const y = new Date(); y.setDate(y.getDate() - 1)
    const isYesterday = (d: string) => d === fmtLocalDate(y)
    let icon: keyof typeof MaterialCommunityIcons.glyphMap = 'alert-circle-outline'
    let tone: string = COLORS.amber
    let title = ''
    let meta: string | null = null
    let extra: string | null = null
    let actions: ReactNode = null

    switch (it.kind) {
      case 'missed_clock_out': {
        const name = it.shift.user_name || t('worker')
        icon = 'clock-alert-outline'; tone = COLORS.red
        title = isYesterday(it.day) ? t('needsYouMissedClockOutYesterday', { name }) : t('needsYouMissedClockOut', { name, day: shortDay(it.day) })
        const at = it.shift.clock_in_time ? new Date(it.shift.clock_in_time).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }) : ''
        meta = [it.projectName, at ? t('needsYouClockedInAt', { time: at }) : null].filter(Boolean).join(' · ')
        actions = <Button tone="primary" label={t('setClockOutTime')} onPress={() => setFixing(it.shift)} />
        break
      }
      case 'time_off': {
        const r = it.req
        icon = 'beach'; tone = COLORS.amber
        title = t('needsYouTimeOff', { name: r.user_name || t('worker') })
        meta = timeOffWhen(r, t)
        extra = r.reason || null
        actions = (
          <View style={{ flexDirection: 'row', gap: 10 }}>
            <Button tone="accent" label={t('approve')} busy={busy === r.id} onPress={() => approve(r)} style={{ flex: 1 }} />
            <Button tone="danger" label={t('deny')} disabled={busy === r.id} onPress={() => { setNote(''); setDenying(r) }} style={{ flex: 1 }} />
          </View>
        )
        break
      }
      case 'missing_report': {
        icon = 'clipboard-alert-outline'; tone = COLORS.amber
        title = t('needsYouMissingReport', { job: it.projectName })
        meta = it.people === 1 ? t('needsYouOnePersonWorked') : t('needsYouPeopleWorked', { n: it.people })
        actions = <Button tone="primary" label={t('needsYouOpenJob')} onPress={() => router.push(`/project/${it.projectId}` as any)} />
        break
      }
      case 'materials': {
        icon = 'package-variant'; tone = COLORS.amber
        title = it.count === 1
          ? t('needsYouMaterialOne', { name: it.who || t('needsYouSomeone'), item: it.item, job: it.projectName })
          : t('needsYouMaterialMany', { n: it.count, job: it.projectName })
        meta = it.count === 1 ? t('needsYouNotOrdered') : t('needsYouMaterialFirst', { item: it.item })
        actions = <Button tone="primary" label={t('needsYouOpenRequests')} onPress={() => router.push(`/project/${it.projectId}/material-requests` as any)} />
        break
      }
      case 'overdue_tasks': {
        icon = 'calendar-alert'; tone = COLORS.red
        title = it.count === 1
          ? t('needsYouTaskOne', { title: it.title, job: it.projectName })
          : t('needsYouTaskMany', { n: it.count, job: it.projectName })
        meta = it.due ? (it.count === 1 ? t('needsYouWasDue', { date: shortDay(it.due) }) : t('needsYouOldestTask', { title: it.title, date: shortDay(it.due) })) : null
        actions = it.count === 1
          ? <Button tone="primary" label={t('needsYouOpenTask')} onPress={() => router.push(`/project/${it.projectId}/tasks?task=${it.taskId}` as any)} />
          : <Button tone="primary" label={t('needsYouOpenTasks')} onPress={() => router.push(`/project/${it.projectId}/tasks` as any)} />
        break
      }
    }

    return (
      <View key={it.key} style={{ paddingVertical: 14, borderTopWidth: i === 0 ? 0 : 1, borderTopColor: COLORS.border }}>
        <View style={{ flexDirection: 'row', gap: 12, alignItems: 'flex-start', marginBottom: 12 }}>
          <View style={{ width: 40, height: 40, borderRadius: 12, backgroundColor: tone === COLORS.red ? COLORS.redSoft : COLORS.amberSoft, alignItems: 'center', justifyContent: 'center' }}>
            <MaterialCommunityIcons name={icon} size={22} color={tone} />
          </View>
          <View style={{ flex: 1 }}>
            <Text style={{ color: COLORS.text, fontSize: 16, fontWeight: '800', lineHeight: 22 }}>{title}</Text>
            {meta ? <Text style={{ color: COLORS.subtext, fontSize: 14, marginTop: 3, lineHeight: 19 }}>{meta}</Text> : null}
            {extra ? <Text style={{ color: COLORS.subtext, fontSize: 13, marginTop: 3, lineHeight: 18, fontStyle: 'italic' }}>{extra}</Text> : null}
          </View>
        </View>
        {actions}
      </View>
    )
  }

  const header = (
    <View style={{ backgroundColor: COLORS.navy, borderRadius: 28, padding: 22, marginBottom: 18 }}>
      <Pressable onPress={() => router.back()} style={{ flexDirection: 'row', alignItems: 'center', gap: 6, marginBottom: 8 }}>
        <Ionicons name="arrow-back" size={18} color="#D9F6FB" />
        <Text style={{ color: '#D9F6FB' }}>{t('back')}</Text>
      </Pressable>
      <Text style={{ color: COLORS.white, fontSize: 28, fontWeight: '800', marginBottom: 6 }}>{t('todayBoard')}</Text>
      <Text style={{ color: '#D9F6FB', lineHeight: 20, fontSize: 13 }}>{board?.scoped ? t('todayBoardIntroScoped') : t('todayBoardIntro')}</Text>
    </View>
  )

  if (!board) {
    return (
      <SafeAreaView style={{ flex: 1, backgroundColor: COLORS.background }}>
        <ScrollView contentContainerStyle={{ padding: 20 }} refreshControl={<RefreshControl refreshing={refreshing} onRefresh={onRefresh} />}>
          {header}
          {error ? <EmptyState icon="alert-circle-outline" title={t('error')} hint={error} /> : (
            <View style={{ alignItems: 'center', marginTop: 30 }}>
              <ActivityIndicator color={COLORS.navy} />
              <Text style={{ color: COLORS.subtext, marginTop: 10 }}>{t('needsYouLoading')}</Text>
            </View>
          )}
        </ScrollView>
      </SafeAreaView>
    )
  }

  const s = board.strip || {}
  const td = board.today || {}
  const pay = td.payroll || {}
  const waiting: Row[] = (board.waiting || []).filter((w: Row) => !IN_NEEDS_YOU.has(w.kind))
  const projects: Row[] = board.projects || []
  const canMoney = !!board.can_finance
  const m = board.money

  return (
    <SafeAreaView style={{ flex: 1, backgroundColor: COLORS.background }}>
      <ScrollView contentContainerStyle={{ padding: 20 }} refreshControl={<RefreshControl refreshing={refreshing} onRefresh={onRefresh} />}>
        {header}

        {/* Needs you: first, before anything else on the board. */}
        <Card title={t('needsYouTitle')} subtitle={items.length > 0 ? (items.length === 1 ? t('needsYouCountOne') : t('needsYouCount', { n: items.length })) : undefined}
          accent={items.length > 0 ? COLORS.teal : COLORS.green}>
          {items.length === 0 ? (
            partial ? (
              <Text style={{ color: COLORS.amber, fontSize: 15, fontWeight: '700' }}>{t('needsYouPartial')}</Text>
            ) : (
              <View style={{ alignItems: 'center', paddingVertical: 14 }}>
                <MaterialCommunityIcons name="check-circle" size={52} color={COLORS.green} />
                <Text style={{ color: COLORS.text, fontSize: 20, fontWeight: '900', marginTop: 8 }}>{t('needsYouAllClear')}</Text>
                <Text style={{ color: COLORS.subtext, fontSize: 14, marginTop: 4, textAlign: 'center' }}>{t('needsYouAllClearHint')}</Text>
              </View>
            )
          ) : (
            <>
              {items.map(renderItem)}
              {partial ? <Text style={{ color: COLORS.amber, fontSize: 13, fontWeight: '700', marginTop: 8 }}>{t('needsYouPartial')}</Text> : null}
            </>
          )}
        </Card>

        <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 10, marginBottom: 14 }}>
          <MoneyTile label={t('onTheClockNow')} value={String((s.clocked_in || []).length)} tone={(s.clocked_in || []).length > 0 ? 'ok' : undefined}
            sub={(s.on_the_way || []).length > 0 ? `${s.on_the_way.length} ${t('onTheWay')}` : undefined} onPress={() => router.push('/manager/crew-status' as any)} />
          <MoneyTile label={t('hoursThisWeek')} value={String(s.hours_this_week ?? 0)} sub={`${t('lastWeek')} ${s.hours_last_week ?? 0}`} />
          {canMoney && m ? (
            <>
              <MoneyTile label={t('owedToUs')} value={money(m.owed_to_us)} tone={m.owed_to_us_overdue > 0 ? 'danger' : undefined} sub={m.owed_to_us_overdue > 0 ? `${money(m.owed_to_us_overdue)} ${t('overdue')}` : undefined} onPress={() => router.push('/manager/money' as any)} />
              <MoneyTile label={t('owedByUs')} value={money(m.owed_by_us)} tone={m.owed_by_us_overdue > 0 ? 'danger' : undefined} sub={m.owed_by_us_overdue > 0 ? `${money(m.owed_by_us_overdue)} ${t('overdue')}` : undefined} onPress={() => router.push('/manager/money' as any)} />
            </>
          ) : null}
        </View>

        <Card title={t('whoIsWhere')}>
          {(s.clocked_in || []).length === 0 && (s.on_the_way || []).length === 0 ? (
            <Text style={{ color: COLORS.subtext }}>{t('nobodyOnTheClock')}</Text>
          ) : (
            <>
              {(s.clocked_in || []).map((c: Row) => (
                <Text key={`c${c.id}`} style={{ color: COLORS.text, fontSize: 14, paddingVertical: 2 }}>
                  <Text style={{ color: COLORS.green }}>● </Text>{c.name} <Text style={{ color: COLORS.muted }}>· {c.project_name || '—'} · {timeOf(c.since)}</Text>
                </Text>
              ))}
              {(s.on_the_way || []).map((c: Row) => (
                <Text key={`w${c.id}`} style={{ color: COLORS.text, fontSize: 14, paddingVertical: 2 }}>
                  <Text style={{ color: COLORS.amber }}>➜ </Text>{c.name} <Text style={{ color: COLORS.muted }}>· {t('onTheWay')}{c.project_name ? ` · ${c.project_name}` : ''} · {timeOf(c.since)}</Text>
                </Text>
              ))}
            </>
          )}
        </Card>

        <Card title={t('todayAcrossJobs')}>
          {(td.bars || []).map((b: Row) => (
            <Pressable key={`b${b.id}`} onPress={() => router.push(`/project/${b.project_id}/tasks` as any)} style={{ paddingVertical: 4 }}>
              <Text style={{ color: COLORS.text, fontSize: 14 }}><Text style={{ fontWeight: '800', color: b.what.startsWith('starts') ? COLORS.green : COLORS.amber }}>{b.what}</Text> · {b.title} <Text style={{ color: COLORS.muted }}>· {b.project_name}{b.who ? ` · ${b.who}` : ''}</Text></Text>
            </Pressable>
          ))}
          {(td.inspections || []).map((i: Row) => (
            <Pressable key={`i${i.id}`} onPress={() => router.push(`/project/${i.project_id}/inspections` as any)} style={{ paddingVertical: 4 }}>
              <Text style={{ color: COLORS.text, fontSize: 14 }}><Text style={{ fontWeight: '800', color: COLORS.navy }}>{t('inspection')}</Text> · {i.title} <Text style={{ color: COLORS.muted }}>· {i.project_name} · {i.date}</Text></Text>
            </Pressable>
          ))}
          {(td.bids || []).map((b: Row) => (
            <Pressable key={`bid${b.id}`} onPress={() => router.push(`/project/${b.id}` as any)} style={{ paddingVertical: 4 }}>
              <Text style={{ color: b.days_left < 0 ? COLORS.red : COLORS.text, fontSize: 14 }}><Text style={{ fontWeight: '800' }}>{t('bidDue')}</Text> · {b.name} <Text style={{ color: COLORS.muted }}>· {b.days_left < 0 ? t('daysLate', { n: -b.days_left }) : b.days_left === 0 ? t('today') : t('daysLeft', { n: b.days_left })}</Text></Text>
            </Pressable>
          ))}
          {(td.bars || []).length + (td.inspections || []).length + (td.bids || []).length === 0 ? <Text style={{ color: COLORS.subtext }}>{t('nothingScheduledToday')}</Text> : null}
          <Text style={{ color: pay.flagged > 0 ? COLORS.red : COLORS.muted, fontSize: 13, marginTop: 8 }}>
            {t('payrollThisWeek')}: {pay.hours ?? 0} {t('hrs')}{pay.ot_hours > 0 ? ` · ${pay.ot_hours} ${t('overtimeShort')}` : ''}{pay.flagged > 0 ? ` · ${pay.flagged} ${t('flaggedShifts')}` : ''}
          </Text>
        </Card>

        <Card title={t('needsYouAlsoWaiting')} subtitle={waiting.length > 0 ? `${waiting.length}` : undefined}>
          {waiting.length === 0 ? <Text style={{ color: COLORS.subtext }}>{t('nothingWaiting')}</Text> : (
            <View style={{ marginHorizontal: -16 }}>
              {waiting.slice(0, 20).map((w, i) => (
                <WaitingRow key={`${w.kind}:${w.id ?? i}`} title={w.title} job={w.project_name || undefined} age={ageOf(w.on_date)} tone={w.tone} onPress={() => router.push(waitingRoute(w) as any)} />
              ))}
            </View>
          )}
        </Card>

        <InboxCard language={language} weekStart={weekStart} />

        <Card title={t('projects')}>
          {projects.length === 0 ? <Text style={{ color: COLORS.subtext }}>{t('noActiveProjects')}</Text> : projects.map((p, i) => (
            <Pressable key={p.id} onPress={() => router.push(`/project/${p.id}` as any)} style={{ paddingVertical: 8, borderBottomWidth: i < projects.length - 1 ? 1 : 0, borderBottomColor: COLORS.border, flexDirection: 'row', alignItems: 'center', gap: 8 }}>
              <View style={{ flex: 1 }}>
                <Text style={{ color: COLORS.text, fontWeight: '700', fontSize: 15 }}>{p.name}</Text>
                <Text style={{ color: COLORS.muted, fontSize: 12, marginTop: 2 }}>
                  {[p.phase, p.pct_complete != null ? `${p.pct_complete}% ${t('complete')}` : null, canMoney && p.cost_pct != null ? `${t('cost')} ${p.cost_pct}%` : null].filter(Boolean).join(' · ') || '—'}
                </Text>
              </View>
              {p.cost_flag ? <Badge tone="danger" label={t('cost')} /> : null}
              {p.flags > 0 && !p.cost_flag ? <Badge tone="warn" label={String(p.flags)} /> : null}
              <MaterialCommunityIcons name="chevron-right" size={22} color={COLORS.muted} />
            </Pressable>
          ))}
        </Card>
      </ScrollView>

      <SetClockOutSheet shift={fixing} onClose={() => setFixing(null)} onSaved={reload} />

      <Sheet open={!!denying} onClose={() => setDenying(null)} title={denying ? t('timeOffDenyTitle', { name: denying.user_name || t('worker') }) : undefined}>
        {denying ? <Text style={{ color: COLORS.subtext, marginBottom: 12 }}>{timeOffWhen(denying, t)}</Text> : null}
        <Field label={t('timeOffDenyNoteLabel')} value={note} onChangeText={setNote} placeholder={t('timeOffDenyNotePlaceholder')} maxLength={300} multiline />
        <View style={{ flexDirection: 'row', gap: 10 }}>
          <Button tone="ghost" label={t('cancel')} onPress={() => setDenying(null)} style={{ flex: 1 }} />
          <Button tone="danger" label={t('deny')} busy={denying != null && busy === denying.id} onPress={() => { if (denying) decide(denying, 'denied', note) }} style={{ flex: 1 }} />
        </View>
      </Sheet>
    </SafeAreaView>
  )
}
