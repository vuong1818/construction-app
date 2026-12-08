import { Ionicons, MaterialCommunityIcons } from '@expo/vector-icons'
import { CameraView, useCameraPermissions } from 'expo-camera'
import * as ImagePicker from 'expo-image-picker'
import { useLocalSearchParams } from 'expo-router'
import { useCallback, useEffect, useState } from 'react'
import { ActivityIndicator, Alert, Image, Modal, Pressable, ScrollView, Switch, Text, TextInput, View } from 'react-native'
import { SafeAreaView } from 'react-native-safe-area-context'
import { useLanguage } from '../../../lib/i18n'
import { isManagerRole } from '../../../lib/roles'
import { supabase } from '../../../lib/supabase'
import { COLORS } from '../../../lib/theme'
import { SignedImage } from '../../../components/SignedImage'
import { forwardToSharedJobsite, loadForwardedMaterialRequests, useForwardTarget, type ForwardedRequest } from '../../../lib/sharedJobsite'
import { readScreenCache, saveScreenCache } from '../../../lib/screenCache'
import { isNetworkError, isOnline, pendingMaterialRequests, queueMaterialRequest, subscribePending, type MaterialRequestQueueOp } from '../../../lib/syncQueue'
import { launchCameraShrunk, launchLibraryShrunk } from '../../../lib/shrinkPhoto'
import { HoldToTalk } from '../../../components/HoldToTalk'

// 2026-12-08: what the screen keeps for opening with no signal.
type MatReqCache = { rows: Req[]; names: Record<string, string>; role: string | null }

// Material Requests: the crew builds a LIST of material they need and sends it to the
// office. Each item is typed, barcode-scanned, and/or photographed (when they don't know
// what it's called). This is a REQUEST only — it never decrements inventory.
type Req = {
  id: number; item_name: string; qty: number; unit: string; note: string | null
  status: 'requested' | 'ordered' | 'fulfilled' | 'cancelled'
  requested_by: string | null; created_at: string
  photo_url: string | null; barcode: string | null; batch_id: string | null
  forwarded_to_id: number | null; author_name: string | null; author_org: string | null
}

type Draft = { key: string; name: string; qty: string; unit: string; barcode: string | null; photoUri: string | null; materialId: number | null }
type Mode = 'type' | 'scan' | 'photo'
type CatalogHit = { id: number; description: string; unit: string | null; trade: string | null; group_name: string | null; item_code: string | null; base_unit_cost: number | null }

const PHOTO_BUCKET = 'material-photos'

// The trades the catalog is filed under. A short list on purpose: these are
// the chips a thumb can hit, and the search box covers everything else.
const TRADES = ['electrical', 'plumbing', 'hvac', 'concrete', 'drywall', 'site_work', 'general_conditions', 'acoustical_ceilings', 'equipment', 'roofing']

const STATUS: Record<string, { bg: string; fg: string; key: 'matReqStatusRequested' | 'matReqStatusOrdered' | 'matReqStatusFulfilled' | 'matReqStatusCancelled' }> = {
  requested: { bg: '#FEF3C7', fg: '#92400E', key: 'matReqStatusRequested' },
  ordered:   { bg: '#DBEAFE', fg: '#1E40AF', key: 'matReqStatusOrdered' },
  fulfilled: { bg: '#DCFCE7', fg: '#166534', key: 'matReqStatusFulfilled' },
  cancelled: { bg: '#E5E7EB', fg: '#6B7280', key: 'matReqStatusCancelled' },
}

export default function MaterialRequestsScreen() {
  const { id } = useLocalSearchParams<{ id: string }>()
  const projectId = Number(id)
  const { t } = useLanguage()
  const [permission, requestPermission] = useCameraPermissions()

  const [loading, setLoading] = useState(true)
  const [rows, setRows] = useState<Req[]>([])
  const [names, setNames] = useState<Record<string, string>>({})
  const [uid, setUid] = useState<string | null>(null)
  const [role, setRole] = useState<string | null>(null)
  const [isManager, setIsManager] = useState(false)   // can manage status/edit any (manager/owner/warehouse)

  // Edit an existing (submitted) request.
  const [editing, setEditing] = useState<Req | null>(null)
  const [editName, setEditName] = useState('')
  const [editQty, setEditQty] = useState('1')
  const [editUnit, setEditUnit] = useState('EA')
  const [editNote, setEditNote] = useState('')
  const [savingEdit, setSavingEdit] = useState(false)

  // Draft request being built.
  const [building, setBuilding] = useState(false)
  const [draft, setDraft] = useState<Draft[]>([])
  const [note, setNote] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [toast, setToast] = useState('')

  // Add-item modal.
  const [itemOpen, setItemOpen] = useState(false)
  const [mode, setMode] = useState<Mode>('type')
  const [name, setName] = useState('')
  const [qty, setQty] = useState('1')
  const [unit, setUnit] = useState('EA')
  const [barcode, setBarcode] = useState<string | null>(null)
  const [photoUri, setPhotoUri] = useState<string | null>(null)
  const [scanned, setScanned] = useState(false)
  // The catalog material this line resolved to, if any. Null means free text.
  const [materialId, setMaterialId] = useState<number | null>(null)
  const [search, setSearch] = useState('')
  const [catalogHits, setCatalogHits] = useState<CatalogHit[]>([])
  const [trade, setTrade] = useState('')
  const [group, setGroup] = useState('')

  const flash = (m: string) => { setToast(m); setTimeout(() => setToast(''), 2400) }

  // 2026-12-08: offline. `offlineSince` = drawn from this phone's saved copy;
  // `waiting` = lists saved here with no signal, not yet sent.
  const [offlineSince, setOfflineSince] = useState<string | null>(null)
  const [waiting, setWaiting] = useState<MaterialRequestQueueOp[]>([])

  // This job stands in for one another company shared with us. A request
  // normally goes to OUR office; when the GC furnishes material on that job it
  // can be sent onto their jobsite instead, and their status shows here.
  const { target } = useForwardTarget(projectId)
  const [sendAlso, setSendAlso] = useState<boolean | null>(null)
  const willSend = !!target && (sendAlso ?? target.defaults.material_requests)
  const [sendingId, setSendingId] = useState<number | null>(null)
  const [copies, setCopies] = useState<Record<number, ForwardedRequest>>({})

  async function sendAcross(ids: number[], quiet: boolean) {
    let ok = 0; let firstErr: string | null = null; let warning: string | null = null; let org = target?.ownerOrgName || ''
    for (const id of ids) {
      setSendingId(id)
      try {
        const res = await forwardToSharedJobsite('material_requests', id)
        ok++; org = res.ownerOrgName; warning ||= res.warning
      } catch (e: any) {
        firstErr ||= e?.message || 'Unknown error'
      }
    }
    setSendingId(null)
    if (firstErr) Alert.alert(t('sendFailedTitle'), t('sendFailed', { org, reason: firstErr }))
    else if (!quiet) flash(warning ? `${t('sentTo', { org })}. ${warning}` : t('sentTo', { org }))
  }

  const load = useCallback(async () => {
    const { data: { session } } = await supabase.auth.getSession()
    const myId = session?.user?.id || null
    setUid(myId)
    pendingMaterialRequests(projectId).then(setWaiting).catch(() => {})

    const applyRole = (r: string | null) => {
      setRole(r)
      setIsManager(r === 'manager' || r === 'owner' || r === 'warehouse')
    }
    // No signal: what this phone saw last time, said so on screen.
    const restore = async (): Promise<boolean> => {
      if (!myId) return false
      const c = await readScreenCache<MatReqCache>('material_requests', myId, projectId)
      if (!c) return false
      setRows(c.data.rows); setNames(c.data.names); applyRole(c.data.role)
      setOfflineSince(c.saved_at)
      return true
    }

    try {
      if (!(await isOnline()) && (await restore())) return
      let r: string | null = null
      if (myId) {
        const { data: prof } = await supabase.from('profiles').select('role').eq('id', myId).single()
        r = (prof as any)?.role ?? null
        applyRole(r)
      }
      const { data, error } = await supabase.from('material_requests').select('*').eq('project_id', projectId).order('created_at', { ascending: false })
      if (error && isNetworkError(error) && (await restore())) return
      const list = (data as Req[]) || []
      setRows(list)
      setOfflineSince(null)
      let nameMap: Record<string, string> = {}
      const ids = [...new Set(list.map(r => r.requested_by).filter(Boolean) as string[])]
      if (ids.length) {
        const { data: profs } = await supabase.from('profiles').select('id, full_name').in('id', ids)
        nameMap = Object.fromEntries(((profs as any[]) || []).map(p => [p.id, p.full_name]))
        setNames(nameMap)
      }
      if (myId && !error) saveScreenCache<MatReqCache>('material_requests', myId, projectId, { rows: list, names: nameMap, role: r })
      setCopies(await loadForwardedMaterialRequests(list))
    } catch (e: any) {
      // A dropped connection mid-load used to leave the spinner up for good.
      if (!(isNetworkError(e) && (await restore()))) flash(e?.message || t('noSignalShort'))
    } finally {
      setLoading(false)
    }
  }, [projectId])

  useEffect(() => { load() }, [load])

  // Follow the queue; reload once a saved list has gone through.
  useEffect(() => {
    let before = -1
    return subscribePending(() => {
      pendingMaterialRequests(projectId).then((ops) => {
        setWaiting(ops)
        if (before > ops.length) load()
        before = ops.length
      }).catch(() => {})
    })
  }, [projectId, load])

  function resetItem() {
    setMode('type'); setName(''); setQty('1'); setUnit('EA'); setBarcode(null); setPhotoUri(null); setScanned(false)
    setMaterialId(null); setSearch(''); setCatalogHits([]); setTrade(''); setGroup('')
  }
  function openItem() { resetItem(); setItemOpen(true) }

  async function switchMode(m: Mode) {
    if (m === 'scan' && permission && !permission.granted) {
      const res = await requestPermission()
      if (!res.granted) { flash(t('scanNeedCamera')); return }
    }
    setMode(m); setScanned(false)
  }

  async function onScan({ data }: { data: string }) {
    if (scanned) return
    setScanned(true)
    setBarcode(data)
    // The CATALOG first. A request that resolves to a material carries its unit,
    // its cost and its preferred vendor, and can become a purchase order; one
    // holding a barcode string is a note for someone in the office to decode.
    const { data: mat } = await supabase
      .from('materials').select('id, description, unit')
      .eq('barcode', data).is('deleted_at', null).limit(1).maybeSingle()
    if (mat) {
      setName((mat as any).description || '')
      if ((mat as any).unit) setUnit((mat as any).unit)
      setMaterialId((mat as any).id)
      return
    }
    // Then the warehouse, which is where this looked before the catalog had
    // barcodes at all. Still worth asking: a yard item may be stocked without
    // being a catalog line.
    const { data: found } = await supabase.from('inventory_items').select('name, unit').eq('barcode', data).limit(1).maybeSingle()
    if (found) { setName((found as any).name || ''); if ((found as any).unit) setUnit((found as any).unit) }
  }

  // ── Catalog search, for the Type tab ──
  // Asked of the server as you type rather than by pulling the catalog down:
  // it is a thousand-plus rows, and a phone on site signal should not fetch all
  // of them to pick one. Trade and group narrow it the same way the web
  // estimator's picker does.
  const searchCatalog = useCallback(async (term: string, trade: string, group: string) => {
    const q = term.trim()
    if (q.length < 2 && !trade) { setCatalogHits([]); return }
    let sel = supabase
      .from('materials')
      .select('id, description, unit, trade, group_name, item_code, base_unit_cost')
      .is('deleted_at', null)
      .order('description')
      .limit(25)
    if (q) sel = sel.or(`description.ilike.%${q}%,item_code.ilike.%${q}%`)
    if (trade) sel = sel.eq('trade', trade)
    if (group) sel = sel.eq('group_name', group)
    const { data } = await sel
    setCatalogHits((data as CatalogHit[]) || [])
  }, [])

  function pickCatalog(m: CatalogHit) {
    setName(m.description || '')
    if (m.unit) setUnit(m.unit)
    setMaterialId(m.id)
    setCatalogHits([])
    setSearch('')
  }

  async function pickPhoto(source: 'camera' | 'library') {
    const perm = source === 'camera'
      ? await ImagePicker.requestCameraPermissionsAsync()
      : await ImagePicker.requestMediaLibraryPermissionsAsync()
    if (!perm.granted) { flash(t('scanNeedCamera')); return }
    const result = source === 'camera'
      ? await launchCameraShrunk({ quality: 0.6 })
      : await launchLibraryShrunk({ quality: 0.6, mediaTypes: ImagePicker.MediaTypeOptions.Images })
    if (result.canceled || !result.assets?.length) return
    setPhotoUri(result.assets[0].uri)
  }

  function addToDraft() {
    if (!name.trim() && !barcode && !photoUri) { flash(t('matReqNeedItem')); return }
    const n = Number(qty)
    if (!n || n <= 0) { flash(t('matReqQtyRequired')); return }
    setDraft(d => [...d, { key: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`, name: name.trim(), qty, unit: unit.trim() || 'EA', barcode, photoUri, materialId }])
    setItemOpen(false)
  }

  async function uploadPhoto(uri: string): Promise<string | null> {
    try {
      const resp = await fetch(uri)
      const buf = await resp.arrayBuffer()
      const ext = (uri.split('.').pop() || 'jpg').toLowerCase()
      const path = `${projectId}/${Date.now()}-${Math.random().toString(36).slice(2, 7)}.${ext}`
      const { error } = await supabase.storage.from(PHOTO_BUCKET).upload(path, buf, { contentType: 'image/jpeg', upsert: false })
      if (error) return null
      return supabase.storage.from(PHOTO_BUCKET).getPublicUrl(path).data.publicUrl
    } catch { return null }
  }

  async function submitRequest() {
    if (draft.length === 0) { flash(t('matReqNeedItem')); return }
    setSubmitting(true)
    const batchId = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
    const noteVal = note.trim() || null

    // No signal: keep the whole list, photos and all, on the phone.
    const keepOnPhone = async (): Promise<boolean> => {
      if (!uid) return false
      await queueMaterialRequest({
        userId: uid, projectId, batchId, forward: !!(target && willSend),
        lines: draft.map(it => ({
          item_name: it.name || (it.barcode ? `Barcode ${it.barcode}` : t('matReqPhotoItem')),
          qty: Number(it.qty) || 1, unit: it.unit || 'EA', note: noteVal,
          barcode: it.barcode, material_id: it.materialId ?? null, photoUri: it.photoUri,
        })),
      })
      setWaiting(await pendingMaterialRequests(projectId))
      setDraft([]); setNote(''); setBuilding(false)
      Alert.alert(t('savedOfflineTitle'), t('savedOfflineBody'))
      return true
    }
    try {
      if (!(await isOnline()) && (await keepOnPhone())) { setSubmitting(false); return }
    } catch (e: any) {
      setSubmitting(false); flash(e?.message || t('noSignalShort')); return
    }

    const rowsToInsert: any[] = []
    for (const it of draft) {
      let photo_url: string | null = null
      if (it.photoUri) photo_url = await uploadPhoto(it.photoUri)
      rowsToInsert.push({
        project_id: projectId,
        item_name: it.name || (it.barcode ? `Barcode ${it.barcode}` : t('matReqPhotoItem')),
        qty: Number(it.qty) || 1, unit: it.unit || 'EA',
        note: noteVal, barcode: it.barcode, photo_url, batch_id: batchId, requested_by: uid,
        // The whole point of picking from the catalog: the office gets a row
        // that knows its unit, its cost and its preferred vendor.
        material_id: it.materialId ?? null,
      })
    }
    // A photo that could not go up (signal dropped) is not dropped any more:
    // the whole list waits on the phone instead.
    const photoLost = draft.some((it, i) => it.photoUri && !rowsToInsert[i].photo_url)
    if (photoLost && !(await isOnline())) {
      try { await keepOnPhone() } finally { setSubmitting(false) }
      return
    }
    const { data: inserted, error } = await supabase.from('material_requests').insert(rowsToInsert).select('id')
    if (error && isNetworkError(error)) {
      try { if (await keepOnPhone()) return } catch { /* fall through */ } finally { setSubmitting(false) }
    }
    setSubmitting(false)
    if (error) { flash(error.message); return }
    setDraft([]); setNote(''); setBuilding(false)
    const ids = ((inserted as any[]) || []).map(r => r.id as number)
    if (target && willSend && ids.length) {
      await sendAcross(ids, false)
    } else {
      flash(t('matReqSubmitted'))
    }
    load()
  }

  async function setStatus(req: Req, status: Req['status']) {
    const patch: any = { status, updated_at: new Date().toISOString(), handled_by: uid }
    if (status === 'fulfilled') patch.fulfilled_at = new Date().toISOString()
    const { error } = await supabase.from('material_requests').update(patch).eq('id', req.id)
    if (error) { flash(error.message); return }
    load()
  }

  // Manager/owner/warehouse can edit any request; the requester can edit their own while still 'requested'.
  const canEdit = (req: Req) => isManager || (req.requested_by === uid && req.status === 'requested')
  // Delete is manager/owner only (matches the material_requests delete RLS).
  const canDelete = isManagerRole(role)

  function openEdit(req: Req) {
    setEditing(req)
    setEditName(req.item_name || '')
    setEditQty(String(req.qty ?? '1'))
    setEditUnit(req.unit || 'EA')
    setEditNote(req.note || '')
  }
  async function saveEdit() {
    if (!editing) return
    const name = editName.trim()
    const n = Number(editQty)
    if (!name) { flash(t('matReqNeedItem')); return }
    if (!n || n <= 0) { flash(t('matReqQtyRequired')); return }
    setSavingEdit(true)
    const { error } = await supabase.from('material_requests')
      .update({ item_name: name, qty: n, unit: editUnit.trim() || 'EA', note: editNote.trim() || null, updated_at: new Date().toISOString() })
      .eq('id', editing.id)
    setSavingEdit(false)
    if (error) { flash(error.message); return }
    const wasForwarded = !!editing.forwarded_to_id
    setEditing(null); flash(t('matReqSaved'))
    // An edit to a request already over there follows it quietly.
    if (wasForwarded && target) await sendAcross([editing.id], true)
    load()
  }
  function deleteReq(req: Req) {
    Alert.alert(t('matReqDeleteTitle'), t('matReqDeleteMsg'), [
      { text: t('cancel'), style: 'cancel' },
      { text: t('delete'), style: 'destructive', onPress: async () => {
        const { error } = await supabase.from('material_requests').delete().eq('id', req.id)
        if (error) { flash(error.message); return }
        flash(t('matReqDeleted')); load()
      } },
    ])
  }

  if (loading) {
    return (
      <SafeAreaView style={{ flex: 1, backgroundColor: COLORS.background, justifyContent: 'center', alignItems: 'center' }}>
        <ActivityIndicator size="large" color={COLORS.teal} />
        <Text style={{ marginTop: 12, color: COLORS.text }}>{t('matReqLoading')}</Text>
      </SafeAreaView>
    )
  }

  return (
    <SafeAreaView style={{ flex: 1, backgroundColor: COLORS.background }}>
      <ScrollView contentContainerStyle={{ padding: 18 }}>
        <View style={{ backgroundColor: COLORS.card, borderRadius: 20, padding: 18, borderWidth: 1, borderColor: COLORS.border, marginBottom: 16 }}>
          <Text style={{ fontSize: 22, fontWeight: '800', color: COLORS.navy }}>{t('matReqTitle')}</Text>
          <Text style={{ color: COLORS.subtext, marginTop: 2 }}>{t('matReqSubtitle')}</Text>
          <Pressable onPress={() => { setBuilding(v => !v); if (building) { setDraft([]); setNote('') } }}
            style={{ marginTop: 14, backgroundColor: building ? COLORS.background : COLORS.navy, borderRadius: 12, paddingVertical: 12, alignItems: 'center', borderWidth: 1, borderColor: building ? COLORS.border : COLORS.navy }}>
            <Text style={{ color: building ? COLORS.navy : 'white', fontWeight: '800' }}>{building ? t('cancel') : t('matReqNew')}</Text>
          </Pressable>
        </View>

        {building && (
          <View style={{ backgroundColor: COLORS.card, borderRadius: 16, padding: 16, borderWidth: 1, borderColor: COLORS.border, marginBottom: 16 }}>
            {/* Draft item list */}
            {draft.length === 0 ? (
              <Text style={{ color: COLORS.subtext, textAlign: 'center', paddingVertical: 14 }}>{t('matReqEmptyList')}</Text>
            ) : draft.map((it, idx) => (
              <View key={it.key} style={{ flexDirection: 'row', alignItems: 'center', gap: 10, paddingVertical: 8, borderBottomWidth: idx < draft.length - 1 ? 1 : 0, borderBottomColor: COLORS.border }}>
                {it.photoUri
                  ? <Image source={{ uri: it.photoUri }} style={{ width: 42, height: 42, borderRadius: 8 }} />
                  : <View style={{ width: 42, height: 42, borderRadius: 8, backgroundColor: COLORS.background, alignItems: 'center', justifyContent: 'center' }}>
                      <MaterialCommunityIcons name={it.barcode ? 'barcode' : 'package-variant'} size={22} color={COLORS.subtext} />
                    </View>}
                <View style={{ flex: 1 }}>
                  <Text style={{ color: COLORS.navy, fontWeight: '700' }}>{it.name || (it.barcode ? `Barcode ${it.barcode}` : t('matReqPhotoItem'))}</Text>
                  <Text style={{ color: COLORS.subtext, fontSize: 13 }}>{Number(it.qty).toLocaleString('en-US')} {it.unit}</Text>
                </View>
                <Pressable onPress={() => setDraft(d => d.filter(x => x.key !== it.key))} hitSlop={8}>
                  <Ionicons name="trash-outline" size={20} color="#B91C1C" />
                </Pressable>
              </View>
            ))}

            <Pressable onPress={openItem} style={{ marginTop: 12, borderWidth: 1, borderColor: COLORS.teal, borderRadius: 12, paddingVertical: 12, alignItems: 'center', flexDirection: 'row', justifyContent: 'center', gap: 8 }}>
              <Ionicons name="add-circle-outline" size={20} color={COLORS.teal} />
              <Text style={{ color: COLORS.teal, fontWeight: '800' }}>{t('matReqAddItem')}</Text>
            </Pressable>

            <Text style={{ fontWeight: '700', color: COLORS.navy, fontSize: 13, marginTop: 16, marginBottom: 5 }}>{t('matReqNote')}</Text>
            <TextInput style={[inputStyle, { minHeight: 60, textAlignVertical: 'top' }]} value={note} onChangeText={setNote} placeholder={t('matReqNotePlaceholder')} placeholderTextColor={COLORS.subtext} multiline />
            <HoldToTalk onText={(said) => setNote(n => n.trim() ? `${n.trim()} ${said}` : said)} />

            {target && (
              <Pressable
                onPress={() => setSendAlso(!willSend)}
                style={{ flexDirection: 'row', alignItems: 'center', gap: 12, backgroundColor: '#F8F2FA', borderWidth: 1, borderColor: '#E1BEE7', borderRadius: 12, paddingHorizontal: 12, paddingVertical: 10, marginTop: 12 }}
              >
                <View style={{ flex: 1 }}>
                  <Text style={{ color: '#4A148C', fontWeight: '800', fontSize: 14 }}>{t('askToSupply', { org: target.ownerOrgName })}</Text>
                  <Text style={{ color: '#6A1B9A', fontSize: 12, marginTop: 2, lineHeight: 16 }}>{t('askToSupplyHint')}</Text>
                </View>
                <Switch value={willSend} onValueChange={v => setSendAlso(v)} trackColor={{ true: '#7B1FA2', false: '#CBD5E1' }} thumbColor="white" />
              </Pressable>
            )}
            <Pressable onPress={submitRequest} disabled={submitting || draft.length === 0}
              style={{ marginTop: 14, backgroundColor: COLORS.teal, borderRadius: 12, paddingVertical: 14, alignItems: 'center', opacity: (submitting || draft.length === 0) ? 0.5 : 1 }}>
              <Text style={{ color: 'white', fontWeight: '800' }}>{submitting ? '…' : `${t('matReqSubmitList')} (${draft.length})`}</Text>
            </Pressable>
          </View>
        )}

        {offlineSince ? (
          <View style={{ backgroundColor: COLORS.navySoft, borderRadius: 14, padding: 12, marginBottom: 12, flexDirection: 'row', gap: 8, alignItems: 'center' }}>
            <Ionicons name="cloud-offline-outline" size={20} color={COLORS.navy} />
            <Text style={{ flex: 1, color: COLORS.navy, fontSize: 13, fontWeight: '600' }}>
              {t('listOfflineNote', { time: new Date(offlineSince).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) })}
            </Text>
          </View>
        ) : null}

        {waiting.length > 0 ? (
          <View style={{ marginBottom: 12 }}>
            <Text style={{ color: COLORS.subtext, fontSize: 13, fontWeight: '700', textTransform: 'uppercase', letterSpacing: 0.5, marginBottom: 6 }}>
              {t('waitingToSend')}
            </Text>
            {waiting.flatMap(op => op.payload.lines.map((l, i) => (
              <View key={`${op.id}-${i}`} style={{ backgroundColor: COLORS.card, borderRadius: 16, padding: 14, marginBottom: 8, borderWidth: 1, borderColor: COLORS.border, borderStyle: 'dashed', flexDirection: 'row', gap: 10, alignItems: 'center' }}>
                <MaterialCommunityIcons name={l.photo ? 'image-outline' : l.barcode ? 'barcode' : 'package-variant'} size={22} color={COLORS.navy} />
                <View style={{ flex: 1 }}>
                  <Text style={{ fontWeight: '800', color: COLORS.navy, fontSize: 15 }}>{l.item_name}</Text>
                  <Text style={{ color: COLORS.text, fontSize: 13 }}>{Number(l.qty).toLocaleString('en-US')} {l.unit}</Text>
                  <Text style={{ color: COLORS.navy, fontSize: 13, fontWeight: '700', marginTop: 2 }}>{t('willSendWithSignal')}</Text>
                </View>
              </View>
            )))}
          </View>
        ) : null}

        {rows.length === 0 && waiting.length === 0 ? (
          <View style={{ alignItems: 'center', padding: 30 }}>
            <MaterialCommunityIcons name="package-variant" size={48} color={COLORS.border} />
            <Text style={{ color: COLORS.subtext, marginTop: 10 }}>{t('matReqNone')}</Text>
          </View>
        ) : rows.map(req => {
          const s = STATUS[req.status] || STATUS.requested
          return (
            <View key={req.id} style={{ backgroundColor: COLORS.card, borderRadius: 16, padding: 16, borderWidth: 1, borderColor: COLORS.border, marginBottom: 12 }}>
              <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                <View style={{ backgroundColor: s.bg, borderRadius: 999, paddingHorizontal: 10, paddingVertical: 3 }}>
                  <Text style={{ color: s.fg, fontWeight: '800', fontSize: 11 }}>{t(s.key)}</Text>
                </View>
                <Text style={{ fontWeight: '800', color: COLORS.navy, fontSize: 16, flexShrink: 1 }}>{req.item_name}</Text>
              </View>
              {req.photo_url ? <SignedImage bucket={PHOTO_BUCKET} value={req.photo_url} style={{ width: '100%', height: 160, borderRadius: 10, marginTop: 8 }} resizeMode="cover" /> : null}
              <Text style={{ color: COLORS.text, marginTop: 6, fontWeight: '700' }}>{Number(req.qty).toLocaleString('en-US')} {req.unit}</Text>
              {req.barcode ? <Text style={{ color: COLORS.subtext, fontSize: 12, marginTop: 2 }}>🔖 {req.barcode}</Text> : null}
              {req.note ? <Text style={{ color: COLORS.subtext, marginTop: 4, lineHeight: 20 }}>{req.note}</Text> : null}
              <Text style={{ color: COLORS.subtext, fontSize: 12, marginTop: 6 }}>
                {t('matReqRequestedBy')} {names[req.requested_by || ''] || req.author_name || '—'}{req.author_org && !names[req.requested_by || ''] ? ` (${req.author_org})` : ''} · {new Date(req.created_at).toLocaleDateString()}
              </Text>

              {target && req.status !== 'cancelled' && (
                <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8, marginTop: 8, flexWrap: 'wrap' }}>
                  {req.forwarded_to_id ? (
                    <View style={{ backgroundColor: '#F3E5F5', borderRadius: 999, paddingHorizontal: 10, paddingVertical: 4 }}>
                      <Text style={{ color: '#4A148C', fontWeight: '800', fontSize: 11 }}>
                        ✓ {t('sentTo', { org: target.ownerOrgName })}
                        {copies[req.id] ? ` · ${t((STATUS[copies[req.id].status] || STATUS.requested).key)}` : ''}
                      </Text>
                    </View>
                  ) : (canEdit(req) ? (
                    <Pressable onPress={() => sendAcross([req.id], false).then(load)} disabled={sendingId === req.id}
                      style={{ backgroundColor: '#7B1FA2', borderRadius: 10, paddingVertical: 8, paddingHorizontal: 14, opacity: sendingId === req.id ? 0.6 : 1 }}>
                      <Text style={{ color: 'white', fontWeight: '800', fontSize: 13 }}>
                        {sendingId === req.id ? t('sending') : t('sendNowTo', { org: target.ownerOrgName })}
                      </Text>
                    </Pressable>
                  ) : null)}
                </View>
              )}

              {isManager && req.status !== 'fulfilled' && req.status !== 'cancelled' && (
                <View style={{ flexDirection: 'row', gap: 8, marginTop: 10, flexWrap: 'wrap' }}>
                  {req.status === 'requested' && <SmallBtn label={t('matReqMarkOrdered')} onPress={() => setStatus(req, 'ordered')} />}
                  <SmallBtn label={t('matReqFulfill')} color="#166534" onPress={() => setStatus(req, 'fulfilled')} />
                  <SmallBtn label={t('matReqCancel')} color="#B91C1C" onPress={() => setStatus(req, 'cancelled')} />
                </View>
              )}

              {(canEdit(req) || canDelete) && (
                <View style={{ flexDirection: 'row', gap: 8, marginTop: 8, flexWrap: 'wrap' }}>
                  {canEdit(req) && <SmallBtn label={t('edit')} onPress={() => openEdit(req)} />}
                  {canDelete && <SmallBtn label={t('delete')} color="#B91C1C" onPress={() => deleteReq(req)} />}
                </View>
              )}
            </View>
          )
        })}
      </ScrollView>

      {/* Add-item modal: type / scan / photo */}
      <Modal visible={itemOpen} transparent animationType="slide" onRequestClose={() => setItemOpen(false)}>
        <View style={{ flex: 1, backgroundColor: 'rgba(0,0,0,0.5)', justifyContent: 'flex-end' }}>
          <View style={{ backgroundColor: COLORS.card, borderTopLeftRadius: 26, borderTopRightRadius: 26, maxHeight: '90%' }}>
            <ScrollView contentContainerStyle={{ padding: 20 }} keyboardShouldPersistTaps="handled">
              <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginBottom: 16 }}>
                <Text style={{ fontSize: 20, fontWeight: '900', color: COLORS.navy }}>{t('matReqAddItem')}</Text>
                <Pressable onPress={() => setItemOpen(false)} hitSlop={16} style={{ minWidth: 44, minHeight: 44, alignItems: 'flex-end', justifyContent: 'center' }}><Ionicons name="close" size={26} color={COLORS.subtext} /></Pressable>
              </View>

              {/* Mode tabs */}
              <View style={{ flexDirection: 'row', backgroundColor: COLORS.background, borderRadius: 12, padding: 4, marginBottom: 16 }}>
                {(['type', 'scan', 'photo'] as Mode[]).map(m => (
                  <Pressable key={m} onPress={() => switchMode(m)} style={{ flex: 1, paddingVertical: 10, borderRadius: 9, backgroundColor: mode === m ? COLORS.navy : 'transparent', alignItems: 'center' }}>
                    <Text style={{ color: mode === m ? 'white' : COLORS.subtext, fontWeight: '800', fontSize: 13 }}>
                      {m === 'type' ? t('matReqType') : m === 'scan' ? t('matReqScan') : t('matReqPhoto')}
                    </Text>
                  </Pressable>
                ))}
              </View>

              {mode === 'scan' && (
                <View style={{ marginBottom: 14 }}>
                  {!scanned ? (
                    <View style={{ height: 220, borderRadius: 14, overflow: 'hidden', backgroundColor: '#000' }}>
                      {permission?.granted ? (
                        <CameraView style={{ flex: 1 }} facing="back" onBarcodeScanned={onScan}
                          barcodeScannerSettings={{ barcodeTypes: ['upc_a', 'upc_e', 'ean13', 'ean8', 'code128', 'code39'] }}>
                          <View style={{ flex: 1, justifyContent: 'center', alignItems: 'center' }}>
                            <View style={{ width: 200, height: 110, borderWidth: 3, borderColor: '#fff', borderRadius: 12 }} />
                            <Text style={{ color: '#fff', marginTop: 10, fontWeight: '700', backgroundColor: 'rgba(0,0,0,0.4)', paddingHorizontal: 10, paddingVertical: 4, borderRadius: 8 }}>{t('scanAim')}</Text>
                          </View>
                        </CameraView>
                      ) : (
                        <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center' }}>
                          <Pressable onPress={() => switchMode('scan')} style={{ backgroundColor: COLORS.navy, borderRadius: 10, paddingHorizontal: 18, paddingVertical: 11 }}>
                            <Text style={{ color: '#fff', fontWeight: '800' }}>{t('scanGrant')}</Text>
                          </Pressable>
                        </View>
                      )}
                    </View>
                  ) : (
                    <View style={{ backgroundColor: COLORS.tealSoft, borderRadius: 12, padding: 14, flexDirection: 'row', alignItems: 'center', gap: 10 }}>
                      <MaterialCommunityIcons name="barcode-scan" size={26} color={COLORS.teal} />
                      <View style={{ flex: 1 }}>
                        <Text style={{ color: COLORS.teal, fontWeight: '800' }}>{t('matReqScanned')}</Text>
                        <Text style={{ color: COLORS.text }}>{barcode}</Text>
                      </View>
                      <Pressable onPress={() => { setScanned(false); setBarcode(null) }}>
                        <Text style={{ color: COLORS.navy, fontWeight: '800' }}>{t('scanAgain')}</Text>
                      </Pressable>
                    </View>
                  )}
                </View>
              )}

              {mode === 'photo' && (
                <View style={{ marginBottom: 14 }}>
                  {photoUri ? (
                    <View>
                      <Image source={{ uri: photoUri }} style={{ width: '100%', height: 200, borderRadius: 12 }} resizeMode="cover" />
                      <Pressable onPress={() => setPhotoUri(null)} style={{ marginTop: 8, alignSelf: 'flex-start' }}>
                        <Text style={{ color: '#B91C1C', fontWeight: '700' }}>{t('matReqRemovePhoto')}</Text>
                      </Pressable>
                    </View>
                  ) : (
                    <View style={{ flexDirection: 'row', gap: 10 }}>
                      <Pressable onPress={() => pickPhoto('camera')} style={{ flex: 1, borderWidth: 1, borderColor: COLORS.border, borderRadius: 12, paddingVertical: 16, alignItems: 'center', gap: 6 }}>
                        <Ionicons name="camera-outline" size={26} color={COLORS.navy} />
                        <Text style={{ color: COLORS.navy, fontWeight: '700', fontSize: 13 }}>{t('matReqTakePhoto')}</Text>
                      </Pressable>
                      <Pressable onPress={() => pickPhoto('library')} style={{ flex: 1, borderWidth: 1, borderColor: COLORS.border, borderRadius: 12, paddingVertical: 16, alignItems: 'center', gap: 6 }}>
                        <Ionicons name="images-outline" size={26} color={COLORS.navy} />
                        <Text style={{ color: COLORS.navy, fontWeight: '700', fontSize: 13 }}>{t('matReqChoosePhoto')}</Text>
                      </Pressable>
                    </View>
                  )}
                </View>
              )}

              {/* Catalog search. Free text still works underneath — the field
                  will always need something the catalog has never heard of, and
                  refusing that just sends people back to the phone. Picking a
                  match is what lets the request become a purchase order. */}
              {mode === 'type' && (
                <View style={{ marginBottom: 14 }}>
                  <Text style={{ fontWeight: '700', color: COLORS.navy, fontSize: 13, marginBottom: 5 }}>Search the catalog</Text>
                  <TextInput
                    style={inputStyle}
                    value={search}
                    onChangeText={(v) => { setSearch(v); searchCatalog(v, trade, group) }}
                    placeholder={t('typeTwoLetters')}
                    placeholderTextColor={COLORS.subtext}
                    autoCorrect={false}
                  />
                  {(trade || catalogHits.length > 0) && (
                    <ScrollView horizontal showsHorizontalScrollIndicator={false} style={{ marginTop: 8 }}>
                      {['', ...TRADES].map(tr => (
                        <Pressable key={tr || 'all'}
                          onPress={() => { setTrade(tr); setGroup(''); searchCatalog(search, tr, '') }}
                          style={{ paddingHorizontal: 12, paddingVertical: 6, borderRadius: 100, marginRight: 6, backgroundColor: trade === tr ? COLORS.navy : COLORS.card, borderWidth: 1, borderColor: trade === tr ? COLORS.navy : COLORS.border }}>
                          <Text style={{ color: trade === tr ? 'white' : COLORS.text, fontWeight: '700', fontSize: 12 }}>
                            {tr ? tr.replace(/_/g, ' ') : 'All trades'}
                          </Text>
                        </Pressable>
                      ))}
                    </ScrollView>
                  )}
                  {catalogHits.length > 0 && (
                    <View style={{ marginTop: 8, borderWidth: 1, borderColor: COLORS.border, borderRadius: 12, overflow: 'hidden' }}>
                      {catalogHits.map(m => (
                        <Pressable key={m.id} onPress={() => pickCatalog(m)}
                          style={{ paddingHorizontal: 12, paddingVertical: 10, borderBottomWidth: 1, borderBottomColor: COLORS.border, backgroundColor: 'white' }}>
                          <Text style={{ color: COLORS.text, fontWeight: '700' }} numberOfLines={2}>{m.description}</Text>
                          <Text style={{ color: COLORS.subtext, fontSize: 12, marginTop: 2 }}>
                            {[m.item_code, m.group_name, m.unit].filter(Boolean).join(' · ')}
                          </Text>
                        </Pressable>
                      ))}
                    </View>
                  )}
                  {materialId != null && (
                    <View style={{ marginTop: 8, flexDirection: 'row', alignItems: 'center', gap: 8, backgroundColor: COLORS.tealSoft, borderRadius: 10, paddingHorizontal: 10, paddingVertical: 8 }}>
                      <MaterialCommunityIcons name="check-circle-outline" size={18} color={COLORS.teal} />
                      <Text style={{ color: COLORS.teal, fontWeight: '800', flex: 1 }}>{t('fromTheCatalog')} — the office gets the price and vendor</Text>
                      <Pressable onPress={() => setMaterialId(null)}>
                        <Text style={{ color: COLORS.navy, fontWeight: '800' }}>Clear</Text>
                      </Pressable>
                    </View>
                  )}
                </View>
              )}

              {/* Name — always available (optional when a barcode/photo is attached). */}
              <Text style={{ fontWeight: '700', color: COLORS.navy, fontSize: 13, marginBottom: 5 }}>
                {mode === 'type' ? t('matReqMaterial') : t('matReqOptionalName')}
              </Text>
              <TextInput style={inputStyle} value={name} onChangeText={setName} placeholder={t('matReqMaterialPlaceholder')} placeholderTextColor={COLORS.subtext} />

              <View style={{ flexDirection: 'row', gap: 12, marginTop: 12 }}>
                <View style={{ flex: 1 }}>
                  <Text style={{ fontWeight: '700', color: COLORS.navy, fontSize: 13, marginBottom: 5 }}>{t('matReqQty')}</Text>
                  <TextInput style={inputStyle} value={qty} onChangeText={setQty} keyboardType="numeric" placeholderTextColor={COLORS.subtext} />
                </View>
                <View style={{ flex: 1 }}>
                  <Text style={{ fontWeight: '700', color: COLORS.navy, fontSize: 13, marginBottom: 5 }}>{t('matReqUnit')}</Text>
                  <TextInput style={inputStyle} value={unit} onChangeText={setUnit} placeholderTextColor={COLORS.subtext} />
                </View>
              </View>

              <Pressable onPress={addToDraft} style={{ marginTop: 18, backgroundColor: COLORS.navy, borderRadius: 12, paddingVertical: 14, alignItems: 'center' }}>
                <Text style={{ color: 'white', fontWeight: '800' }}>{t('matReqAddToList')}</Text>
              </Pressable>
            </ScrollView>
          </View>
        </View>
      </Modal>

      {/* Edit request modal */}
      <Modal visible={!!editing} transparent animationType="slide" onRequestClose={() => setEditing(null)}>
        <View style={{ flex: 1, backgroundColor: 'rgba(0,0,0,0.5)', justifyContent: 'flex-end' }}>
          <View style={{ backgroundColor: COLORS.card, borderTopLeftRadius: 26, borderTopRightRadius: 26, maxHeight: '90%' }}>
            <ScrollView contentContainerStyle={{ padding: 20 }} keyboardShouldPersistTaps="handled">
              <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginBottom: 16 }}>
                <Text style={{ fontSize: 20, fontWeight: '900', color: COLORS.navy }}>{t('matReqEditTitle')}</Text>
                <Pressable onPress={() => setEditing(null)} hitSlop={16} style={{ minWidth: 44, minHeight: 44, alignItems: 'flex-end', justifyContent: 'center' }}><Ionicons name="close" size={26} color={COLORS.subtext} /></Pressable>
              </View>

              <Text style={{ fontWeight: '700', color: COLORS.navy, fontSize: 13, marginBottom: 5 }}>{t('matReqMaterial')}</Text>
              <TextInput style={inputStyle} value={editName} onChangeText={setEditName} placeholder={t('matReqMaterialPlaceholder')} placeholderTextColor={COLORS.subtext} />

              <View style={{ flexDirection: 'row', gap: 12, marginTop: 12 }}>
                <View style={{ flex: 1 }}>
                  <Text style={{ fontWeight: '700', color: COLORS.navy, fontSize: 13, marginBottom: 5 }}>{t('matReqQty')}</Text>
                  <TextInput style={inputStyle} value={editQty} onChangeText={setEditQty} keyboardType="numeric" placeholderTextColor={COLORS.subtext} />
                </View>
                <View style={{ flex: 1 }}>
                  <Text style={{ fontWeight: '700', color: COLORS.navy, fontSize: 13, marginBottom: 5 }}>{t('matReqUnit')}</Text>
                  <TextInput style={inputStyle} value={editUnit} onChangeText={setEditUnit} placeholderTextColor={COLORS.subtext} />
                </View>
              </View>

              <Text style={{ fontWeight: '700', color: COLORS.navy, fontSize: 13, marginTop: 12, marginBottom: 5 }}>{t('matReqNote')}</Text>
              <TextInput style={[inputStyle, { minHeight: 60, textAlignVertical: 'top' }]} value={editNote} onChangeText={setEditNote} placeholder={t('matReqNotePlaceholder')} placeholderTextColor={COLORS.subtext} multiline />

              <Pressable onPress={saveEdit} disabled={savingEdit} style={{ marginTop: 18, backgroundColor: COLORS.teal, borderRadius: 12, paddingVertical: 14, alignItems: 'center', opacity: savingEdit ? 0.5 : 1 }}>
                <Text style={{ color: 'white', fontWeight: '800' }}>{savingEdit ? '…' : t('matReqSaveChanges')}</Text>
              </Pressable>
            </ScrollView>
          </View>
        </View>
      </Modal>

      {toast ? (
        <View style={{ position: 'absolute', bottom: 30, left: 20, right: 20, backgroundColor: COLORS.navy, borderRadius: 12, padding: 14, alignItems: 'center' }}>
          <Text style={{ color: 'white', fontWeight: '700' }}>{toast}</Text>
        </View>
      ) : null}
    </SafeAreaView>
  )
}

const inputStyle = { backgroundColor: COLORS.background, borderRadius: 10, padding: 12, borderWidth: 1, borderColor: COLORS.border, color: COLORS.text, fontSize: 15 } as const

function SmallBtn({ label, onPress, color }: { label: string; onPress: () => void; color?: string }) {
  return (
    <Pressable onPress={onPress} style={{ borderWidth: 1, borderColor: color ? color + '55' : COLORS.border, borderRadius: 10, paddingVertical: 8, paddingHorizontal: 14 }}>
      <Text style={{ color: color || COLORS.navy, fontWeight: '700', fontSize: 13 }}>{label}</Text>
    </Pressable>
  )
}
