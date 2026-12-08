// "My day" on the worker's Home: today's job with navigation, today's kit
// tasks tickable right here, and the things a worker does on a job.
import { MaterialCommunityIcons } from '@expo/vector-icons'
import { useRouter } from 'expo-router'
import { useCallback, useEffect, useState } from 'react'
import { Alert, Linking, Platform, Pressable, Text, View } from 'react-native'
import { useRealtimeRefetch } from '../hooks/useRealtimeRefetch'
import { t, type Language } from '../lib/i18n'
import { supabase } from '../lib/supabase'
import { isNetworkError, isOnline, queueMyDayTick } from '../lib/syncQueue'
import { COLORS } from '../lib/theme'
import { SectionTitle } from './ui'

type Task = { kind: 'check' | 'bar'; id: number; project_id: number; project_name: string; title: string; step: string | null; status: string | null }
export type MyDayJob = { id: number; name: string; address: string; lat: number | null; lng: number | null }
type Day = { job: MyDayJob | null; tasks: Task[] }

// 2026-12-08: the job here is the one the worker clocked in to (or clocked in
// to earlier today), passed in by Home — never a job picked for them. my_day()
// falls back to a task's job or "my last job", which put a project nobody
// chose at the top of Home with the photo and problem buttons pointing at it.
// Not clocked in today: no job, and the buttons open the job list.
export function MyDayCard({ language, activeProjectId, activeJob }: { language: Language; activeProjectId?: number | null; activeJob?: MyDayJob | null }) {
  const router = useRouter()
  const [day, setDay] = useState<Day | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const [fetchedJob, setFetchedJob] = useState<MyDayJob | null>(null)

  // Home knows the job when it is in the worker's list. If not (taken off
  // the list after clock-in), look up just that one so the name still shows.
  useEffect(() => {
    if (!activeProjectId || activeJob || fetchedJob?.id === activeProjectId) return
    let gone = false
    supabase.from('projects').select('id, name, address, latitude, longitude').eq('id', activeProjectId).maybeSingle()
      .then(({ data }) => {
        if (gone || !data) return
        setFetchedJob({ id: data.id, name: data.name, address: data.address || '', lat: data.latitude ?? null, lng: data.longitude ?? null })
      }, () => {})
    return () => { gone = true }
  }, [activeProjectId, activeJob, fetchedJob?.id])

  const load = useCallback(async () => {
    try {
      const { data } = await supabase.rpc('my_day')
      if (data) setDay(data as Day)
    } catch { /* stays as it was */ }
  }, [])
  useEffect(() => { load() }, [load])
  useRealtimeRefetch('project_playbook_step_checks', load)
  useRealtimeRefetch('project_tasks', load)

  const jobId = activeProjectId ?? null
  const job: MyDayJob | null = !jobId ? null
    : activeJob?.id === jobId ? activeJob
    : day?.job?.id === jobId ? day.job
    : fetchedJob?.id === jobId ? fetchedJob
    : null
  const tasks = (day?.tasks || []).filter(x => !jobId || x.project_id === jobId).slice(0, 6)

  async function tick(task: Task) {
    const key = `${task.kind}:${task.id}`
    setBusy(key)
    const drop = () => setDay(d => d ? { ...d, tasks: d.tasks.filter(x => !(x.kind === task.kind && x.id === task.id)) } : d)
    const queue = async () => {
      await queueMyDayTick({ tick_kind: task.kind, item_id: task.id, done: true })
      drop()
    }
    // 2026-12-07: the tick used to vanish whether or not it saved. Now it is
    // removed only once it saved or is safely in the offline queue; any other
    // failure (permissions, a step that no longer exists) keeps it and says so.
    try {
      if (!(await isOnline())) return await queue()
      const { error } = await supabase.rpc('my_day_tick', { p_kind: task.kind, p_id: task.id, p_done: true })
      if (!error) return drop()
      if (isNetworkError(error)) return await queue()
      Alert.alert(t(language, 'error'), error.message || t(language, 'somethingWrong'))
    } catch (e: any) {
      if (isNetworkError(e)) await queue()
      else Alert.alert(t(language, 'error'), e?.message || t(language, 'somethingWrong'))
    } finally {
      setBusy(null)
    }
  }

  function navigate() {
    if (!job) return
    const q = job.lat && job.lng ? `${job.lat},${job.lng}` : encodeURIComponent(job.address || job.name)
    const url = Platform.OS === 'ios' ? `maps:?daddr=${q}` : `geo:0,0?q=${q}`
    Linking.openURL(url).catch(() => Linking.openURL(`https://maps.google.com/?daddr=${q}`))
  }

  const go = (path: string) => () => router.push((jobId ? `/project/${jobId}${path}` : '/projects') as any)
  // 2026-12-08: the two things a worker does most get the two biggest
  // buttons — a photo / daily report, and "something's wrong / I have a
  // question" (an RFI to the office). The rest stay as a smaller row. "Photo"
  // used to open the job page, where there is no camera; the daily report is
  // where photos are taken and saved, so that is where it goes now.
  const bigVerbs: { icon: string; label: string; onPress: () => void; color: string }[] = [
    { icon: 'camera-outline', label: t(language, 'verbPhotoReport'), onPress: go('/new-report'), color: COLORS.navy },
    { icon: 'alert-circle-outline', label: t(language, 'verbProblem'), onPress: go('/rfis'), color: COLORS.amber },
  ]
  const verbs: { icon: string; label: string; onPress: () => void }[] = [
    { icon: 'package-variant', label: t(language, 'verbRequest'), onPress: go('/material-requests') },
    { icon: 'receipt', label: t(language, 'verbReceipt'), onPress: go('/expenses') },
    { icon: 'briefcase-outline', label: t(language, 'verbJob'), onPress: go('') },
  ]

  return (
    <View>
      <SectionTitle icon="calendar-today" title={t(language, 'myDay')} />
      <View style={{ backgroundColor: COLORS.card, borderRadius: 18, padding: 14, marginBottom: 14, borderWidth: 1, borderColor: COLORS.border }}>
        {job ? (
          <Pressable onPress={() => router.push(`/project/${job.id}` as any)} style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
            <View style={{ flex: 1 }}>
              <Text style={{ color: COLORS.navy, fontWeight: '800', fontSize: 17 }}>{job.name}</Text>
              {job.address?.trim() ? <Text style={{ color: COLORS.subtext, fontSize: 14, marginTop: 2 }}>{job.address.trim()}</Text> : null}
            </View>
            <Pressable onPress={navigate} hitSlop={8} style={{ backgroundColor: COLORS.tealSoft, borderRadius: 12, padding: 10 }}>
              <MaterialCommunityIcons name="navigation-variant-outline" size={22} color={COLORS.teal} />
            </Pressable>
          </Pressable>
        ) : jobId ? null : (
          <Text style={{ color: COLORS.subtext, fontSize: 14 }}>{t(language, 'noJobToday')}</Text>
        )}

        {tasks.length > 0 && (
          <View style={{ marginTop: 10, borderTopWidth: 1, borderTopColor: COLORS.border, paddingTop: 6 }}>
            {tasks.map(task => {
              const key = `${task.kind}:${task.id}`
              return (
                <Pressable key={key} onPress={() => tick(task)} disabled={busy === key} style={{ flexDirection: 'row', alignItems: 'center', gap: 10, paddingVertical: 8 }}>
                  <MaterialCommunityIcons name={busy === key ? 'checkbox-marked-circle-outline' : 'checkbox-blank-circle-outline'} size={24} color={busy === key ? COLORS.green : COLORS.muted} />
                  <View style={{ flex: 1 }}>
                    <Text style={{ color: COLORS.text, fontSize: 15, fontWeight: '600' }}>{task.title}</Text>
                    {task.step || (!jobId && task.project_name) ? <Text style={{ color: COLORS.muted, fontSize: 13 }}>{[task.step, !jobId ? task.project_name : null].filter(Boolean).join(' · ')}</Text> : null}
                  </View>
                </Pressable>
              )
            })}
          </View>
        )}

        <View style={{ flexDirection: 'row', gap: 10, marginTop: 14 }}>
          {bigVerbs.map(v => (
            <Pressable key={v.label} accessibilityRole="button" onPress={v.onPress} style={{ flex: 1, minHeight: 92, alignItems: 'center', justifyContent: 'center', backgroundColor: v.color, borderRadius: 16, padding: 10 }}>
              <MaterialCommunityIcons name={v.icon as any} size={34} color={COLORS.white} />
              <Text style={{ color: COLORS.white, fontWeight: '900', fontSize: 16, marginTop: 4, textAlign: 'center' }}>{v.label}</Text>
            </Pressable>
          ))}
        </View>
        <View style={{ flexDirection: 'row', gap: 8, marginTop: 8 }}>
          {verbs.map(v => (
            <Pressable key={v.label} accessibilityRole="button" onPress={v.onPress} style={{ flex: 1, minHeight: 64, alignItems: 'center', justifyContent: 'center', backgroundColor: COLORS.background, borderRadius: 14, paddingVertical: 10, borderWidth: 1, borderColor: COLORS.border }}>
              <MaterialCommunityIcons name={v.icon as any} size={26} color={COLORS.navy} />
              <Text style={{ color: COLORS.navy, fontWeight: '700', fontSize: 14, marginTop: 4, textAlign: 'center' }}>{v.label}</Text>
            </Pressable>
          ))}
        </View>
      </View>
    </View>
  )
}
