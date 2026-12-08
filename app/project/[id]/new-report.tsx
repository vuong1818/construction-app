import { useLocalSearchParams, useRouter } from 'expo-router'
import { useState } from 'react'
import * as ImagePicker from 'expo-image-picker'
import {
  Alert,
  Image,
  KeyboardAvoidingView,
  Platform,
  Pressable,
  ScrollView,
  Switch,
  Text,
  TextInput,
  View,
} from 'react-native'
import { SafeAreaView } from 'react-native-safe-area-context'
import DatePickerField from '../../../components/DatePickerField'
import { useNewReport } from '../../../hooks/useNewReport'
import { useLanguage } from '../../../lib/i18n'
import { COLORS } from '../../../lib/theme'
import { supabase } from '../../../lib/supabase'
import { forwardToSharedJobsite, useForwardTarget } from '../../../lib/sharedJobsite'
import { isNetworkError, isOnline, queueDailyReport } from '../../../lib/syncQueue'
import { photoExt, pickPhotos, reportUpload, uploadPhotoFile } from '../../../services/photoUpload'
import { HoldToTalk } from '../../../components/HoldToTalk'

function Field({
  label,
  value,
  onChangeText,
  multiline = false,
  required = false,
  placeholder,
}: {
  label: string
  value: string
  onChangeText: (text: string) => void
  multiline?: boolean
  required?: boolean
  placeholder?: string
}) {
  return (
    <View style={{ marginBottom: 16 }}>
      <Text style={{ color: COLORS.navy, fontWeight: '700', marginBottom: 8 }}>
        {label} {required ? '*' : ''}
      </Text>

      <TextInput
        value={value}
        onChangeText={onChangeText}
        multiline={multiline}
        placeholder={placeholder}
        placeholderTextColor={COLORS.subtext}
        style={{
          backgroundColor: COLORS.card,
          borderWidth: 1,
          borderColor: COLORS.border,
          borderRadius: 16,
          paddingHorizontal: 14,
          paddingVertical: 12,
          minHeight: multiline ? 110 : 50,
          textAlignVertical: multiline ? 'top' : 'center',
          color: COLORS.text,
        }}
      />
      {/* Build 9: say it instead of typing it (Spanish comes out English). */}
      {multiline ? <HoldToTalk onText={(said) => onChangeText(value.trim() ? `${value.trim()} ${said}` : said)} /> : null}
    </View>
  )
}

export default function NewReportScreen() {
  const params = useLocalSearchParams<{
    id: string; reportId?: string; reportDate?: string;
    workCompleted?: string; issues?: string; materialsUsed?: string; weather?: string;
  }>()
  const router = useRouter()
  const projectId = Number(params.id)
  const { t } = useLanguage()

  // When a reportId is passed the screen edits that report (values seeded from params).
  const one = (v?: string | string[]) => (Array.isArray(v) ? v[0] : v)
  const reportId = one(params.reportId) ? Number(one(params.reportId)) : undefined
  const initial = reportId
    ? {
        reportDate: one(params.reportDate),
        workCompleted: one(params.workCompleted),
        issues: one(params.issues),
        materialsUsed: one(params.materialsUsed),
        weather: one(params.weather),
      }
    : undefined

  // Photos are staged locally until the report is saved, because a new report
  // has no id to attach them to yet. On save we upload them against the id the
  // hook hands back. Editing an existing report uploads straight away.
  const [staged, setStaged] = useState<ImagePicker.ImagePickerAsset[]>([])
  const [uploading, setUploading] = useState(false)
  // 2026-12-07: set once a NEW report has been created but some photos failed.
  // Every save after that updates this report instead of inserting another —
  // tapping Save again to retry the photos used to file a duplicate report
  // (and the failed photos had already been thrown away).
  const [createdId, setCreatedId] = useState<number | undefined>(undefined)

  // This job stands in for one another company shared with us. The crew works
  // HERE (their hours are here), so the report is sent across on save rather
  // than asking them to go file it again on the other jobsite. Pre-set from
  // the project; one flick turns it off for this report.
  const { target } = useForwardTarget(Number.isFinite(projectId) ? projectId : undefined)
  const [sendAlso, setSendAlso] = useState<boolean | null>(null)
  const willSend = !!target && (sendAlso ?? target.defaults.daily_reports)

  async function sendAcross(savedId: number, quiet: boolean) {
    try {
      const res = await forwardToSharedJobsite('daily_reports', savedId)
      if (!quiet) {
        Alert.alert(
          t('sentTo', { org: res.ownerOrgName }),
          res.warning ? res.warning : (res.photosCopied ? `${res.photosCopied} photo${res.photosCopied === 1 ? '' : 's'} went with it.` : undefined),
        )
      }
    } catch (e: any) {
      Alert.alert(t('sendFailedTitle'), t('sendFailed', { org: target?.ownerOrgName || '', reason: e?.message || 'Unknown error' }))
    }
  }

  // 2026-12-08: upload photos to a report that exists. One path for both the
  // photos staged on a new report and photos added while editing one, using
  // the same per-photo upload as the offline queue. With no signal it does
  // not try at all: `offline` tells the caller to hand them to the queue.
  async function uploadToReport(assets: ImagePicker.ImagePickerAsset[], rid: number) {
    const failures: string[] = []
    const failedAssets: ImagePicker.ImagePickerAsset[] = []
    if (!(await isOnline())) return { ok: 0, failures, failedAssets: assets, offline: true }
    const { data: { session } } = await supabase.auth.getSession()
    const userId = session?.user?.id ?? null
    const target = { projectId, sourceTable: 'daily_reports', sourceId: rid, folder: `reports/${rid}` }
    let ok = 0
    let offline = false
    for (const asset of assets) {
      try {
        const filePath = `project-${projectId}/reports/${rid}/report-${rid}-${Date.now()}-${ok + failures.length}.${photoExt(asset)}`
        await uploadPhotoFile(asset, target, filePath, userId)
        ok++
      } catch (e: any) {
        if (isNetworkError(e)) offline = true
        failures.push(e?.message || 'Unknown error')
        failedAssets.push(asset)
      }
    }
    return { ok, failures, failedAssets, offline }
  }

  // Photos that could not go up for want of signal wait on the phone,
  // attached to the report that already exists.
  async function queuePhotos(rid: number, assets: ImagePicker.ImagePickerAsset[], forward: boolean) {
    const { data: { session } } = await supabase.auth.getSession()
    if (!session?.user) throw new Error('You must be signed in.')
    await queueDailyReport({
      userId: session.user.id,
      report: { projectId, reportDate, workCompleted, issues, materialsUsed: initial?.materialsUsed || '', weather },
      reportId: rid,
      forward,
      photos: assets,
    })
  }

  async function addPhotos(from: 'camera' | 'library') {
    if (reportId) {
      const assets = await pickPhotos(from)
      if (!assets.length) return
      setUploading(true)
      const res = await uploadToReport(assets, reportId)
      if (res.offline && res.failedAssets.length) {
        try {
          await queuePhotos(reportId, res.failedAssets, false)
          setUploading(false)
          Alert.alert(t('savedOfflineTitle'), t('savedOfflineBody'))
          return
        } catch {
          // Fall through to the ordinary failure alert.
        }
      }
      setUploading(false)
      reportUpload({ ok: res.ok, failures: res.offline && !res.failures.length ? [t('noSignalShort')] : res.failures })
      return
    }
    // New report: just collect them.
    const assets = await pickPhotos(from)
    if (!assets.length) return
    setStaged(prev => [...prev, ...assets])
  }

  function pickSource() {
    Alert.alert('Add photos', 'Take a new photo or choose from your library.', [
      { text: 'Take Photo', onPress: () => addPhotos('camera') },
      { text: 'Choose from Library', onPress: () => addPhotos('library') },
      { text: 'Cancel', style: 'cancel' },
    ])
  }

  const {
    reportDate,
    workCompleted,
    issues,
    weather,
    saving,
    setReportDate,
    setWorkCompleted,
    setIssues,
    setWeather,
    handleSave,
    canSave,
  } = useNewReport({
    projectId: Number.isFinite(projectId) ? projectId : undefined,
    reportId: reportId ?? createdId,
    initial,
    // Upload anything staged now that the report has an id, then leave.
    // A new report with no signal: the hook kept it (and these photos) on the
    // phone and told the worker. Nothing left to do here.
    photos: reportId ? undefined : staged,
    forward: !reportId && willSend,
    onQueued: () => router.back(),
    onSaved: async (savedId?: number) => {
      if (staged.length && savedId) {
        setUploading(true)
        const { ok, failures, failedAssets, offline } = await uploadToReport(staged, savedId)
        // 2026-12-08: the report saved but signal went before the photos did.
        // Keep them on the phone against this report; the queue sends them,
        // then sends the report across to the shared jobsite if asked.
        if (offline && failedAssets.length) {
          try {
            await queuePhotos(savedId, failedAssets, !reportId && willSend)
            setUploading(false)
            Alert.alert(t('savedOfflineTitle'), t('photosSavedOfflineBody'))
            router.back()
            return
          } catch {
            // Fall through: keep them staged here and say so.
          }
        }
        setUploading(false)
        if (failures.length || failedAssets.length) {
          // Don't navigate away on a failed upload — the report saved, but the
          // crew needs to know the photos did not, while they can still retry.
          // Keep the ones that failed staged and switch this screen to editing
          // the report just created, so Save retries only those photos.
          Alert.alert(t('reportSavedPhotosFailedTitle'), t('reportSavedPhotosFailedBody', {
            ok: String(ok), total: String(staged.length), reason: failures[0] || t('noSignalShort'),
          }))
          if (!reportId) setCreatedId(savedId)
          setStaged(failedAssets)
          return
        }
      }
      // Across to the shared jobsite — after the photos, so they travel too.
      if (savedId && target) {
        if (!reportId && willSend) {
          await sendAcross(savedId, false)
        } else if (reportId) {
          // An edit to a report already over there follows it quietly.
          const { data: row } = await supabase.from('daily_reports').select('forwarded_to_id').eq('id', savedId).maybeSingle()
          if (row?.forwarded_to_id) await sendAcross(savedId, true)
        }
      }
      router.back()
    },
  })

  return (
    <SafeAreaView style={{ flex: 1, backgroundColor: COLORS.background }}>
      <KeyboardAvoidingView
        style={{ flex: 1 }}
        behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
        keyboardVerticalOffset={Platform.OS === 'ios' ? 0 : 24}
      >
        <ScrollView
          contentContainerStyle={{ padding: 20, paddingBottom: 80 }}
          keyboardShouldPersistTaps="handled"
        >
          <View style={{ marginBottom: 16 }}>
            <Text style={{ color: COLORS.navy, fontWeight: '700', marginBottom: 8 }}>
              {`${t('date')} *`}
            </Text>
            <DatePickerField value={reportDate} onChange={setReportDate} />
          </View>

          <Field
            label={t('workCompleted')}
            value={workCompleted}
            onChangeText={setWorkCompleted}
            multiline
            required
            placeholder={t('workCompletedPlaceholder')}
          />

          <Field
            label={t('issuesDelays')}
            value={issues}
            onChangeText={setIssues}
            multiline
            placeholder={t('issuesPlaceholder')}
          />

          <Field
            label={t('weather')}
            value={weather}
            onChangeText={setWeather}
            multiline
            placeholder={t('weatherPlaceholder')}
          />

          <View style={{ marginBottom: 16 }}>
            <Text style={{ color: COLORS.navy, fontWeight: '700', marginBottom: 8 }}>Photos</Text>
            <Pressable
              onPress={pickSource}
              disabled={uploading}
              style={{
                backgroundColor: COLORS.card,
                borderWidth: 1, borderStyle: 'dashed', borderColor: COLORS.border,
                borderRadius: 16, paddingVertical: 18, alignItems: 'center',
              }}
            >
              <Text style={{ color: COLORS.navy, fontWeight: '700' }}>
                {uploading ? 'Uploading…' : '+ Add Photos'}
              </Text>
              <Text style={{ color: COLORS.subtext, fontSize: 12, marginTop: 4 }}>
                Take a photo or choose from your library
              </Text>
            </Pressable>

            {staged.length > 0 && (
              <ScrollView horizontal showsHorizontalScrollIndicator={false} style={{ marginTop: 12 }}>
                {staged.map((a, i) => (
                  <Pressable
                    key={`${a.uri}-${i}`}
                    onLongPress={() => setStaged(prev => prev.filter((_, j) => j !== i))}
                    style={{ marginRight: 8 }}
                  >
                    <Image source={{ uri: a.uri }} style={{ width: 82, height: 82, borderRadius: 12 }} />
                  </Pressable>
                ))}
              </ScrollView>
            )}
            {staged.length > 0 && (
              <Text style={{ color: COLORS.subtext, fontSize: 12, marginTop: 6 }}>
                {staged.length} photo{staged.length === 1 ? '' : 's'} will upload when you save. Long-press one to remove it.
              </Text>
            )}
          </View>

          {target && !reportId && (
            <Pressable
              onPress={() => setSendAlso(!willSend)}
              style={{
                flexDirection: 'row', alignItems: 'center', gap: 12,
                backgroundColor: '#F8F2FA', borderWidth: 1, borderColor: '#E1BEE7',
                borderRadius: 16, paddingHorizontal: 14, paddingVertical: 12, marginBottom: 16,
              }}
            >
              <View style={{ flex: 1 }}>
                <Text style={{ color: '#4A148C', fontWeight: '800', fontSize: 15 }}>
                  {t('sendToJobsite', { org: target.ownerOrgName })}
                </Text>
                <Text style={{ color: '#6A1B9A', fontSize: 12, marginTop: 3, lineHeight: 17 }}>
                  {t('sendToJobsiteHint')}
                </Text>
              </View>
              <Switch value={willSend} onValueChange={v => setSendAlso(v)} trackColor={{ true: '#7B1FA2', false: '#CBD5E1' }} thumbColor="white" />
            </Pressable>
          )}

          <Pressable
            onPress={handleSave}
            disabled={!canSave || uploading}
            style={{
              backgroundColor: canSave ? COLORS.navy : '#94A3B8',
              borderRadius: 18,
              paddingVertical: 16,
              alignItems: 'center',
              marginTop: 8,
            }}
          >
            <Text style={{ color: COLORS.white, fontWeight: '800', fontSize: 16 }}>
              {saving ? t('saving') : t('saveReport')}
            </Text>
          </Pressable>

          <Text
            style={{
              color: COLORS.subtext,
              marginTop: 12,
              fontSize: 13,
              textAlign: 'center',
            }}
          >
            {t('requiredFieldsNote')}
          </Text>
        </ScrollView>
      </KeyboardAvoidingView>
    </SafeAreaView>
  )
}
