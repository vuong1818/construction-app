// Set a clock-out time for a shift somebody forgot to close. (2026-12-08)
//
// Lifted out of Crew Status so the "Needs you" list on the Today screen can
// open the very same sheet: one set of rules for a missed clock-out, wherever
// it is fixed from.
//
// "Clock out now" books the whole night onto yesterday's shift; this asks when
// they really left, wants a reason, and hands both to set_missed_clock_out(),
// which checks the same people as manager_clock_out (a manager, or the
// supervisor on that job), refuses a time before the clock-in or in the
// future, and records who did it and why. The refusal, when it comes, is the
// server's own sentence.
//
// A day is a local YYYY-MM-DD (fmtLocalDate, never the UTC slice: a shift that
// started at 7 pm is "yesterday" here and "today" in UTC), a time is HH:MM.
import DateTimePicker from '@react-native-community/datetimepicker'
import { useEffect, useState } from 'react'
import { Alert, Platform, Pressable, Text, View } from 'react-native'
import { useLanguage } from '../lib/i18n'
import { supabase } from '../lib/supabase'
import { COLORS } from '../lib/theme'
import { fmtLocalDate } from '../lib/workWeek'
import { Button, Field, Sheet } from './ui'

export type OpenShift = {
  id: number
  user_name: string | null
  clock_in_time: string | null
}

const LONG_SHIFT_HOURS = 16

function parseDay(day: string): Date {
  const [y, m, d] = day.split('-').map(Number)
  return new Date(y, (m || 1) - 1, d || 1, 12, 0, 0)
}
function combine(day: string, hhmm: string): Date {
  const base = parseDay(day)
  const [h, m] = hhmm.split(':').map(Number)
  base.setHours(h || 0, m || 0, 0, 0)
  return base
}
function hhmmOf(d: Date): string {
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}
function lengthOf(ms: number): string {
  const total = Math.max(0, Math.round(ms / 60_000))
  return `${Math.floor(total / 60)}h ${total % 60}m`
}
function timeOf(iso: string | null): string {
  try { return iso ? new Date(iso).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }) : '' } catch { return '' }
}
// Every local day from the clock-in day to today, newest first (at most 14 -
// the hourly auto clock-out closes anything older long before then).
function daysSince(clockIn: Date): string[] {
  const out: string[] = []
  const d = parseDay(fmtLocalDate(clockIn))
  const today = fmtLocalDate(new Date())
  for (let i = 0; i < 14; i++) {
    const s = fmtLocalDate(d)
    out.unshift(s)
    if (s >= today) break
    d.setDate(d.getDate() + 1)
  }
  return out.slice(0, 14)
}

/** Open with a shift (`shift` set), close with null. `onSaved` runs after the server accepts it. */
export function SetClockOutSheet({ shift, onClose, onSaved }: {
  shift: OpenShift | null
  onClose: () => void
  onSaved?: () => void | Promise<void>
}) {
  const { t } = useLanguage()
  const [day, setDay] = useState('')
  const [time, setTime] = useState('17:00')
  const [reason, setReason] = useState('')
  const [picker, setPicker] = useState(false)
  const [busy, setBusy] = useState(false)

  // A guess to start from each time a shift is opened: an eight-hour day, or
  // now if that is still ahead.
  useEffect(() => {
    if (!shift?.clock_in_time) return
    const inAt = new Date(shift.clock_in_time)
    const guess = new Date(Math.min(inAt.getTime() + 8 * 3_600_000, Date.now()))
    setDay(fmtLocalDate(guess))
    setTime(hhmmOf(guess))
    setReason('')
    setPicker(false)
  }, [shift?.id, shift?.clock_in_time])

  async function save() {
    if (!shift?.clock_in_time) return
    const inAt = new Date(shift.clock_in_time)
    const outAt = combine(day, time)
    if (outAt.getTime() <= inAt.getTime()) { Alert.alert(t('error'), t('entryClockOutBeforeIn')); return }
    if (outAt.getTime() > Date.now() + 60_000) { Alert.alert(t('error'), t('clockOutInFuture')); return }
    if (!reason.trim()) { Alert.alert(t('error'), t('reasonRequiredMsg')); return }
    setBusy(true)
    try {
      const { error } = await supabase.rpc('set_missed_clock_out', {
        p_entry_id: shift.id, p_clock_out: outAt.toISOString(), p_reason: reason.trim(),
      })
      if (error) throw error
      onClose()
      await onSaved?.()
    } catch (e: any) {
      Alert.alert(t('error'), e?.message || t('somethingWrong'))
    } finally { setBusy(false) }
  }

  // Day chips rather than a calendar - the shift started at most a day or two ago.
  return (
    <Sheet open={!!shift} onClose={onClose} title={t('setClockOutTime')}>
      {shift?.clock_in_time && day ? (() => {
        const inAt = new Date(shift.clock_in_time)
        const outAt = combine(day, time)
        const ms = outAt.getTime() - inAt.getTime()
        const today = fmtLocalDate(new Date())
        const y = new Date(); y.setDate(y.getDate() - 1)
        const yesterday = fmtLocalDate(y)
        const dayLabel = (d: string) => d === today ? t('dayToday') : d === yesterday ? t('dayYesterday')
          : parseDay(d).toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' })
        const inLabel = `${dayLabel(fmtLocalDate(inAt))} ${timeOf(shift.clock_in_time)}`
        return (
          <View>
            <Text style={{ color: COLORS.text, fontSize: 14, lineHeight: 20, marginBottom: 14 }}>
              {t('setClockOutIntro', { name: shift.user_name || t('worker'), time: inLabel })}
            </Text>

            <Text style={{ color: COLORS.subtext, fontSize: 12, fontWeight: '800', letterSpacing: 0.5, marginBottom: 6 }}>{t('clockOutDay').toUpperCase()}</Text>
            <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginBottom: 14 }}>
              {daysSince(inAt).map(d => {
                const on = d === day
                return (
                  <Pressable key={d} onPress={() => setDay(d)}
                    style={{ minHeight: 44, paddingHorizontal: 14, borderRadius: 12, justifyContent: 'center', backgroundColor: on ? COLORS.navy : COLORS.card, borderWidth: 1, borderColor: on ? COLORS.navy : COLORS.border }}>
                    <Text style={{ color: on ? COLORS.white : COLORS.text, fontWeight: '700' }}>{dayLabel(d)}</Text>
                  </Pressable>
                )
              })}
            </View>

            <Text style={{ color: COLORS.subtext, fontSize: 12, fontWeight: '800', letterSpacing: 0.5, marginBottom: 6 }}>{t('clockOutTimeLabel').toUpperCase()}</Text>
            <Pressable onPress={() => setPicker(v => !v)}
              style={{ minHeight: 48, paddingHorizontal: 14, borderRadius: 12, justifyContent: 'center', backgroundColor: COLORS.card, borderWidth: 1, borderColor: COLORS.border, marginBottom: 8 }}>
              <Text style={{ color: COLORS.text, fontSize: 17, fontWeight: '700' }}>{outAt.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}</Text>
            </Pressable>
            {picker ? (
              <DateTimePicker value={outAt} mode="time" display={Platform.OS === 'ios' ? 'spinner' : 'default'}
                onChange={(_e, d) => { if (Platform.OS !== 'ios') setPicker(false); if (d) setTime(hhmmOf(d)) }} />
            ) : null}
            {Platform.OS === 'ios' && picker ? (
              <Pressable onPress={() => setPicker(false)} style={{ alignSelf: 'flex-end', paddingVertical: 6, paddingHorizontal: 10 }}>
                <Text style={{ color: COLORS.navy, fontWeight: '800' }}>{t('confirm')}</Text>
              </Pressable>
            ) : null}

            <Text style={{ color: ms <= 0 ? COLORS.red : COLORS.subtext, fontSize: 13, marginTop: 6, marginBottom: 6 }}>
              {ms <= 0 ? t('entryClockOutBeforeIn') : outAt.getTime() > Date.now() + 60_000 ? t('clockOutInFuture') : t('shiftLengthLabel', { h: lengthOf(ms) })}
            </Text>
            {ms > LONG_SHIFT_HOURS * 3_600_000 ? (
              <View style={{ backgroundColor: COLORS.amberSoft, borderRadius: 12, padding: 12, marginBottom: 10 }}>
                <Text style={{ color: COLORS.amber, fontWeight: '700', fontSize: 13 }}>{t('longShiftWarning', { h: lengthOf(ms) })}</Text>
              </View>
            ) : null}

            <Field label={t('missedClockOutReasonLabel')} required value={reason} onChangeText={setReason}
              placeholder={t('missedClockOutReasonPlaceholder')} maxLength={300} />
            <View style={{ flexDirection: 'row', gap: 10 }}>
              <Button tone="ghost" label={t('cancel')} onPress={onClose} style={{ flex: 1 }} />
              <Button tone="primary" label={t('saveClockOut')} busy={busy} disabled={!reason.trim() || ms <= 0} onPress={save} style={{ flex: 1 }} />
            </View>
          </View>
        )
      })() : null}
    </Sheet>
  )
}
