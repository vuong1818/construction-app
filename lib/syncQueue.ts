// AsyncStorage-backed queue for ops that should survive network drops.
//
// Scope:
//   - clock_in: original case. Worker may tap Clock In with no signal.
//   - clock_out: queued with the entry id (the shift was opened with signal).
//   - my_day_tick: a tick on the Home "My day" card.
//   - task_status_update: worker on site may toggle a task to in_progress
//     or completed; the row already exists server-side so there is no
//     chained-op problem. Safe to queue.
//
//   - daily_report (2026-12-08): a daily report and its photos, saved with
//     no signal (basement, new building). See DailyReportQueueOp below.
//   - expense (2026-12-08): a new receipt / expense with its photo or PDF.
//     See ExpenseQueueOp below.
//   - material_request, rfi (2026-12-08): a new material request list and a
//     new RFI, each with its photos. See MaterialRequestQueueOp / RfiQueueOp.
//
// A clock-out of a shift whose clock-in is itself still queued is NOT
// supported: it would need the row id the server has not assigned yet.
//
// Lifecycle:
//   1. Worker taps Clock In on the home screen.
//   2. clockIn() in dashboardService checks NetInfo; if offline OR if
//      the supabase insert fails with a network-shaped error, the
//      payload is pushed here.
//   3. The home screen shows a "pending sync" chip whose count comes
//      from subscribe(). The chip is tappable to force-drain.
//   4. When NetInfo flips to connected, drainQueue() runs automatically.
//      Each successful op disappears from the queue; failures stay
//      with attempts++ for the next try.
//
// Storage key is versioned (sync_queue_v1) so we can change shape later
// with a one-shot migration if needed.

import AsyncStorage from '@react-native-async-storage/async-storage'
import NetInfo from '@react-native-community/netinfo'
// The legacy API is the one the rest of the app already uses (job kit, project
// detail). expo-file-system is in every binary since 1.0, so this is OTA-safe.
import * as FileSystem from 'expo-file-system/legacy'
import { AppState } from 'react-native'
import { supabase } from './supabase'
import { logError } from './logger'
import { forwardToSharedJobsite } from './sharedJobsite'
import { createDailyReport, type CreateDailyReportInput } from '../services/reportService'
import { photoExt, uploadPhotoFile, type LocalPhoto } from '../services/photoUpload'

const STORAGE_KEY = 'sync_queue_v1'

export type ClockInQueueOp = {
  id: string
  kind: 'clock_in'
  payload: {
    project_id: number
    user_id: string
    user_name: string | null
    clock_in_time: string
    clock_in_lat: number | null
    clock_in_lng: number | null
    clock_in_snapshot_url: string | null
    clock_in_offsite: boolean
    clock_in_offsite_reason: string | null
    clock_in_offsite_note: string | null
  }
  queued_at: string
  attempts: number
}

export type TaskStatusUpdateOp = {
  id: string
  kind: 'task_status_update'
  payload: {
    task_id: number
    status: 'preparation' | 'in_progress' | 'blocked' | 'completed'
  }
  queued_at: string
  attempts: number
}

// Clock-out, when the entry's id is already known — the ordinary end of a
// day that started with signal. A clock-out for a clock-in that is itself
// still queued has no id to target and is not offered; the worker sees the
// pending chip and the entry stays open until the queue drains.
export type ClockOutQueueOp = {
  id: string
  kind: 'clock_out'
  payload: {
    time_entry_id: number
    clock_out_time: string
    clock_out_lat: number | null
    clock_out_lng: number | null
    clock_out_snapshot_url: string | null
    clock_out_offsite: boolean
    clock_out_offsite_reason: string | null
    clock_out_offsite_note: string | null
  }
  queued_at: string
  attempts: number
}

// 2026-12-07: a tick on the Home "My day" card (a kit checklist step or a
// task bar). It used to go straight to the RPC with the error ignored and the
// row removed either way — so a tick with no signal looked done and was lost.
export type MyDayTickOp = {
  id: string
  kind: 'my_day_tick'
  payload: { tick_kind: 'check' | 'bar'; item_id: number; done: boolean }
  queued_at: string
  attempts: number
}

// 2026-12-08: a daily report saved with no signal, with its photos.
//
// A worker in a basement or a new building has no signal all day. Before this,
// Save Report there just said "Network request failed" and the report — and
// the photos staged on it — were gone as soon as they left the screen.
//
// The photos are COPIED into the app's document directory when queued, because
// the picker's copies live in the cache, which the OS may clear before signal
// comes back. Paths are stored RELATIVE to the document directory: on iOS the
// app's container path changes when the app is updated, so an absolute path
// saved today can point nowhere after the next TestFlight build.
//
// Drain order, each step written back to the queue as soon as it succeeds, so
// a crash or a second drain picks up where the last one stopped:
//   1. create the report (unless report_id is already set), looking first for
//      one that already landed — see createDailyReport's reuseExisting — then
//      save report_id;
//   2. upload each photo that is not done, to a path fixed by the op id and the
//      photo's index, so a retry targets the same object and row (see
//      uploadPhotoFile's resume); mark it done; delete the local copy;
//   3. send it across to the shared jobsite, if the worker asked for that;
//   4. remove the op and its folder.
//
// The same op with report_id already set carries photos for a report that DID
// save while its photos could not (signal dropped mid-upload).
export type QueuedReportPhoto = {
  /** Relative to FileSystem.documentDirectory when `kept`; otherwise the original uri. */
  path: string
  kept: boolean
  mime_type: string | null
  ext: string
  done: boolean
}

export type DailyReportQueueOp = {
  id: string
  kind: 'daily_report'
  payload: {
    user_id: string
    report: CreateDailyReportInput
    report_id: number | null
    /** Send across to the shared jobsite once the photos are up. */
    forward: boolean
    photos: QueuedReportPhoto[]
  }
  queued_at: string
  attempts: number
}

// 2026-12-08: a new expense (a receipt) saved with no signal.
//
// Receipts are money: a worker who paid for fittings out of pocket at a supply
// house with no signal used to get "Network request failed", and the receipt
// photo was gone when they left the screen. Only NEW expenses are queued;
// editing an existing one still needs signal, as before.
//
// The file is copied into the document directory the same way as report
// photos (relative path, see above). Drain:
//   1. upload the file to a path fixed by the op id, so a retry hits the same
//      object — "already exists" means an earlier try got it there;
//   2. insert the expense, unless one already landed: with a file, the fixed
//      receipt path identifies it; without one, the same person, job, type,
//      amount, date, vendor and notes;
//   3. remove the op and its folder.
export type ExpenseQueueOp = {
  id: string
  kind: 'expense'
  payload: {
    user_id: string
    project_id: number
    row: {
      expense_type: string
      expense_kind: 'company' | 'reimbursement'
      amount: number
      expense_date: string
      vendor: string | null
      notes: string | null
    }
    receipt: null | {
      /** Relative to FileSystem.documentDirectory when `kept`; otherwise the original uri. */
      path: string
      kept: boolean
      name: string
      mime_type: string
    }
  }
  queued_at: string
  attempts: number
}

// 2026-12-08: a new material request (one list = one batch_id) saved with no
// signal. A photo used to be dropped silently when its upload failed, and the
// whole list was lost on "Network request failed".
//
// Drain:
//   1. upload each photo not yet up, to a path fixed by the op id and the
//      line's index ("already exists" = an earlier try got it there), and save
//      its url into the op;
//   2. insert the lines, unless rows with this batch_id already exist (one
//      insert statement: all of them landed or none did);
//   3. send them across to the shared jobsite if the worker asked for that.
export type QueuedFile = {
  /** Relative to FileSystem.documentDirectory when `kept`; otherwise the original uri. */
  path: string
  kept: boolean
  mime_type: string | null
  ext: string
}

export type MaterialRequestQueueOp = {
  id: string
  kind: 'material_request'
  payload: {
    user_id: string
    project_id: number
    batch_id: string
    forward: boolean
    lines: {
      item_name: string
      qty: number
      unit: string
      note: string | null
      barcode: string | null
      material_id: number | null
      photo: QueuedFile | null
      /** Set once the photo is up. */
      photo_url: string | null
    }[]
  }
  queued_at: string
  attempts: number
}

// 2026-12-08: a new RFI and its question photos, saved with no signal.
//
// Drain, mirroring the daily report:
//   1. insert the RFI unless an earlier try already did (same asker, job and
//      subject since it was queued), and save its id into the op;
//   2. upload each photo not done, to a path fixed by the op id and index, and
//      write its project_photos row unless one with that path exists;
//   3. send it across to the shared jobsite if asked.
// Edits and answers still need signal.
export type RfiQueueOp = {
  id: string
  kind: 'rfi'
  payload: {
    user_id: string
    project_id: number
    owner_org: string | null
    forward: boolean
    fields: { subject: string; question: string | null; plan_ref: string | null }
    rfi_id: number | null
    photos: (QueuedFile & { done: boolean })[]
  }
  queued_at: string
  attempts: number
}

export type QueueOp = ClockInQueueOp | TaskStatusUpdateOp | ClockOutQueueOp | MyDayTickOp | DailyReportQueueOp | ExpenseQueueOp | MaterialRequestQueueOp | RfiQueueOp

// ── Storage primitives ──────────────────────────────────────────────────────
async function readQueue(): Promise<QueueOp[]> {
  try {
    const raw = await AsyncStorage.getItem(STORAGE_KEY)
    if (!raw) return []
    const parsed = JSON.parse(raw)
    return Array.isArray(parsed) ? parsed : []
  } catch {
    return []
  }
}

async function writeQueue(ops: QueueOp[]): Promise<void> {
  await AsyncStorage.setItem(STORAGE_KEY, JSON.stringify(ops))
}

function makeId(): string {
  return `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
}

// 2026-12-08: every read-modify-write of the queue goes through this lock.
// The drain used to read the queue, work through it, and write back what was
// left — so anything queued WHILE it ran was overwritten and lost. A clock-in
// drain is quick and that window was small; a report with ten photos on a weak
// signal can take minutes. Never call withLock from inside withLock.
let lockTail: Promise<unknown> = Promise.resolve()
function withLock<T>(fn: () => Promise<T>): Promise<T> {
  const run = lockTail.then(fn, fn)
  lockTail = run.catch(() => {})
  return run
}

async function mutateQueue(fn: (ops: QueueOp[]) => QueueOp[]): Promise<void> {
  await withLock(async () => {
    await writeQueue(fn(await readQueue()))
  })
}

// ── Subscribers (for the pending-count chip) ────────────────────────────────
type Listener = (count: number) => void
const listeners = new Set<Listener>()

async function notify(): Promise<void> {
  const ops = await readQueue()
  listeners.forEach((l) => l(ops.length))
}

export function subscribePending(listener: Listener): () => void {
  listeners.add(listener)
  // Fire once with the current count so subscribers don't have to await.
  readQueue().then((ops) => listener(ops.length)).catch(() => {})
  return () => {
    listeners.delete(listener)
  }
}

// 2026-12-07: the Home screen draws from a cached snapshot when it cannot
// reach the server, and needs to lay the clock-ins / clock-outs that are still
// waiting here on top of it — otherwise a worker who just clocked in offline
// sees "Not clocked in" and taps again.
export async function pendingClockOps(): Promise<(ClockInQueueOp | ClockOutQueueOp)[]> {
  return (await readQueue()).filter(
    (op): op is ClockInQueueOp | ClockOutQueueOp => op.kind === 'clock_in' || op.kind === 'clock_out',
  )
}

export async function pendingCount(): Promise<number> {
  return (await readQueue()).length
}

// ── Public ops ──────────────────────────────────────────────────────────────
export async function queueClockIn(
  payload: ClockInQueueOp['payload'],
): Promise<void> {
  await mutateQueue((ops) => [
    ...ops,
    {
      id: makeId(),
      kind: 'clock_in',
      payload,
      queued_at: payload.clock_in_time, // honor the time worker actually clocked in
      attempts: 0,
    },
  ])
  await notify()
}

export async function queueClockOut(
  payload: ClockOutQueueOp['payload'],
): Promise<void> {
  await mutateQueue((ops) => {
    // One clock-out per entry: a second tap replaces the first.
    const filtered = ops.filter(
      (op) => !(op.kind === 'clock_out' && op.payload.time_entry_id === payload.time_entry_id),
    )
    filtered.push({
      id: makeId(),
      kind: 'clock_out',
      payload,
      queued_at: payload.clock_out_time, // the moment the worker actually tapped
      attempts: 0,
    })
    return filtered
  })
  await notify()
}

export async function queueTaskStatusUpdate(
  payload: TaskStatusUpdateOp['payload'],
): Promise<void> {
  await mutateQueue((ops) => {
    // Collapse duplicate updates for the same task: latest intent wins so the
    // queue can't snowball into a stack of redundant writes.
    const filtered = ops.filter(
      (op) => !(op.kind === 'task_status_update' && op.payload.task_id === payload.task_id),
    )
    filtered.push({
      id: makeId(),
      kind: 'task_status_update',
      payload,
      queued_at: new Date().toISOString(),
      attempts: 0,
    })
    return filtered
  })
  await notify()
}

export async function queueMyDayTick(payload: MyDayTickOp['payload']): Promise<void> {
  await mutateQueue((ops) => {
    // Latest intent for the same item wins.
    const filtered = ops.filter(
      (op) => !(op.kind === 'my_day_tick' && op.payload.tick_kind === payload.tick_kind && op.payload.item_id === payload.item_id),
    )
    filtered.push({ id: makeId(), kind: 'my_day_tick', payload, queued_at: new Date().toISOString(), attempts: 0 })
    return filtered
  })
  await notify()
}

// ── Daily reports (2026-12-08) ──────────────────────────────────────────────
const REPORT_DIR = 'offline-reports'

function opFolder(opId: string): string | null {
  const root = FileSystem.documentDirectory
  return root ? `${root}${REPORT_DIR}/${opId}/` : null
}

function photoUri(photo: QueuedReportPhoto): string {
  return photo.kept && FileSystem.documentDirectory ? `${FileSystem.documentDirectory}${photo.path}` : photo.path
}

/**
 * Keep a daily report (and its photos) on the phone until there is signal.
 * Pass `reportId` when the report itself already saved and only its photos are
 * waiting. Resolves once the op is safely in the queue.
 */
export async function queueDailyReport(args: {
  userId: string
  report: CreateDailyReportInput
  reportId?: number | null
  forward?: boolean
  photos?: LocalPhoto[]
}): Promise<void> {
  const id = makeId()
  const folder = opFolder(id)
  const photos: QueuedReportPhoto[] = []

  if (folder && args.photos?.length) {
    await FileSystem.makeDirectoryAsync(folder, { intermediates: true }).catch(() => {})
  }
  for (const [i, p] of (args.photos ?? []).entries()) {
    const ext = photoExt(p)
    const rel = `${REPORT_DIR}/${id}/${i}.${ext}`
    let kept = false
    if (folder) {
      try {
        await FileSystem.copyAsync({ from: p.uri, to: `${FileSystem.documentDirectory}${rel}` })
        kept = true
      } catch (e) {
        // Fall back to the picker's own copy: it may yet survive, and a photo
        // that might be lost beats one that certainly is.
        logError('sync_queue.copy_report_photo', e, { opId: id, index: i })
      }
    }
    photos.push({ path: kept ? rel : p.uri, kept, mime_type: p.mimeType ?? null, ext, done: false })
  }

  const op: DailyReportQueueOp = {
    id,
    kind: 'daily_report',
    payload: {
      user_id: args.userId,
      report: args.report,
      report_id: args.reportId ?? null,
      forward: !!args.forward,
      photos,
    },
    queued_at: new Date().toISOString(),
    attempts: 0,
  }
  await mutateQueue((ops) => [...ops, op])
  await notify()
}

async function patchReportOp(
  opId: string,
  fn: (payload: DailyReportQueueOp['payload']) => DailyReportQueueOp['payload'],
): Promise<void> {
  await mutateQueue((ops) =>
    ops.map((op) => (op.id === opId && op.kind === 'daily_report' ? { ...op, payload: fn(op.payload) } : op)),
  )
}

async function drainDailyReport(op: DailyReportQueueOp): Promise<void> {
  const { payload } = op
  const projectId = payload.report.projectId

  // Never file a report or photo under whoever happens to be signed in now.
  const { data: { session } } = await supabase.auth.getSession()
  if (!session?.user) throw new Error('Not signed in.')
  if (session.user.id !== payload.user_id) {
    throw new Error('Queued by a different user; waiting for them to sign in.')
  }

  // 1. The report. Saved to the queue the moment it exists, so a crash before
  //    the photos finish does not file it a second time.
  let reportId = payload.report_id
  if (!reportId) {
    const created = await createDailyReport(payload.report, {
      expectUserId: payload.user_id,
      reuseExisting: true,
    })
    reportId = created.id as number
    const rid = reportId
    await patchReportOp(op.id, (p) => ({ ...p, report_id: rid }))
  }

  // 2. Photos, one at a time, each marked done as soon as it is up.
  const target = { projectId, sourceTable: 'daily_reports', sourceId: reportId, folder: `reports/${reportId}` }
  for (const [i, photo] of payload.photos.entries()) {
    if (photo.done) continue
    const uri = photoUri(photo)
    const info = await FileSystem.getInfoAsync(uri).catch(() => null)
    if (info && !info.exists) {
      // Gone from the phone (it was only in the cache and the OS cleared it).
      // Waiting will not bring it back; do not hold the report hostage for it.
      logError('sync_queue.report_photo_missing', new Error('Queued photo file is missing'), {
        opId: op.id, reportId, index: i, kept: photo.kept,
      })
    } else {
      const filePath = `project-${projectId}/reports/${reportId}/report-${reportId}-q${op.id}-${i}.${photo.ext}`
      await uploadPhotoFile({ uri, mimeType: photo.mime_type }, target, filePath, payload.user_id, { resume: true })
    }
    await patchReportOp(op.id, (p) => ({
      ...p,
      photos: p.photos.map((ph, j) => (j === i ? { ...ph, done: true } : ph)),
    }))
    if (photo.kept) await FileSystem.deleteAsync(uri, { idempotent: true }).catch(() => {})
  }

  // 3. Across to the shared jobsite — after the photos, so they travel too.
  //    Safe to repeat (the copy is updated in place). Only a lost connection
  //    keeps the op; a refusal is logged, since retrying will not change it.
  if (payload.forward) {
    try {
      await forwardToSharedJobsite('daily_reports', reportId)
    } catch (e: any) {
      if (isNetworkError(e)) throw e
      logError('sync_queue.report_forward', e, { opId: op.id, reportId })
    }
  }
}

// ── Expenses / receipts (2026-12-08) ────────────────────────────────────────
export const RECEIPTS_BUCKET = 'expense-receipts'

function safeFileName(name: string): string {
  return name.replace(/[^\w.\-]/g, '_')
}

/** Keep a new expense (and its receipt file) on the phone until there is signal. */
export async function queueExpense(args: {
  userId: string
  projectId: number
  row: ExpenseQueueOp['payload']['row']
  receipt?: { uri: string; name: string; mimeType: string } | null
}): Promise<void> {
  const id = makeId()
  let receipt: ExpenseQueueOp['payload']['receipt'] = null
  if (args.receipt) {
    const name = safeFileName(args.receipt.name || `receipt-${id}.jpg`)
    const folder = opFolder(id)
    const rel = `${REPORT_DIR}/${id}/${name}`
    let kept = false
    if (folder) {
      try {
        await FileSystem.makeDirectoryAsync(folder, { intermediates: true }).catch(() => {})
        await FileSystem.copyAsync({ from: args.receipt.uri, to: `${FileSystem.documentDirectory}${rel}` })
        kept = true
      } catch (e) {
        logError('sync_queue.copy_receipt', e, { opId: id })
      }
    }
    receipt = { path: kept ? rel : args.receipt.uri, kept, name, mime_type: args.receipt.mimeType || 'image/jpeg' }
  }
  const op: ExpenseQueueOp = {
    id,
    kind: 'expense',
    payload: { user_id: args.userId, project_id: args.projectId, row: args.row, receipt },
    queued_at: new Date().toISOString(),
    attempts: 0,
  }
  await mutateQueue((ops) => [...ops, op])
  await notify()
}

/** Expenses for one job that are still waiting on the phone, for the Expenses screen. */
export async function pendingExpenses(projectId: number): Promise<ExpenseQueueOp[]> {
  return (await readQueue()).filter(
    (op): op is ExpenseQueueOp => op.kind === 'expense' && op.payload.project_id === projectId,
  )
}

async function drainExpense(op: ExpenseQueueOp): Promise<void> {
  const { payload } = op
  const { data: { session } } = await supabase.auth.getSession()
  if (!session?.user) throw new Error('Not signed in.')
  if (session.user.id !== payload.user_id) {
    throw new Error('Queued by a different user; waiting for them to sign in.')
  }

  // 1. The file, to a path fixed by this op.
  let receiptPath: string | null = null
  let receiptUrl: string | null = null
  if (payload.receipt) {
    const path = `project-${payload.project_id}/q${op.id}_${payload.receipt.name}`
    const uri = payload.receipt.kept && FileSystem.documentDirectory
      ? `${FileSystem.documentDirectory}${payload.receipt.path}`
      : payload.receipt.path
    const info = await FileSystem.getInfoAsync(uri).catch(() => null)
    if (info && !info.exists) {
      // Gone from the phone. File the expense without it rather than never.
      logError('sync_queue.receipt_missing', new Error('Queued receipt file is missing'), { opId: op.id })
    } else {
      const resp = await fetch(uri)
      if (!resp.ok) throw new Error('Could not read the saved receipt.')
      const buf = await resp.arrayBuffer()
      const { error } = await supabase.storage.from(RECEIPTS_BUCKET).upload(path, buf, {
        contentType: payload.receipt.mime_type, upsert: false,
      })
      if (error && !/already exists|duplicate/i.test(error.message || '')) throw new Error(error.message)
      receiptPath = path
      receiptUrl = supabase.storage.from(RECEIPTS_BUCKET).getPublicUrl(path).data.publicUrl
    }
  }

  // 2. The expense — unless an earlier try already filed it.
  let existing = supabase.from('project_expenses').select('id')
    .eq('project_id', payload.project_id).eq('created_by', payload.user_id)
  existing = receiptPath
    ? existing.eq('receipt_photo_path', receiptPath)
    : existing
        .eq('expense_type', payload.row.expense_type)
        .eq('amount', payload.row.amount)
        .eq('expense_date', payload.row.expense_date)
        .gte('created_at', op.queued_at)
  const { data: found, error: findErr } = await existing.limit(1)
  if (findErr) throw new Error(findErr.message)
  if (found && found.length) return

  const { error } = await supabase.from('project_expenses').insert({
    project_id: payload.project_id,
    ...payload.row,
    receipt_photo_url: receiptUrl,
    receipt_photo_path: receiptPath,
    created_by: payload.user_id,
  })
  if (error) throw new Error(error.message)
}

// ── Material requests and RFIs (2026-12-08) ─────────────────────────────────
const MATERIAL_PHOTO_BUCKET = 'material-photos'
const RFI_PHOTO_BUCKET = 'rfi-photos'

function fileExt(uri: string, name?: string | null): string {
  const raw = (name?.split('.').pop() || uri.split('?')[0].split('.').pop() || 'jpg').toLowerCase()
  const ext = raw.replace(/[^a-z0-9]/g, '')
  return ext && ext.length <= 5 ? ext : 'jpg'
}

/** Copy a picked file into this op's folder so the OS cannot clear it. */
async function keepFile(opId: string, index: number, file: { uri: string; name?: string | null; mimeType?: string | null }): Promise<QueuedFile> {
  const ext = fileExt(file.uri, file.name)
  const folder = opFolder(opId)
  const rel = `${REPORT_DIR}/${opId}/${index}.${ext}`
  if (folder) {
    try {
      await FileSystem.makeDirectoryAsync(folder, { intermediates: true }).catch(() => {})
      await FileSystem.copyAsync({ from: file.uri, to: `${FileSystem.documentDirectory}${rel}` })
      return { path: rel, kept: true, mime_type: file.mimeType ?? null, ext }
    } catch (e) {
      logError('sync_queue.copy_file', e, { opId, index })
    }
  }
  return { path: file.uri, kept: false, mime_type: file.mimeType ?? null, ext }
}

function fileUri(f: QueuedFile): string {
  return f.kept && FileSystem.documentDirectory ? `${FileSystem.documentDirectory}${f.path}` : f.path
}

/** Upload a kept file to a fixed path. False when the file is gone from the phone. */
async function uploadKept(bucket: string, path: string, f: QueuedFile, opId: string): Promise<boolean> {
  const uri = fileUri(f)
  const info = await FileSystem.getInfoAsync(uri).catch(() => null)
  if (info && !info.exists) {
    logError('sync_queue.file_missing', new Error('Queued file is missing'), { opId, bucket })
    return false
  }
  const resp = await fetch(uri)
  if (!resp.ok) throw new Error('Could not read the saved photo.')
  const buf = await resp.arrayBuffer()
  const { error } = await supabase.storage.from(bucket).upload(path, buf, {
    contentType: f.mime_type || 'image/jpeg', upsert: false,
  })
  if (error && !/already exists|duplicate/i.test(error.message || '')) throw new Error(error.message)
  return true
}

async function requireUser(userId: string): Promise<void> {
  const { data: { session } } = await supabase.auth.getSession()
  if (!session?.user) throw new Error('Not signed in.')
  if (session.user.id !== userId) throw new Error('Queued by a different user; waiting for them to sign in.')
}

/** Forward after a save: only a lost connection keeps the op; a refusal is logged. */
async function forwardQuietly(table: 'material_requests' | 'rfis', id: number, opId: string): Promise<void> {
  try {
    await forwardToSharedJobsite(table, id)
  } catch (e: any) {
    if (isNetworkError(e)) throw e
    logError(`sync_queue.${table}_forward`, e, { opId, id })
  }
}

export async function queueMaterialRequest(args: {
  userId: string
  projectId: number
  batchId: string
  forward: boolean
  lines: (Omit<MaterialRequestQueueOp['payload']['lines'][number], 'photo' | 'photo_url'> & { photoUri: string | null })[]
}): Promise<void> {
  const id = makeId()
  const lines: MaterialRequestQueueOp['payload']['lines'] = []
  for (const [i, l] of args.lines.entries()) {
    const { photoUri, ...rest } = l
    lines.push({ ...rest, photo: photoUri ? await keepFile(id, i, { uri: photoUri, mimeType: 'image/jpeg' }) : null, photo_url: null })
  }
  const op: MaterialRequestQueueOp = {
    id, kind: 'material_request',
    payload: { user_id: args.userId, project_id: args.projectId, batch_id: args.batchId, forward: args.forward, lines },
    queued_at: new Date().toISOString(), attempts: 0,
  }
  await mutateQueue((ops) => [...ops, op])
  await notify()
}

export async function pendingMaterialRequests(projectId: number): Promise<MaterialRequestQueueOp[]> {
  return (await readQueue()).filter(
    (op): op is MaterialRequestQueueOp => op.kind === 'material_request' && op.payload.project_id === projectId,
  )
}

async function drainMaterialRequest(op: MaterialRequestQueueOp): Promise<void> {
  const { payload } = op
  await requireUser(payload.user_id)

  // 1. Photos, each url saved into the op as soon as it is up.
  for (const [i, line] of payload.lines.entries()) {
    if (!line.photo || line.photo_url) continue
    const path = `${payload.project_id}/q${op.id}-${i}.${line.photo.ext}`
    const ok = await uploadKept(MATERIAL_PHOTO_BUCKET, path, line.photo, op.id)
    const url = ok ? supabase.storage.from(MATERIAL_PHOTO_BUCKET).getPublicUrl(path).data.publicUrl : null
    line.photo_url = url
    await mutateQueue((ops) => ops.map((o) => (o.id === op.id && o.kind === 'material_request'
      ? { ...o, payload: { ...o.payload, lines: o.payload.lines.map((l, j) => (j === i ? { ...l, photo_url: url, photo: url ? l.photo : null } : l)) } }
      : o)))
  }

  // 2. The lines, once.
  const { data: existing, error: findErr } = await supabase.from('material_requests')
    .select('id').eq('project_id', payload.project_id).eq('batch_id', payload.batch_id)
  if (findErr) throw new Error(findErr.message)
  let ids = ((existing as any[]) || []).map((r) => r.id as number)
  if (!ids.length) {
    const { data: inserted, error } = await supabase.from('material_requests').insert(payload.lines.map((l) => ({
      project_id: payload.project_id,
      item_name: l.item_name, qty: l.qty, unit: l.unit, note: l.note, barcode: l.barcode,
      material_id: l.material_id, photo_url: l.photo_url,
      batch_id: payload.batch_id, requested_by: payload.user_id,
    }))).select('id')
    if (error) throw new Error(error.message)
    ids = ((inserted as any[]) || []).map((r) => r.id as number)
  }

  // 3. Across, if asked.
  if (payload.forward) for (const rid of ids) await forwardQuietly('material_requests', rid, op.id)
}

export async function queueRfi(args: {
  userId: string
  projectId: number
  ownerOrg: string | null
  forward: boolean
  fields: RfiQueueOp['payload']['fields']
  photos: { uri: string; fileName?: string | null; mimeType?: string | null }[]
}): Promise<void> {
  const id = makeId()
  const photos: RfiQueueOp['payload']['photos'] = []
  for (const [i, p] of args.photos.entries()) {
    photos.push({ ...(await keepFile(id, i, { uri: p.uri, name: p.fileName, mimeType: p.mimeType })), done: false })
  }
  const op: RfiQueueOp = {
    id, kind: 'rfi',
    payload: { user_id: args.userId, project_id: args.projectId, owner_org: args.ownerOrg, forward: args.forward, fields: args.fields, rfi_id: null, photos },
    queued_at: new Date().toISOString(), attempts: 0,
  }
  await mutateQueue((ops) => [...ops, op])
  await notify()
}

export async function pendingRfis(projectId: number): Promise<RfiQueueOp[]> {
  return (await readQueue()).filter(
    (op): op is RfiQueueOp => op.kind === 'rfi' && op.payload.project_id === projectId,
  )
}

async function patchRfiOp(opId: string, fn: (p: RfiQueueOp['payload']) => RfiQueueOp['payload']): Promise<void> {
  await mutateQueue((ops) => ops.map((o) => (o.id === opId && o.kind === 'rfi' ? { ...o, payload: fn(o.payload) } : o)))
}

async function drainRfi(op: RfiQueueOp): Promise<void> {
  const { payload } = op
  await requireUser(payload.user_id)

  // 1. The RFI, once. A phone clock a few minutes fast must not hide the row
  //    an earlier try made, hence the ten-minute allowance.
  let rfiId = payload.rfi_id
  if (!rfiId) {
    const since = new Date(new Date(op.queued_at).getTime() - 10 * 60 * 1000).toISOString()
    const { data: found, error: findErr } = await supabase.from('rfis').select('id')
      .eq('project_id', payload.project_id).eq('asked_by', payload.user_id)
      .eq('subject', payload.fields.subject).gte('created_at', since).limit(1)
    if (findErr) throw new Error(findErr.message)
    if (found && found.length) {
      rfiId = (found[0] as any).id as number
    } else {
      const { data, error } = await supabase.from('rfis')
        .insert({ project_id: payload.project_id, asked_by: payload.user_id, ...payload.fields }).select('id').single()
      if (error) throw new Error(error.message)
      rfiId = (data as any).id as number
    }
    const rid = rfiId
    await patchRfiOp(op.id, (p) => ({ ...p, rfi_id: rid }))
  }

  // 2. Photos, each marked done as soon as its row exists.
  for (const [i, ph] of payload.photos.entries()) {
    if (ph.done) continue
    const name = `rfi-${rfiId}-q${op.id}-${i}.${ph.ext}`
    const path = payload.owner_org ? `${payload.owner_org}/${payload.project_id}/${name}` : `${payload.project_id}/${name}`
    if (await uploadKept(RFI_PHOTO_BUCKET, path, ph, op.id)) {
      const { data: have } = await supabase.from('project_photos').select('id')
        .eq('source_table', 'rfis').eq('source_id', rfiId).eq('file_path', path).limit(1)
      if (!have || !have.length) {
        const { error } = await supabase.from('project_photos').insert({
          project_id: payload.project_id, source_table: 'rfis', source_id: rfiId, source: 'rfi',
          file_path: path,
          file_url: supabase.storage.from(RFI_PHOTO_BUCKET).getPublicUrl(path).data.publicUrl,
          uploaded_by: payload.user_id,
        })
        if (error) throw new Error(error.message)
      }
    }
    await patchRfiOp(op.id, (p) => ({ ...p, photos: p.photos.map((x, j) => (j === i ? { ...x, done: true } : x)) }))
    if (ph.kept) await FileSystem.deleteAsync(fileUri(ph), { idempotent: true }).catch(() => {})
  }

  // 3. Across, after the photos so they travel too.
  if (payload.forward) await forwardQuietly('rfis', rfiId, op.id)
}

const FILE_KINDS: QueueOp['kind'][] = ['daily_report', 'expense', 'material_request', 'rfi']

async function removeOpFiles(op: QueueOp): Promise<void> {
  if (!FILE_KINDS.includes(op.kind)) return
  const folder = opFolder(op.id)
  if (folder) await FileSystem.deleteAsync(folder, { idempotent: true }).catch(() => {})
}

/** A supabase error that waiting for signal could fix. */
export function isNetworkError(err: { message?: string } | null | undefined): boolean {
  const msg = (err?.message || '').toLowerCase()
  return msg.includes('network') || msg.includes('fetch') || msg.includes('timed out') || msg.includes('timeout')
}

// ── Drain ───────────────────────────────────────────────────────────────────
let draining = false

export async function drainQueue(): Promise<{ synced: number; remaining: number }> {
  if (draining) return { synced: 0, remaining: 0 }
  draining = true
  let synced = 0
  try {
    // A snapshot of what to work through. Results are written back one op at a
    // time under the lock (2026-12-08), never as a whole list, so ops queued
    // while this runs are kept, and progress survives a crash mid-drain.
    const ops = await readQueue()
    if (ops.length === 0) return { synced: 0, remaining: 0 }

    for (const op of ops) {
      try {
        if (op.kind === 'clock_in') {
          const { error } = await supabase.from('time_entries').insert(op.payload)
          if (error) throw new Error(error.message)
        } else if (op.kind === 'clock_out') {
          const { time_entry_id, ...fields } = op.payload
          const { error } = await supabase
            .from('time_entries')
            .update(fields)
            .eq('id', time_entry_id)
            .is('clock_out_time', null)   // never overwrite a clock-out the office already set
          if (error) throw new Error(error.message)
        } else if (op.kind === 'task_status_update') {
          const { error } = await supabase
            .from('project_tasks')
            .update({ status: op.payload.status })
            .eq('id', op.payload.task_id)
          if (error) throw new Error(error.message)
        } else if (op.kind === 'my_day_tick') {
          const { error } = await supabase.rpc('my_day_tick', {
            p_kind: op.payload.tick_kind, p_id: op.payload.item_id, p_done: op.payload.done,
          })
          if (error) throw new Error(error.message)
        } else if (op.kind === 'daily_report') {
          await drainDailyReport(op)
        } else if (op.kind === 'expense') {
          await drainExpense(op)
        } else if (op.kind === 'material_request') {
          await drainMaterialRequest(op)
        } else if (op.kind === 'rfi') {
          await drainRfi(op)
        }
        // Only now, after it fully succeeded, does the op leave the queue.
        await mutateQueue((cur) => cur.filter((o) => o.id !== op.id))
        await removeOpFiles(op)
        synced++
      } catch (e) {
        // Keep the op for the next attempt; bump attempts so we can
        // surface "stuck" ops in a future maintenance pass.
        await mutateQueue((cur) => cur.map((o) => (o.id === op.id ? { ...o, attempts: o.attempts + 1 } : o)))
        // A report that keeps failing for a reason other than signal (RLS, a
        // removed project) would otherwise wait silently forever.
        // Logged on the first failure and every tenth after, not on every
        // foreground. (No-signal failures are dropped by the logger as noise.)
        const n = op.attempts + 1
        // 2026-12-15: clock-ins and clock-outs too. A queued clock-in the server
        // refuses is a shift that never reaches payroll, and the worker only
        // ever sees "still syncing".
        const logged = FILE_KINDS.includes(op.kind) || op.kind === 'clock_in' || op.kind === 'clock_out'
        if (logged && (n === 1 || n % 10 === 0)) {
          logError(`sync_queue.${op.kind}`, e, { opId: op.id, attempts: n })
        }
      }
    }
    await notify()
    return { synced, remaining: await pendingCount() }
  } finally {
    draining = false
  }
}

// ── Auto-drain on reconnect ─────────────────────────────────────────────────
let netUnsubscribe: (() => void) | null = null
let appStateSub: { remove: () => void } | null = null

export function startAutoDrain(): () => void {
  // Idempotent: tearing down a previous listener if startAutoDrain is
  // called more than once (e.g. on hot-reload during dev).
  if (netUnsubscribe) netUnsubscribe()
  netUnsubscribe = NetInfo.addEventListener((state) => {
    if (state.isConnected && state.isInternetReachable !== false) {
      drainQueue().catch(() => {})
    }
  })
  // 2026-12-08: also when the app comes back to the front. NetInfo only fires
  // on a CHANGE, so a save that failed on a weak-but-connected signal would
  // otherwise wait for the next network flip or app restart.
  if (appStateSub) appStateSub.remove()
  appStateSub = AppState.addEventListener('change', (next) => {
    if (next === 'active') drainQueue().catch(() => {})
  })
  // One-shot drain on attach in case we're already online.
  drainQueue().catch(() => {})
  return () => {
    if (netUnsubscribe) {
      netUnsubscribe()
      netUnsubscribe = null
    }
    if (appStateSub) {
      appStateSub.remove()
      appStateSub = null
    }
  }
}

// Quick connectivity probe. Used by clockIn() to decide whether to try
// the supabase call directly or skip straight to queue. We don't fail
// based on isInternetReachable === null (some networks don't report it
// reliably) — only treat false as "definitely offline".
export async function isOnline(): Promise<boolean> {
  const state = await NetInfo.fetch()
  if (state.isConnected === false) return false
  if (state.isInternetReachable === false) return false
  return true
}
