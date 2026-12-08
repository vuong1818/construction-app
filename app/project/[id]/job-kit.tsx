import { MaterialCommunityIcons } from '@expo/vector-icons'
import * as ImagePicker from 'expo-image-picker'
import { useLocalSearchParams } from 'expo-router'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { ActivityIndicator, Alert, Image, Linking, Modal, Pressable, ScrollView, Text, TextInput, View } from 'react-native'
import { SafeAreaView } from 'react-native-safe-area-context'
import { WEB_BASE } from '../../../lib/config'
import { useLanguage } from '../../../lib/i18n'
import { isManagerRole } from '../../../lib/roles'
import * as FileSystem from 'expo-file-system/legacy'
import * as Print from 'expo-print'
import * as Sharing from 'expo-sharing'
import { supabase } from '../../../lib/supabase'

import { COLORS } from '../../../lib/theme'
import ImageView from 'react-native-image-viewing'
import { SignedImage } from '../../../components/SignedImage'
import { signedUrl } from '../../../lib/storageUrl'
import { useProjectGrant } from '../../../hooks/useProjectGrant'
import { launchCameraShrunk, launchLibraryShrunk } from '../../../lib/shrinkPhoto'

const JOBKIT_BUCKET = 'jobkit-photos'
// Install phases a step can be tagged with (matches the web editor + report route).
const PHASE_ORDER = ['Underground', 'Rough-in', 'Trim', 'Cutover', 'Final']

// A Job Kit is a per-project scope: Steps → Tasks (with materials + labor) + Tools.
// The crew checks off TASKS as they complete them; the materials list is the aggregated
// pull list from every task. Tools route through inventory check-out.
type Kit = { id: number; title: string | null; scope_of_work: string | null; module_type: string | null }
type Tool = { id: number; project_playbook_id: number; step_id: number | null; name: string; qty: number | null; unit: string | null; equipment_id: number | null }
type Step = { id: number; project_playbook_id: number; title: string | null; category: string | null; sort_order: number | null }
type Task = { id: number; step_id: number; label: string | null; description: string | null; qty: number | null; notes: string | null; instructions: string | null; assigned_team_id: number | null; blocked_by_task_id: number | null }
type TaskMat = { task_id: number; material_id: number | null; description: string | null; unit: string | null; qty: number | null; line_type: string | null }
type TaskPhoto = { id: number; step_check_id: number; photo_url: string; storage_path: string | null; uploaded_by: string | null }
// Org job-kit templates a manager can drop onto this project (add_playbook_to_project).
type Template = { id: number; title: string | null; module_type: string | null }

export default function JobKitScreen() {
  const { id } = useLocalSearchParams<{ id: string }>()
  const projectId = Number(id)
  const { t } = useLanguage()

  const [loading, setLoading] = useState(true)
  // Which of these kits we are actually allowed to sign off. On our own
  // projects: all of them. On a project another company shared with us: only
  // the ones named on the grant, because a tick carries a name and an
  // electrician must not be able to sign off plumbing.
  const { grant, isGranted } = useProjectGrant(Number.isFinite(projectId) ? projectId : undefined)
  const [grantedKitIds, setGrantedKitIds] = useState<Set<number>>(new Set())
  // Whose storage this kit's photos live under. Null on our own jobs; on a
  // shared one it must be the OWNER's org or every path resolves to an object
  // that is not there — which is why the thumbnails came back blank.
  const [fileOwnerOrg, setFileOwnerOrg] = useState<string | null>(null)
  // A 54px thumbnail is proof a photo exists, not a photo anybody can read.
  // Tapping one opens that task's set, swipeable — there was no tap at all
  // before, on any project.
  const [viewer, setViewer] = useState<{ images: { uri: string }[]; index: number } | null>(null)

  async function openPhotos(photos: TaskPhoto[], index: number) {
    const urls = await Promise.all(
      photos.map(ph => signedUrl(JOBKIT_BUCKET, ph.storage_path || ph.photo_url,
        fileOwnerOrg ? { ownerOrg: fileOwnerOrg } : undefined)),
    )
    const images = urls.filter(Boolean).map(uri => ({ uri: uri as string }))
    if (!images.length) return
    setViewer({ images, index: Math.min(index, images.length - 1) })
  }
  useEffect(() => {
    let alive = true
    if (!grant?.id) { setGrantedKitIds(new Set()); return () => { alive = false } }
    ;(async () => {
      const [{ data }, { data: proj }] = await Promise.all([
        supabase.from('project_access_kits').select('project_playbook_id').eq('grant_id', grant.id),
        supabase.from('projects').select('org_id').eq('id', projectId).maybeSingle(),
      ])
      if (!alive) return
      setGrantedKitIds(new Set(((data as any[]) || []).map(r => r.project_playbook_id)))
      setFileOwnerOrg((proj as any)?.org_id ?? null)
    })()
    return () => { alive = false }
  }, [grant?.id])

  const canTickKit = useCallback(
    (kitId: number) => !isGranted || (!!grant?.can_check_tasks && grantedKitIds.has(kitId)),
    [isGranted, grant?.can_check_tasks, grantedKitIds],
  )

  const [kits, setKits] = useState<Kit[]>([])
  const [tools, setTools] = useState<Tool[]>([])
  const [steps, setSteps] = useState<Step[]>([])
  const [tasks, setTasks] = useState<Task[]>([])
  const [taskMats, setTaskMats] = useState<TaskMat[]>([])
  const [taskPhotos, setTaskPhotos] = useState<Map<number, TaskPhoto[]>>(new Map())
  const [checks, setChecks] = useState<Set<string>>(new Set())
  const [uid, setUid] = useState<string | null>(null)
  const [busyPhotoTask, setBusyPhotoTask] = useState<number | null>(null)
  // Teams: the badge says who is responsible, the filter narrows a long kit
  // to the work THIS worker is on. Both read the same two lookups.
  const [teamNames, setTeamNames] = useState<Record<number, string>>({})
  const [myTeamIds, setMyTeamIds] = useState<Set<number>>(new Set())
  const [myTeamOnly, setMyTeamOnly] = useState(false)
  // Equipment photos, so a tool is matched against a picture and not a name.
  const [equipPhotos, setEquipPhotos] = useState<Record<number, string>>({})
  const [isManager, setIsManager] = useState(false)
  const [editMode, setEditMode] = useState(false)
  const [templates, setTemplates] = useState<Template[]>([])
  const [pickerVisible, setPickerVisible] = useState(false)
  const [addingTpl, setAddingTpl] = useState(false)
  // Which kit is open (null = show the pick-list of kits for this project).
  const [selectedKitId, setSelectedKitId] = useState<number | null>(null)
  // Steps collapsed to a one-line summary so a long kit can be scanned at a glance.
  const [collapsedSteps, setCollapsedSteps] = useState<Set<number>>(new Set())
  const toggleStepCollapsed = (stepId: number) =>
    setCollapsedSteps(prev => { const n = new Set(prev); n.has(stepId) ? n.delete(stepId) : n.add(stepId); return n })
  // Tasks expanded to reveal their own materials + note + photos (collapsed by default).
  const [expandedTasks, setExpandedTasks] = useState<Set<number>>(new Set())
  const toggleTaskExpanded = (taskId: number) =>
    setExpandedTasks(prev => { const n = new Set(prev); n.has(taskId) ? n.delete(taskId) : n.add(taskId); return n })

  const load = useCallback(async () => {
    const { data: { session } } = await supabase.auth.getSession()
    const myId = session?.user?.id || null
    setUid(myId)
    let mgr = false
    if (myId) {
      const { data: prof } = await supabase.from('profiles').select('role').eq('id', myId).single()
      mgr = isManagerRole((prof as any)?.role)
      setIsManager(mgr)
    }
    if (mgr) {
      const { data: tpl } = await supabase.from('playbooks').select('id, title, module_type').order('title')
      setTemplates((tpl as Template[]) || [])
    }

    const { data: k } = await supabase
      .from('project_playbooks').select('id, title, scope_of_work, module_type, kind')
      .eq('project_id', projectId).order('created_at', { ascending: false })
    // The field app works off CHECKLIST kits (generated when an estimate is accepted).
    // Fall back to the priced estimate kits when a project has no checklist yet, so
    // in-flight projects don't suddenly show nothing.
    const all = (k as (Kit & { kind?: string })[]) || []
    const checklists = all.filter(x => x.kind === 'checklist' || x.kind === 'general')
    const kitList = (checklists.length ? checklists : all.filter(x => x.kind !== 'checklist' && x.kind !== 'general')) as Kit[]
    setKits(kitList)

    if (!kitList.length) {
      setTools([]); setSteps([]); setTasks([]); setTaskMats([]); setChecks(new Set()); setLoading(false); return
    }
    const ids = kitList.map(x => x.id)
    const [{ data: tl }, { data: sp }, { data: ck }] = await Promise.all([
      supabase.from('project_playbook_tools').select('id, project_playbook_id, step_id, name, qty, unit, equipment_id').in('project_playbook_id', ids).order('sort_order'),
      supabase.from('project_playbook_steps').select('id, project_playbook_id, title, category, sort_order').in('project_playbook_id', ids).order('sort_order'),
      supabase.from('project_playbook_checks').select('item_type, item_id').in('project_playbook_id', ids),
    ])
    setTools((tl as Tool[]) || [])
    const stepList = (sp as Step[]) || []
    setSteps(stepList)
    setChecks(new Set(((ck as any[]) || []).map(c => `${c.item_type}:${c.item_id}`)))

    const stepIds = stepList.map(s => s.id)
    if (stepIds.length) {
      const { data: tk } = await supabase.from('project_playbook_step_checks').select('id, step_id, label, description, qty, notes, instructions, assigned_team_id, blocked_by_task_id').in('step_id', stepIds).order('sort_order')
      const taskList = (tk as Task[]) || []
      setTasks(taskList)
      const taskIds = taskList.map(x => x.id)
      if (taskIds.length) {
        const [{ data: tm }, { data: ph }] = await Promise.all([
          supabase.from('task_materials').select('task_id, material_id, description, unit, qty, line_type').in('task_id', taskIds),
          supabase.from('project_playbook_task_photos').select('id, step_check_id, photo_url, storage_path, uploaded_by').in('step_check_id', taskIds).order('created_at'),
        ])
        setTaskMats((tm as TaskMat[]) || [])
        const pm = new Map<number, TaskPhoto[]>()
        ;((ph as TaskPhoto[]) || []).forEach(p => pm.set(p.step_check_id, [...(pm.get(p.step_check_id) || []), p]))
        setTaskPhotos(pm)
      } else { setTaskMats([]); setTaskPhotos(new Map()) }
    } else { setTasks([]); setTaskMats([]); setTaskPhotos(new Map()) }

    // Team names for the badge, and which teams this worker is on for the
    // filter. Day-labour members carry no user_id, so they never match here —
    // correct, since they have no login to filter for.
    const { data: { user } } = await supabase.auth.getUser()
    const [{ data: tms }, { data: mine }] = await Promise.all([
      supabase.from('teams').select('id, name'),
      user ? supabase.from('team_members').select('team_id').eq('user_id', user.id) : Promise.resolve({ data: [] as any[] }),
    ])
    setTeamNames(Object.fromEntries(((tms as any[]) || []).map(x => [x.id, x.name])))
    setMyTeamIds(new Set(((mine as any[]) || []).map(x => x.team_id)))

    // Photos only for the assets this kit's tools point at.
    const eqIds = Array.from(new Set(((tl as Tool[]) || []).map(x => x.equipment_id).filter((x): x is number => x != null)))
    if (eqIds.length) {
      const { data: eqp } = await supabase.from('equipment').select('id, photo_url').in('id', eqIds)
      setEquipPhotos(Object.fromEntries(((eqp as any[]) || []).filter(e => e.photo_url).map(e => [e.id, e.photo_url])))
    } else { setEquipPhotos({}) }

    setLoading(false)
  }, [projectId])

  useEffect(() => { load() }, [load])

  async function toggleTask(kitId: number, taskId: number) {
    // Without this the tick flips, the policy refuses it, and load() flips it
    // back with no explanation — which reads as the app being broken rather
    // than as the scope it actually is.
    if (!canTickKit(kitId)) {
      Alert.alert(
        'Not your scope',
        `${grant?.owner_org_name || 'The project owner'} did not include this kit in what your company was given. Ask them to add it.`,
      )
      return
    }
    const key = `step_check:${taskId}`
    const has = checks.has(key)
    setChecks(prev => { const n = new Set(prev); has ? n.delete(key) : n.add(key); return n })
    const { error } = has
      ? await supabase.from('project_playbook_checks').delete().eq('project_playbook_id', kitId).eq('item_type', 'step_check').eq('item_id', taskId)
      : await supabase.from('project_playbook_checks').insert({ project_playbook_id: kitId, item_type: 'step_check', item_id: taskId, checked_by: uid })
    if (error) {
      // Order is enforced in the database, so it holds however the tick
      // arrives — this screen, the web, or a queued offline write. The message
      // it sends already names the task being waited on.
      if (error.message?.includes('waits on')) Alert.alert(t('jkOutOfOrder'), error.message)
      load()
    }
  }

  // ── Task photos: pick from camera/library → jobkit-photos bucket → row (mirrors to project photo pot) ──
  async function runPicker(source: 'camera' | 'library'): Promise<{ url: string; path: string }[]> {
    const perm = source === 'camera'
      ? await ImagePicker.requestCameraPermissionsAsync()
      : await ImagePicker.requestMediaLibraryPermissionsAsync()
    if (!perm.granted) { Alert.alert(t('permissionNeeded'), source === 'camera' ? t('allowCamera') : t('allowPhotos')); return [] }
    const result = source === 'camera'
      ? await launchCameraShrunk({ quality: 0.6 })
      : await launchLibraryShrunk({ quality: 0.6, mediaTypes: ImagePicker.MediaTypeOptions.Images, allowsMultipleSelection: true })
    if (result.canceled || !result.assets?.length) return []
    const out: { url: string; path: string }[] = []
    let i = 0
    for (const asset of result.assets) {
      const resp = await fetch(asset.uri)
      const buf = await resp.arrayBuffer()
      const ext = (asset.uri.split('.').pop() || 'jpg').toLowerCase()
      const path = `${projectId}/${Date.now()}-${i++}.${ext}`
      const { error } = await supabase.storage.from(JOBKIT_BUCKET).upload(path, buf, { contentType: asset.mimeType || 'image/jpeg', upsert: false })
      if (error) throw error
      out.push({ url: supabase.storage.from(JOBKIT_BUCKET).getPublicUrl(path).data.publicUrl, path })
    }
    return out
  }
  async function addTaskPhoto(taskId: number) {
    Alert.alert(t('jkAddPhoto'), undefined, [
      { text: t('takePhoto'), onPress: () => doAddTaskPhoto(taskId, 'camera') },
      { text: t('chooseFromLibrary'), onPress: () => doAddTaskPhoto(taskId, 'library') },
      { text: t('cancel'), style: 'cancel' },
    ])
  }
  async function doAddTaskPhoto(taskId: number, source: 'camera' | 'library') {
    setBusyPhotoTask(taskId)
    try {
      const ups = await runPicker(source)
      if (!ups.length) return
      const rows: TaskPhoto[] = []
      for (const up of ups) {
        const { data, error } = await supabase.from('project_playbook_task_photos')
          .insert({ step_check_id: taskId, photo_url: up.url, storage_path: up.path, uploaded_by: uid })
          .select('id, step_check_id, photo_url, storage_path, uploaded_by').single()
        if (error) throw error
        rows.push(data as TaskPhoto)
      }
      setTaskPhotos(prev => { const m = new Map(prev); m.set(taskId, [...(m.get(taskId) || []), ...rows]); return m })
      Alert.alert(t('uploadComplete'), `${rows.length} ${t('photosAdded')}`)
    } catch (e: any) {
      Alert.alert(t('uploadFailed'), e.message || String(e))
    } finally { setBusyPhotoTask(null) }
  }
  function confirmRemovePhoto(photo: TaskPhoto) {
    Alert.alert(t('jkRemovePhoto'), undefined, [
      { text: t('cancel'), style: 'cancel' },
      { text: t('remove'), style: 'destructive', onPress: () => removeTaskPhoto(photo) },
    ])
  }
  async function removeTaskPhoto(photo: TaskPhoto) {
    const { error } = await supabase.from('project_playbook_task_photos').delete().eq('id', photo.id)
    if (error) { Alert.alert(t('saveFailed'), error.message); return }
    if (photo.storage_path) await supabase.storage.from(JOBKIT_BUCKET).remove([photo.storage_path]).catch(() => {})
    setTaskPhotos(prev => { const m = new Map(prev); m.set(photo.step_check_id, (m.get(photo.step_check_id) || []).filter(p => p.id !== photo.id)); return m })
  }

  /**
   * Fetch a server doc and hand it to the share sheet as a real PDF FILE.
   *
   * These used to be Linking.openURL — the document opened in the browser, and
   * saving it meant going through the browser's print dialog and picking
   * "Save as PDF". On a phone that is the wrong tool: what a foreman wants is
   * to send the sheet to the super, drop it in Drive, or text it.
   *
   * printToFileAsync renders the same html to a PDF; the share sheet then
   * offers Files, Drive, Messages, Mail — whatever the phone has.
   */
  const [sharingDoc, setSharingDoc] = useState(false)
  async function shareServerDoc(path: string, filename: string) {
    if (sharingDoc) return
    setSharingDoc(true)
    try {
      const { data: { session } } = await supabase.auth.getSession()
      const token = session?.access_token
      if (!token) { Alert.alert(t('saveFailed'), t('notAuthenticatedShort')); return }

      const res = await fetch(`${WEB_BASE}${path}${path.includes('?') ? '&' : '?'}token=${encodeURIComponent(token)}`)
      if (!res.ok) { Alert.alert(t('saveFailed'), `HTTP ${res.status}`); return }
      const html = await res.text()

      const { uri } = await Print.printToFileAsync({ html, base64: false })
      // printToFileAsync names the file with a uuid; the share sheet shows that
      // name, so rename it to something a person would recognise in Drive.
      let out = uri
      try {
        const dest = `${FileSystem.cacheDirectory}${filename}.pdf`
        await FileSystem.moveAsync({ from: uri, to: dest })
        out = dest
      } catch { /* keep the uuid name rather than fail the share */ }

      if (!(await Sharing.isAvailableAsync())) { Alert.alert(t('saveFailed'), t('couldNotOpen')); return }
      await Sharing.shareAsync(out, { mimeType: 'application/pdf', UTI: 'com.adobe.pdf', dialogTitle: filename })
    } catch (e: any) {
      Alert.alert(t('saveFailed'), e?.message || String(e))
    } finally { setSharingDoc(false) }
  }

  async function exportStep(stepId: number) {
    await shareServerDoc(`/api/portal/step-doc?step=${stepId}`, 'scope-of-work')
  }

  async function exportKitReport(kitId: number, mode?: string) {
    const m = mode ? `&mode=${encodeURIComponent(mode)}` : ''
    const kit = kits.find(k => k.id === kitId)
    const safe = (kit?.title || 'job-kit').replace(/[^a-z0-9]+/gi, '-').replace(/^-+|-+$/g, '').slice(0, 40)
    await shareServerDoc(`/api/portal/kit-doc?pp=${kitId}${m}`, `${safe}-${mode || 'report'}`)
  }
  // Offer the four print docs: task checklist, material checklist, combined
  // (tasks with their materials), and the field results report.
  function chooseKitReport(kitId: number) {
    Alert.alert(t('jkPrint'), t('jkPrintChoose'), [
      { text: t('jkTaskChecklist'), onPress: () => exportKitReport(kitId, 'task_checklist') },
      { text: t('jkMaterialChecklist'), onPress: () => exportKitReport(kitId, 'material_checklist') },
      { text: t('jkStepTools'), onPress: () => exportKitReport(kitId, 'tool_list') },
      { text: t('jkCombinedChecklist'), onPress: () => exportKitReport(kitId, 'combined') },
      { text: t('jkReport'), onPress: () => exportKitReport(kitId, 'report') },
      { text: t('cancel'), style: 'cancel' as const },
    ])
  }

  async function saveTaskNote(task: Task, note: string) {
    if (note === (task.notes || '')) return
    const { error } = await supabase.rpc('set_task_note', { p_task_id: task.id, p_note: note })
    if (error) { Alert.alert(t('saveFailed'), error.message); return }
    setTasks(prev => prev.map(x => x.id === task.id ? { ...x, notes: note } : x))
  }

  async function toggleTool(tool: Tool) {
    if (!canTickKit(tool.project_playbook_id)) {
      Alert.alert(
        'Not your scope',
        `${grant?.owner_org_name || 'The project owner'} did not include this kit in what your company was given.`,
      )
      return
    }
    const key = `tool:${tool.id}`
    const has = checks.has(key)
    setChecks(prev => { const n = new Set(prev); has ? n.delete(key) : n.add(key); return n })
    const { error } = has
      ? await supabase.rpc('checkin_kit_tool', { p_tool_id: tool.id })
      : await supabase.rpc('checkout_kit_tool', { p_tool_id: tool.id })
    if (error) load()
  }

  // ── Manager editing: add/edit/delete kits, steps, tasks ─────────────────────
  const nextSort = (arr: { sort_order: number | null }[]) => (arr.length ? Math.max(...arr.map(x => x.sort_order || 0)) + 1 : 0)

  async function addKit() {
    const { data, error } = await supabase.from('project_playbooks')
      .insert({ project_id: projectId, title: t('jkNewKit') }).select('id, title, scope_of_work, module_type').single()
    if (error) { Alert.alert(t('saveFailed'), error.message); return }
    setKits(prev => [data as Kit, ...prev])
  }
  // Deep-copy an org template's full tree (steps/tasks/materials/tools) onto this project.
  async function addFromTemplate(playbookId: number) {
    setAddingTpl(true)
    const { error } = await supabase.rpc('add_playbook_to_project', { p_project_id: projectId, p_playbook_id: playbookId })
    setAddingTpl(false)
    if (error) { Alert.alert(t('saveFailed'), error.message); return }
    setPickerVisible(false)
    load()
  }
  async function updateKit(kitId: number, patch: Partial<Kit>) {
    setKits(prev => prev.map(k => k.id === kitId ? { ...k, ...patch } : k))
    const { error } = await supabase.from('project_playbooks').update(patch).eq('id', kitId)
    if (error) Alert.alert(t('saveFailed'), error.message)
  }
  function deleteKit(kit: Kit) {
    Alert.alert(t('jkDeleteKit'), t('jkDeleteKitMsg'), [
      { text: t('cancel'), style: 'cancel' },
      { text: t('delete'), style: 'destructive', onPress: async () => {
        const { error } = await supabase.from('project_playbooks').delete().eq('id', kit.id)
        if (error) { Alert.alert(t('saveFailed'), error.message); return }
        setSelectedKitId(null); setEditMode(false)
        load()
      } },
    ])
  }
  async function addStep(kitId: number) {
    const siblings = steps.filter(s => s.project_playbook_id === kitId)
    const { data, error } = await supabase.from('project_playbook_steps')
      .insert({ project_playbook_id: kitId, title: '', sort_order: nextSort(siblings) }).select('id, project_playbook_id, title, sort_order').single()
    if (error) { Alert.alert(t('saveFailed'), error.message); return }
    setSteps(prev => [...prev, data as Step])
  }
  async function updateStep(stepId: number, title: string) {
    setSteps(prev => prev.map(s => s.id === stepId ? { ...s, title } : s))
    const { error } = await supabase.from('project_playbook_steps').update({ title }).eq('id', stepId)
    if (error) Alert.alert(t('saveFailed'), error.message)
  }
  function deleteStep(step: Step) {
    Alert.alert(t('jkDeleteStep'), t('jkDeleteStepMsg'), [
      { text: t('cancel'), style: 'cancel' },
      { text: t('delete'), style: 'destructive', onPress: async () => {
        const { error } = await supabase.from('project_playbook_steps').delete().eq('id', step.id)
        if (error) { Alert.alert(t('saveFailed'), error.message); return }
        setSteps(prev => prev.filter(s => s.id !== step.id))
        setTasks(prev => prev.filter(x => x.step_id !== step.id))
      } },
    ])
  }
  async function addTask(stepId: number) {
    const siblings = tasks.filter(x => x.step_id === stepId)
    const sort_order = siblings.length ? Math.max(...siblings.map((_, i) => i)) + 1 : 0
    const { data, error } = await supabase.from('project_playbook_step_checks')
      .insert({ step_id: stepId, label: '', sort_order }).select('id, step_id, label, description, qty, notes').single()
    if (error) { Alert.alert(t('saveFailed'), error.message); return }
    setTasks(prev => [...prev, data as Task])
  }
  // The task name lives in both `description` (canonical) and the legacy `label` column; keep them
  // in sync so no reader ever falls back to a stale "New task" placeholder.
  async function updateTaskTitle(task: Task, text: string) {
    if (text === (task.description || '') && text === (task.label || '')) return
    setTasks(prev => prev.map(x => x.id === task.id ? { ...x, description: text, label: text } : x))
    const { error } = await supabase.from('project_playbook_step_checks').update({ description: text, label: text }).eq('id', task.id)
    if (error) Alert.alert(t('saveFailed'), error.message)
  }
  function deleteTask(task: Task) {
    Alert.alert(t('jkDeleteTask'), t('jkDeleteTaskMsg'), [
      { text: t('cancel'), style: 'cancel' },
      { text: t('delete'), style: 'destructive', onPress: async () => {
        const { error } = await supabase.from('project_playbook_step_checks').delete().eq('id', task.id)
        if (error) { Alert.alert(t('saveFailed'), error.message); return }
        setTasks(prev => prev.filter(x => x.id !== task.id))
      } },
    ])
  }

  // Per-kit check-off progress (tasks + tools that belong to this kit).
  const kitProgress = (kitId: number) => {
    const ksIds = new Set(steps.filter(s => s.project_playbook_id === kitId).map(s => s.id))
    const keys = [
      ...tasks.filter(x => ksIds.has(x.step_id)).map(x => `step_check:${x.id}`),
      ...tools.filter(x => x.project_playbook_id === kitId).map(x => `tool:${x.id}`),
    ]
    return { done: keys.filter(k => checks.has(k)).length, total: keys.length }
  }

  // Send one kit material straight to Material Requests.
  //
  // material_id carries across when the line came from the catalog, which is
  // what lets the office turn the request into a purchase order instead of
  // reading a name and looking it up again.
  const [requesting, setRequesting] = useState<string | null>(null)
  async function requestMaterial(m: { name: string; unit: string; qty: number; materialId: number | null }, key: string) {
    if (requesting) return
    setRequesting(key)
    const { data: { session } } = await supabase.auth.getSession()
    const { error } = await supabase.from('material_requests').insert({
      project_id: projectId,
      item_name: m.name,
      qty: m.qty || 1,
      unit: m.unit || 'EA',
      material_id: m.materialId ?? null,
      requested_by: session?.user?.id ?? null,
    })
    setRequesting(null)
    if (error) { Alert.alert('Could not request it', error.message); return }
    Alert.alert('Requested', `${m.qty} ${m.unit} of ${m.name} sent to Material Requests.`)
  }

  // Each task's OWN materials (labor excluded), qty × the task qty — for the combined
  // checklist where materials sit under their task instead of one aggregated list.
  const matsByTask = useMemo(() => {
    const qtyByTask = new Map(tasks.map(x => [x.id, Number(x.qty) || 1]))
    const m = new Map<number, { name: string; unit: string; qty: number; materialId: number | null }[]>()
    for (const mat of taskMats) {
      if (mat.line_type === 'labor') continue
      const tq = qtyByTask.get(mat.task_id) || 1
      const arr = m.get(mat.task_id) || []
      arr.push({ name: mat.description || 'Material', unit: mat.unit || 'EA', qty: (Number(mat.qty) || 0) * tq, materialId: (mat as any).material_id ?? null })
      m.set(mat.task_id, arr)
    }
    return m
  }, [taskMats, tasks])

  // Bottom-sheet list of org templates; tapping one instantiates it onto the project.
  const templatePicker = (
    <Modal visible={pickerVisible} transparent animationType="slide" onRequestClose={() => setPickerVisible(false)}>
      <View style={{ flex: 1, backgroundColor: 'rgba(15, 23, 42, 0.4)', justifyContent: 'flex-end' }}>
        <View style={{ backgroundColor: COLORS.card, borderTopLeftRadius: 28, borderTopRightRadius: 28, padding: 20, maxHeight: '70%' }}>
          <Text style={{ fontSize: 20, fontWeight: '800', color: COLORS.navy, marginBottom: 14 }}>{t('jkChooseTemplate')}</Text>
          {templates.length === 0 ? (
            <Text style={{ color: COLORS.subtext, paddingVertical: 12 }}>{t('jkNoTemplates')}</Text>
          ) : (
            <ScrollView>
              {templates.map(tpl => (
                <Pressable key={tpl.id} disabled={addingTpl} onPress={() => addFromTemplate(tpl.id)}
                  style={{ flexDirection: 'row', alignItems: 'center', gap: 10, backgroundColor: COLORS.background, borderRadius: 14, padding: 14, marginBottom: 10, borderWidth: 1, borderColor: COLORS.border, opacity: addingTpl ? 0.5 : 1 }}>
                  <MaterialCommunityIcons name="package-variant-closed" size={22} color={COLORS.teal} />
                  <View style={{ flex: 1 }}>
                    <Text style={{ color: COLORS.navy, fontWeight: '800' }} numberOfLines={1}>{tpl.title || t('jobKit')}</Text>
                    {tpl.module_type ? <Text style={{ color: COLORS.teal, fontSize: 12, fontWeight: '700' }}>{tpl.module_type}</Text> : null}
                  </View>
                  <MaterialCommunityIcons name="plus-circle" size={22} color={COLORS.teal} />
                </Pressable>
              ))}
            </ScrollView>
          )}
          <Pressable onPress={() => setPickerVisible(false)} disabled={addingTpl} style={{ alignItems: 'center', paddingVertical: 14 }}>
            <Text style={{ color: COLORS.subtext, fontWeight: '700' }}>{addingTpl ? t('jkAdding') : t('close')}</Text>
          </Pressable>
        </View>
      </View>
    </Modal>
  )

  if (loading) {
    return (
      <SafeAreaView style={{ flex: 1, backgroundColor: COLORS.background, justifyContent: 'center', alignItems: 'center' }}>
        <ActivityIndicator size="large" color={COLORS.teal} />
        <Text style={{ marginTop: 12, color: COLORS.text }}>{t('loadingJobKit')}</Text>
      </SafeAreaView>
    )
  }

  if (!kits.length) {
    return (
      <SafeAreaView style={{ flex: 1, backgroundColor: COLORS.background, justifyContent: 'center', alignItems: 'center', padding: 28 }}>
        <MaterialCommunityIcons name="package-variant-closed" size={54} color={COLORS.border} />
        <Text style={{ color: COLORS.navy, fontWeight: '800', fontSize: 18, marginTop: 12 }}>{t('noJobKitTitle')}</Text>
        <Text style={{ color: COLORS.subtext, textAlign: 'center', marginTop: 6, lineHeight: 20 }}>{t('noJobKitMsg')}</Text>
        {isManager && (
          <Pressable onPress={addKit} style={{ marginTop: 18, flexDirection: 'row', alignItems: 'center', gap: 8, backgroundColor: COLORS.navy, borderRadius: 14, paddingVertical: 13, paddingHorizontal: 22 }}>
            <MaterialCommunityIcons name="plus-circle-outline" size={20} color="white" />
            <Text style={{ color: 'white', fontWeight: '800' }}>{t('jkAddKit')}</Text>
          </Pressable>
        )}
        {isManager && (
          <Pressable onPress={() => setPickerVisible(true)} style={{ marginTop: 10, flexDirection: 'row', alignItems: 'center', gap: 8, borderWidth: 1, borderColor: COLORS.teal, borderRadius: 14, paddingVertical: 13, paddingHorizontal: 22 }}>
            <MaterialCommunityIcons name="folder-plus-outline" size={20} color={COLORS.teal} />
            <Text style={{ color: COLORS.teal, fontWeight: '800' }}>{t('jkAddFromTemplate')}</Text>
          </Pressable>
        )}
        {templatePicker}
      </SafeAreaView>
    )
  }

  const selectedKit = selectedKitId != null ? (kits.find(k => k.id === selectedKitId) || null) : null

  // ── Pick-list: a card per job kit; tap one to open it ──
  if (!selectedKit) {
    return (
      <SafeAreaView style={{ flex: 1, backgroundColor: COLORS.background }}>
        <ScrollView contentContainerStyle={{ padding: 18 }}>
          <View style={{ backgroundColor: COLORS.card, borderRadius: 20, padding: 18, borderWidth: 1, borderColor: COLORS.border, marginBottom: 16 }}>
            <Text style={{ fontSize: 22, fontWeight: '800', color: COLORS.navy }}>{t('jkJobKits')}</Text>
            <Text style={{ color: COLORS.subtext, marginTop: 2 }}>{t('jkPickHint')}</Text>
            {isManager && (
              <Pressable onPress={() => setPickerVisible(true)}
                style={{ marginTop: 14, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 8, backgroundColor: COLORS.background, borderRadius: 12, paddingVertical: 11, borderWidth: 1, borderColor: COLORS.border }}>
                <MaterialCommunityIcons name="folder-plus-outline" size={18} color={COLORS.navy} />
                <Text style={{ color: COLORS.navy, fontWeight: '800' }}>{t('jkAddFromTemplate')}</Text>
              </Pressable>
            )}
            {isManager && (
              <Pressable onPress={addKit}
                style={{ marginTop: 10, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 8, backgroundColor: COLORS.navy, borderRadius: 12, paddingVertical: 11 }}>
                <MaterialCommunityIcons name="plus-circle-outline" size={18} color="white" />
                <Text style={{ color: 'white', fontWeight: '800' }}>{t('jkAddKit')}</Text>
              </Pressable>
            )}
          </View>

          {kits.map(kit => {
            const p = kitProgress(kit.id)
            const done = p.total > 0 && p.done === p.total
            return (
              <Pressable key={kit.id} onPress={() => { setSelectedKitId(kit.id); setEditMode(false) }}
                style={{ backgroundColor: COLORS.card, borderRadius: 16, padding: 16, borderWidth: 1, borderColor: COLORS.border, marginBottom: 12 }}>
                <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
                  <MaterialCommunityIcons name="package-variant-closed" size={24} color={COLORS.teal} />
                  <View style={{ flex: 1 }}>
                    <Text style={{ fontSize: 17, fontWeight: '900', color: COLORS.navy }}>{kit.title || t('jobKit')}</Text>
                    {kit.module_type ? <Text style={{ color: COLORS.teal, fontSize: 12, fontWeight: '700' }}>{kit.module_type}</Text> : null}
                    {isGranted && !canTickKit(kit.id) && (
                      <Text style={{ color: '#7B1FA2', fontSize: 11, fontWeight: '800', marginTop: 3 }}>
                        VIEW ONLY — NOT YOUR SCOPE
                      </Text>
                    )}
                  </View>
                  <MaterialCommunityIcons name="chevron-right" size={24} color={COLORS.subtext} />
                </View>
                {p.total > 0 && (
                  <View style={{ marginTop: 10 }}>
                    <View style={{ height: 8, borderRadius: 4, backgroundColor: COLORS.background, overflow: 'hidden' }}>
                      <View style={{ width: `${(p.done / p.total) * 100}%`, height: '100%', backgroundColor: done ? '#2E7D32' : COLORS.teal }} />
                    </View>
                    <Text style={{ marginTop: 5, fontSize: 12, fontWeight: '700', color: done ? '#2E7D32' : COLORS.subtext }}>
                      {done ? t('jkAllReady') : `${p.done} / ${p.total} ${t('jkPacked')}`}
                    </Text>
                  </View>
                )}
              </Pressable>
            )
          })}
        </ScrollView>
        {templatePicker}
      </SafeAreaView>
    )
  }

  // ── Detail: the opened kit (back button + progress + combined checklist) ──
  const kitProg = kitProgress(selectedKit.id)
  const kitDone = kitProg.total > 0 && kitProg.done === kitProg.total

  return (
    <SafeAreaView style={{ flex: 1, backgroundColor: COLORS.background }}>
      <ImageView
        images={viewer?.images || []}
        imageIndex={viewer?.index || 0}
        visible={!!viewer}
        onRequestClose={() => setViewer(null)}
        swipeToCloseEnabled
        doubleTapToZoomEnabled
      />
      <ScrollView contentContainerStyle={{ padding: 18 }}>
        <Pressable onPress={() => { setSelectedKitId(null); setEditMode(false) }}
          style={{ flexDirection: 'row', alignItems: 'center', gap: 4, marginBottom: 12, alignSelf: 'flex-start' }}>
          <MaterialCommunityIcons name="chevron-left" size={22} color={COLORS.teal} />
          <Text style={{ color: COLORS.teal, fontWeight: '800' }}>{t('jkAllKits')}</Text>
        </Pressable>

        <View style={{ backgroundColor: COLORS.card, borderRadius: 20, padding: 18, borderWidth: 1, borderColor: COLORS.border, marginBottom: 16 }}>
          {kitProg.total > 0 && (
            <>
              <View style={{ height: 12, borderRadius: 6, backgroundColor: COLORS.background, overflow: 'hidden' }}>
                <View style={{ width: `${(kitProg.done / kitProg.total) * 100}%`, height: '100%', backgroundColor: kitDone ? '#2E7D32' : COLORS.teal }} />
              </View>
              <Text style={{ marginTop: 8, fontWeight: '800', color: kitDone ? '#2E7D32' : COLORS.navy }}>
                {kitDone ? t('jkAllReady') : `${kitProg.done} / ${kitProg.total} ${t('jkPacked')}`}
              </Text>
            </>
          )}
          {isManager && (
            <Pressable onPress={() => setEditMode(v => !v)}
              style={{ marginTop: kitProg.total > 0 ? 14 : 0, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 8, backgroundColor: editMode ? COLORS.teal : COLORS.background, borderRadius: 12, paddingVertical: 11, borderWidth: 1, borderColor: editMode ? COLORS.teal : COLORS.border }}>
              <MaterialCommunityIcons name={editMode ? 'check' : 'pencil-outline'} size={18} color={editMode ? 'white' : COLORS.navy} />
              <Text style={{ color: editMode ? 'white' : COLORS.navy, fontWeight: '800' }}>{editMode ? t('jkDoneEditing') : t('jkEdit')}</Text>
            </Pressable>
          )}
        </View>

        {[selectedKit].map(kit => {
          const kt = tools.filter(x => x.project_playbook_id === kit.id)
          const ks = steps.filter(x => x.project_playbook_id === kit.id)
          const kitStepIds = new Set(ks.map(s => s.id))
          const allKitTasks = tasks.filter(x => kitStepIds.has(x.step_id))
          // "My team only" hides work another team owns. Unassigned tasks stay
          // visible: nobody owns them yet, so hiding them is how they get missed.
          const kitTasks = myTeamOnly
            ? allKitTasks.filter(x => x.assigned_team_id == null || myTeamIds.has(x.assigned_team_id))
            : allKitTasks
          const hiddenByFilter = allKitTasks.length - kitTasks.length
          return (
            <View key={kit.id} style={{ marginBottom: 20 }}>
              {editMode && isManager ? (
                /* ── EDIT MODE: kit / steps / tasks ── */
                <View>
                  <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
                    <TextInput
                      defaultValue={kit.title || ''}
                      placeholder={t('jkKitTitle')}
                      placeholderTextColor={COLORS.border}
                      onEndEditing={e => updateKit(kit.id, { title: e.nativeEvent.text.trim() || null })}
                      style={{ flex: 1, fontSize: 18, fontWeight: '900', color: COLORS.navy, backgroundColor: COLORS.card, borderRadius: 10, borderWidth: 1, borderColor: COLORS.border, paddingHorizontal: 12, paddingVertical: 10 }}
                    />
                    <Pressable onPress={() => deleteKit(kit)} hitSlop={8} style={{ padding: 8 }}>
                      <MaterialCommunityIcons name="trash-can-outline" size={22} color="#B91C1C" />
                    </Pressable>
                  </View>
                  <TextInput
                    defaultValue={kit.scope_of_work || ''}
                    placeholder={t('jkScope')}
                    placeholderTextColor={COLORS.border}
                    multiline
                    onEndEditing={e => updateKit(kit.id, { scope_of_work: e.nativeEvent.text.trim() || null })}
                    style={{ marginTop: 8, backgroundColor: COLORS.card, borderRadius: 10, borderWidth: 1, borderColor: COLORS.border, paddingHorizontal: 12, paddingVertical: 10, color: COLORS.text, minHeight: 44, textAlignVertical: 'top' }}
                  />

                  {ks.map((step, i) => {
                    const st = kitTasks.filter(x => x.step_id === step.id)
                    return (
                      <View key={step.id} style={{ marginTop: 14 }}>
                        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
                          <Text style={{ fontWeight: '900', color: COLORS.teal }}>{i + 1}.</Text>
                          <TextInput
                            defaultValue={step.title || ''}
                            placeholder={t('jkStepTitle')}
                            placeholderTextColor={COLORS.border}
                            onEndEditing={e => updateStep(step.id, e.nativeEvent.text.trim())}
                            style={{ flex: 1, fontWeight: '700', color: COLORS.navy, backgroundColor: COLORS.card, borderRadius: 10, borderWidth: 1, borderColor: COLORS.border, paddingHorizontal: 10, paddingVertical: 8 }}
                          />
                          <Pressable onPress={() => deleteStep(step)} hitSlop={8} style={{ padding: 6 }}>
                            <MaterialCommunityIcons name="trash-can-outline" size={20} color="#B91C1C" />
                          </Pressable>
                        </View>
                        {st.map(task => (
                          <View key={task.id} style={{ flexDirection: 'row', alignItems: 'center', gap: 8, marginTop: 6, marginLeft: 20 }}>
                            <MaterialCommunityIcons name="checkbox-blank-circle-outline" size={18} color={COLORS.border} />
                            <TextInput
                              defaultValue={task.description || task.label || ''}
                              placeholder={t('jkTaskTitle')}
                              placeholderTextColor={COLORS.border}
                              onEndEditing={e => updateTaskTitle(task, e.nativeEvent.text.trim())}
                              style={{ flex: 1, color: COLORS.text, backgroundColor: COLORS.card, borderRadius: 10, borderWidth: 1, borderColor: COLORS.border, paddingHorizontal: 10, paddingVertical: 7 }}
                            />
                            <Pressable onPress={() => deleteTask(task)} hitSlop={8} style={{ padding: 6 }}>
                              <MaterialCommunityIcons name="trash-can-outline" size={18} color="#B91C1C" />
                            </Pressable>
                          </View>
                        ))}
                        <Pressable onPress={() => addTask(step.id)} style={{ flexDirection: 'row', alignItems: 'center', gap: 6, marginTop: 6, marginLeft: 20 }}>
                          <MaterialCommunityIcons name="plus-circle-outline" size={18} color={COLORS.teal} />
                          <Text style={{ color: COLORS.teal, fontWeight: '700', fontSize: 13 }}>{t('jkAddTask')}</Text>
                        </Pressable>
                      </View>
                    )
                  })}

                  <Pressable onPress={() => addStep(kit.id)} style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 6, marginTop: 14, borderWidth: 1, borderColor: COLORS.teal, borderRadius: 12, paddingVertical: 10 }}>
                    <MaterialCommunityIcons name="plus-circle-outline" size={18} color={COLORS.teal} />
                    <Text style={{ color: COLORS.teal, fontWeight: '800' }}>{t('jkAddStep')}</Text>
                  </Pressable>
                </View>
              ) : (
              <>
              <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
                <Text style={{ flex: 1, fontSize: 18, fontWeight: '900', color: COLORS.navy }}>{kit.title || t('jobKit')}</Text>
                <Pressable onPress={() => chooseKitReport(kit.id)} style={{ flexDirection: 'row', alignItems: 'center', gap: 5, backgroundColor: COLORS.navy, borderRadius: 10, paddingHorizontal: 12, paddingVertical: 8 }}>
                  <MaterialCommunityIcons name="printer-outline" size={16} color="white" />
                  <Text style={{ color: 'white', fontWeight: '800', fontSize: 12 }}>{t('jkPrint')}</Text>
                </Pressable>
              </View>
              {kit.scope_of_work ? (
                <View style={{ backgroundColor: COLORS.card, borderRadius: 12, padding: 12, borderWidth: 1, borderColor: COLORS.border, marginTop: 8 }}>
                  <Text style={{ fontSize: 11, fontWeight: '800', color: COLORS.subtext, textTransform: 'uppercase', letterSpacing: 0.5, marginBottom: 4 }}>{t('jkScope')}</Text>
                  <Text style={{ color: COLORS.text, lineHeight: 20 }}>{kit.scope_of_work}</Text>
                </View>
              ) : null}

              {/* My team only — the reason a worker opens this screen is to find
                  their own work, and a full kit can run to dozens of tasks. */}
              {myTeamIds.size > 0 && (
                <Pressable
                  onPress={() => setMyTeamOnly(v => !v)}
                  style={{ flexDirection: 'row', alignItems: 'center', gap: 8, marginTop: 14, backgroundColor: myTeamOnly ? COLORS.navy : COLORS.card, borderWidth: 1, borderColor: myTeamOnly ? COLORS.navy : COLORS.border, borderRadius: 12, paddingHorizontal: 12, paddingVertical: 10 }}>
                  <MaterialCommunityIcons name={myTeamOnly ? 'account-group' : 'account-group-outline'} size={18} color={myTeamOnly ? '#fff' : COLORS.teal} />
                  <Text style={{ flex: 1, fontWeight: '800', fontSize: 13, color: myTeamOnly ? '#fff' : COLORS.navy }}>{t('jkMyTeamOnly')}</Text>
                  {myTeamOnly && hiddenByFilter > 0 && (
                    <Text style={{ color: '#D9F6FB', fontSize: 12, fontWeight: '700' }}>{hiddenByFilter} {t('jkHidden')}</Text>
                  )}
                </Pressable>
              )}

              {/* Collapse / expand all steps for a quick overview of a long kit */}
              {ks.length > 1 && (
                <Pressable
                  onPress={() => setCollapsedSteps(prev => (ks.every(s => prev.has(s.id)) ? new Set() : new Set(ks.map(s => s.id))))}
                  style={{ alignSelf: 'flex-end', flexDirection: 'row', alignItems: 'center', gap: 5, marginTop: 12, marginBottom: 2, paddingVertical: 4 }}>
                  <MaterialCommunityIcons name={ks.every(s => collapsedSteps.has(s.id)) ? 'unfold-more-horizontal' : 'unfold-less-horizontal'} size={16} color={COLORS.teal} />
                  <Text style={{ color: COLORS.teal, fontWeight: '700', fontSize: 12 }}>{ks.every(s => collapsedSteps.has(s.id)) ? t('jkExpandAll') : t('jkCollapseAll')}</Text>
                </Pressable>
              )}

              {/* Steps → Tasks (each step collapses to a one-line summary) */}
              {ks.map((step, i) => {
                const st = kitTasks.filter(x => x.step_id === step.id)
                const doneCount = st.filter(x => checks.has(`step_check:${x.id}`)).length
                const collapsed = collapsedSteps.has(step.id)
                return (
                  <View key={step.id} style={{ marginTop: 14 }}>
                    <Pressable onPress={() => toggleStepCollapsed(step.id)} style={{ flexDirection: 'row', alignItems: 'center', gap: 8, marginBottom: collapsed ? 0 : 8 }}>
                      <MaterialCommunityIcons name={collapsed ? 'chevron-right' : 'chevron-down'} size={20} color={COLORS.teal} />
                      <Text style={{ flex: 1, fontSize: 12, fontWeight: '800', color: COLORS.subtext, textTransform: 'uppercase', letterSpacing: 0.5 }} numberOfLines={collapsed ? 1 : undefined}>
                        {`${i + 1}. ${step.title || t('jkSteps')}`}
                      </Text>
                      {st.length > 0 && (
                        <Text style={{ fontSize: 11, fontWeight: '800', color: doneCount === st.length ? COLORS.teal : COLORS.subtext }}>{doneCount}/{st.length}</Text>
                      )}
                    </Pressable>
                    {!collapsed && (
                      <>
                        <Pressable onPress={() => exportStep(step.id)} style={{ alignSelf: 'flex-start', flexDirection: 'row', alignItems: 'center', gap: 6, backgroundColor: COLORS.card, borderWidth: 1, borderColor: COLORS.border, borderRadius: 10, paddingHorizontal: 10, paddingVertical: 6, marginBottom: 8 }}>
                          <MaterialCommunityIcons name="file-pdf-box" size={16} color={COLORS.teal} />
                          <Text style={{ color: COLORS.teal, fontWeight: '700', fontSize: 12 }}>{t('exportStepPdf')}</Text>
                        </Pressable>
                        {(() => {
                          const stepTools = kt.filter(x => x.step_id === step.id)
                          if (!stepTools.length) return null
                          return (
                            <View style={{ marginBottom: 10 }}>
                              <Text style={{ fontSize: 11, fontWeight: '800', color: COLORS.teal, textTransform: 'uppercase', letterSpacing: 0.5, marginBottom: 4 }}>{t('jkStepTools')}</Text>
                              {stepTools.map(x => (
                                <CheckRow key={x.id} checked={checks.has(`tool:${x.id}`)} onPress={() => toggleTool(x)}
                                  title={x.name}
                                  photo={x.equipment_id ? equipPhotos[x.equipment_id] : null}
                                  sub={`${t('jkNeed')} ${Number(x.qty || 1).toLocaleString('en-US')} ${x.unit || ''}${x.equipment_id ? ` · ${t('jkChecksOut')}` : ''}`} />
                              ))}
                            </View>
                          )
                        })()}
                        {st.length === 0 ? (
                          <Text style={{ color: COLORS.subtext, fontSize: 13, paddingBottom: 6 }}>—</Text>
                        ) : st.map(task => {
                          const checked = checks.has(`step_check:${task.id}`)
                          const mats = matsByTask.get(task.id) || []
                          const expanded = expandedTasks.has(task.id)
                          return (
                          <View key={task.id} style={{ marginBottom: 8 }}>
                            {/* Task row: check circle toggles done; chevron expands its materials/note/photos */}
                            <View style={{ flexDirection: 'row', alignItems: 'stretch', backgroundColor: checked ? '#E8F5E9' : COLORS.card, borderRadius: 14, borderWidth: 1, borderColor: checked ? '#A5D6A7' : COLORS.border }}>
                              <Pressable onPress={() => toggleTask(kit.id, task.id)} style={{ flexDirection: 'row', alignItems: 'flex-start', gap: 12, flex: 1, padding: 14 }}>
                                <MaterialCommunityIcons name={checked ? 'checkbox-marked-circle' : 'checkbox-blank-circle-outline'} size={26} color={checked ? '#2E7D32' : COLORS.border} />
                                <View style={{ flex: 1 }}>
                                  <Text style={{ fontWeight: '700', color: COLORS.navy, fontSize: 16, textDecorationLine: checked ? 'line-through' : 'none' }}>{task.description || task.label || 'Task'}</Text>
                                  <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6, flexWrap: 'wrap', marginTop: (Number(task.qty) || 1) > 1 || task.assigned_team_id ? 5 : 0 }}>
                                    {/* A quantity above 1 is the difference between hanging one
                                        fixture and hanging twelve. As small grey text it got missed. */}
                                    {(Number(task.qty) || 1) > 1 ? (
                                      <View style={{ backgroundColor: COLORS.navy, borderRadius: 6, paddingHorizontal: 8, paddingVertical: 3 }}>
                                        <Text style={{ color: '#fff', fontWeight: '800', fontSize: 13 }}>× {Number(task.qty)}</Text>
                                      </View>
                                    ) : null}
                                    {task.blocked_by_task_id && !checks.has(`step_check:${task.blocked_by_task_id}`) ? (
                                      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 4, backgroundColor: '#FEF3C7', borderRadius: 100, paddingHorizontal: 8, paddingVertical: 3 }}>
                                        <MaterialCommunityIcons name="timer-sand" size={12} color="#92400E" />
                                        <Text style={{ color: '#92400E', fontWeight: '800', fontSize: 11 }}>
                                          {t('jkWaitsOn')} {(kitTasks.find(x => x.id === task.blocked_by_task_id)?.description || '').slice(0, 20) || t('jkEarlierTask')}
                                        </Text>
                                      </View>
                                    ) : null}
                                    {task.assigned_team_id && teamNames[task.assigned_team_id] ? (
                                      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 4, backgroundColor: myTeamIds.has(task.assigned_team_id) ? '#EDE9FE' : COLORS.background, borderRadius: 100, paddingHorizontal: 8, paddingVertical: 3, borderWidth: 1, borderColor: myTeamIds.has(task.assigned_team_id) ? '#DDD6FE' : COLORS.border }}>
                                        <MaterialCommunityIcons name="account-group" size={12} color={myTeamIds.has(task.assigned_team_id) ? '#5B21B6' : COLORS.subtext} />
                                        <Text style={{ color: myTeamIds.has(task.assigned_team_id) ? '#5B21B6' : COLORS.subtext, fontWeight: '800', fontSize: 11 }}>{teamNames[task.assigned_team_id]}</Text>
                                      </View>
                                    ) : null}
                                  </View>
                                </View>
                              </Pressable>
                              <Pressable onPress={() => toggleTaskExpanded(task.id)} hitSlop={6} style={{ paddingHorizontal: 12, justifyContent: 'center', alignItems: 'center' }}>
                                {mats.length > 0 && <Text style={{ fontSize: 10, fontWeight: '800', color: COLORS.teal }}>{mats.length}</Text>}
                                <MaterialCommunityIcons name={expanded ? 'chevron-up' : 'chevron-down'} size={22} color={COLORS.teal} />
                              </Pressable>
                            </View>
                            {expanded && (
                              <View style={{ marginLeft: 20, marginTop: 6 }}>
                                {mats.length > 0 && (
                                  <View style={{ marginBottom: 8 }}>
                                    <Text style={{ fontSize: 11, fontWeight: '800', color: COLORS.teal, textTransform: 'uppercase', letterSpacing: 0.5, marginBottom: 4 }}>{t('jkMaterials')}</Text>
                                    {mats.map((m, mi) => (
                                      <View key={mi} style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', backgroundColor: COLORS.card, borderRadius: 10, padding: 10, marginBottom: 4, borderWidth: 1, borderColor: COLORS.border }}>
                                        <Text style={{ color: COLORS.navy, fontWeight: '600', flex: 1 }}>{m.name}</Text>
                                        <Text style={{ color: COLORS.subtext, fontWeight: '700' }}>{m.qty.toLocaleString('en-US', { maximumFractionDigits: 2 })} {m.unit}</Text>
                                        {/* The kit already knows the material, the quantity and the
                                            unit. Re-typing all three into a request is where the
                                            transcription errors come from. */}
                                        <Pressable
                                          onPress={() => requestMaterial(m, `${task.id}-${mi}`)}
                                          disabled={requesting === `${task.id}-${mi}`}
                                          hitSlop={6}
                                          style={{ marginLeft: 10, flexDirection: 'row', alignItems: 'center', gap: 4, borderWidth: 1, borderColor: COLORS.teal, borderRadius: 8, paddingHorizontal: 8, paddingVertical: 4 }}>
                                          <MaterialCommunityIcons name="cart-plus" size={14} color={COLORS.teal} />
                                          <Text style={{ color: COLORS.teal, fontWeight: '800', fontSize: 11 }}>
                                            {requesting === `${task.id}-${mi}` ? '…' : 'Request'}
                                          </Text>
                                        </Pressable>
                                      </View>
                                    ))}
                                  </View>
                                )}
                                {/* Instructions come from the kit and are read
                                    only here — the crew's own note is the box
                                    below. Two different things: how it is done,
                                    and what happened today. */}
                                {task.instructions ? (
                                  <View style={{ marginBottom: 8, backgroundColor: '#EEF6FF', borderRadius: 10, borderWidth: 1, borderColor: '#BFDBFE', padding: 10 }}>
                                    <Text style={{ fontSize: 11, fontWeight: '800', color: '#0369A1', textTransform: 'uppercase', letterSpacing: 0.5, marginBottom: 4 }}>
                                      Instructions
                                    </Text>
                                    <Text selectable style={{ color: COLORS.text, lineHeight: 20 }}>{task.instructions}</Text>
                                  </View>
                                ) : null}
                                <TextInput
                                  key={`note-${task.id}-${task.notes || ''}`}
                                  defaultValue={task.notes || ''}
                                  placeholder={t('addNote')}
                                  placeholderTextColor={COLORS.border}
                                  multiline
                                  onEndEditing={e => saveTaskNote(task, e.nativeEvent.text.trim())}
                                  style={{ marginBottom: 8, backgroundColor: COLORS.card, borderRadius: 10, borderWidth: 1, borderColor: COLORS.border, paddingHorizontal: 10, paddingVertical: 8, fontSize: 13, color: COLORS.text, minHeight: 36 }}
                                />
                                <TaskPhotos
                                  photos={taskPhotos.get(task.id) || []}
                                  busy={busyPhotoTask === task.id}
                                  canRemove={(p) => isManager || p.uploaded_by === uid}
                                  onAdd={() => addTaskPhoto(task.id)}
                                  onRemove={confirmRemovePhoto}
                                  onOpen={openPhotos}
                                  ownerOrg={fileOwnerOrg}
                                  addLabel={t('jkAddPhoto')}
                                  indent={0}
                                />
                              </View>
                            )}
                          </View>
                          )
                        })}
                      </>
                    )}
                  </View>
                )
              })}

              {/* Tools (check-out) */}
              {kt.some(x => x.step_id == null) && (
                <Section icon="wrench-outline" label={t('jkTools')}>
                  {kt.filter(x => x.step_id == null).map(x => (
                    <CheckRow key={x.id} checked={checks.has(`tool:${x.id}`)} onPress={() => toggleTool(x)}
                      title={x.name}
                      photo={x.equipment_id ? equipPhotos[x.equipment_id] : null}
                      sub={`${t('jkNeed')} ${Number(x.qty || 1).toLocaleString('en-US')} ${x.unit || ''}${x.equipment_id ? ` · ${t('jkChecksOut')}` : ''}`} />
                  ))}
                </Section>
              )}
              </>
              )}
            </View>
          )
        })}
      </ScrollView>
      {templatePicker}
    </SafeAreaView>
  )
}

function Section({ icon, label, children }: { icon: string; label: string; children: React.ReactNode }) {
  return (
    <View style={{ marginTop: 14 }}>
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6, marginBottom: 8 }}>
        <MaterialCommunityIcons name={icon as any} size={18} color={COLORS.teal} />
        <Text style={{ fontSize: 12, fontWeight: '800', color: COLORS.subtext, textTransform: 'uppercase', letterSpacing: 0.5 }}>{label}</Text>
      </View>
      {children}
    </View>
  )
}

function TaskPhotos({ photos, busy, canRemove, onAdd, onRemove, onOpen, addLabel, indent = 38, ownerOrg = null }: {
  photos: TaskPhoto[]; busy: boolean; canRemove: (p: TaskPhoto) => boolean
  onAdd: () => void; onRemove: (p: TaskPhoto) => void
  onOpen?: (photos: TaskPhoto[], index: number) => void
  addLabel: string; indent?: number; ownerOrg?: string | null
}) {
  return (
    <View style={{ flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 8, marginLeft: indent, marginBottom: 10 }}>
      {photos.map((p, i) => (
        <Pressable key={p.id} onPress={() => onOpen?.(photos, i)}
          onLongPress={() => canRemove(p) && onRemove(p)} style={{ position: 'relative' }}>
          <SignedImage bucket="jobkit-photos" value={p.storage_path || p.photo_url} ownerOrg={ownerOrg}
            style={{ width: 54, height: 54, borderRadius: 10, backgroundColor: COLORS.background }} />
          {canRemove(p) && (
            <View style={{ position: 'absolute', top: -6, right: -6, backgroundColor: '#B71C1C', width: 20, height: 20, borderRadius: 10, alignItems: 'center', justifyContent: 'center' }}>
              <MaterialCommunityIcons name="close" size={13} color="white" />
            </View>
          )}
        </Pressable>
      ))}
      <Pressable onPress={onAdd} disabled={busy} style={{ flexDirection: 'row', alignItems: 'center', gap: 5, backgroundColor: COLORS.card, borderRadius: 10, borderWidth: 1, borderColor: COLORS.border, paddingHorizontal: 10, height: 40, opacity: busy ? 0.5 : 1 }}>
        {busy ? <ActivityIndicator size="small" color={COLORS.teal} /> : <MaterialCommunityIcons name="camera-plus-outline" size={20} color={COLORS.teal} />}
        <Text style={{ color: COLORS.teal, fontWeight: '700', fontSize: 13 }}>{addLabel}</Text>
      </Pressable>
    </View>
  )
}

function CheckRow({ checked, onPress, title, sub, note, photo }: { checked: boolean; onPress: () => void; title: string; sub?: string; note?: string; photo?: string | null }) {
  return (
    <Pressable onPress={onPress} style={{ flexDirection: 'row', alignItems: 'flex-start', gap: 12, backgroundColor: checked ? '#E8F5E9' : COLORS.card, borderRadius: 14, padding: 14, marginBottom: 8, borderWidth: 1, borderColor: checked ? '#A5D6A7' : COLORS.border }}>
      <MaterialCommunityIcons name={checked ? 'checkbox-marked-circle' : 'checkbox-blank-circle-outline'} size={26} color={checked ? '#2E7D32' : COLORS.border} />
      {photo ? <SignedImage bucket="inventory-photos" value={photo} style={{ width: 40, height: 40, borderRadius: 8, backgroundColor: COLORS.background }} /> : null}
      <View style={{ flex: 1 }}>
        <Text style={{ fontWeight: '700', color: COLORS.navy, fontSize: 16, textDecorationLine: checked ? 'line-through' : 'none' }}>{title}</Text>
        {sub ? <Text style={{ color: COLORS.subtext, fontSize: 13, marginTop: 3, lineHeight: 19 }}>{sub}</Text> : null}
        {note ? <Text style={{ color: '#C62828', fontSize: 12, marginTop: 4, fontWeight: '600' }}>⚠ {note}</Text> : null}
      </View>
    </Pressable>
  )
}
