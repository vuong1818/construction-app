// The inbox: field records and events shown until the reader marks them read.
// Read state is per person (inbox_reads); the list comes from the
// inbox_items() RPC — this work week and the one before, newest first.
// Mirrors lib/inbox.js on the web.
import { supabase } from './supabase'

export type InboxKind =
  | 'daily_report' | 'rfi' | 'material_request'
  | 'rfi_answered' | 'request_handled' | 'shift_corrected' | 'estimate_accepted' | 'app_update'
  | 'task_assigned' | 'time_off_decided' | 'time_off_requested' | 'shift_still_open'

export type InboxItem = {
  kind: InboxKind
  id: number
  project_id: number | null
  project_name: string | null
  title: string
  // The same title in Spanish (2026-12-08, migration
  // 20261208000200_spanish_notifications). Null when there is no Spanish
  // version, and absent altogether from a server that predates the migration,
  // so read it through inboxTitle() rather than directly.
  title_es?: string | null
  meta: string | null
  created_at: string
  is_read: boolean
}

// The title to show: Spanish for a Spanish reader when the server has one,
// otherwise the English title every row carries.
export function inboxTitle(item: InboxItem, language: string): string {
  return language === 'es' && item.title_es ? item.title_es : item.title
}

export async function loadInbox(): Promise<InboxItem[]> {
  const { data, error } = await supabase.rpc('inbox_items')
  if (error) throw error
  return (data || []) as InboxItem[]
}

export async function markInboxRead(kind: InboxKind, id: number): Promise<void> {
  const { error } = await supabase.rpc('inbox_mark_read', { p_kind: kind, p_id: id })
  if (error) throw error
}

export async function markAllInboxRead(): Promise<number> {
  const { data, error } = await supabase.rpc('inbox_mark_all_read')
  if (error) throw error
  return (data as number) || 0
}

// Where an item opens on the phone.
export function inboxRoute(item: InboxItem): string {
  const p = item.project_id ? `/project/${item.project_id}` : '/projects'
  switch (item.kind) {
    case 'daily_report':
      return `${p}/report/${item.id}`
    case 'rfi':
    case 'rfi_answered':
      return `${p}/rfis`
    case 'material_request':
    case 'request_handled':
      return `${p}/material-requests`
    case 'estimate_accepted':
      return p
    case 'shift_corrected':
      return '/timesheet'
    case 'app_update':
      return '/'
    case 'task_assigned':
      return item.project_id ? `${p}/tasks` : '/my-schedule'
    case 'time_off_decided':
      return '/request-time-off'
    case 'time_off_requested':
      return '/manager/time-off'
    case 'shift_still_open':
      return '/'
    default:
      return p
  }
}

// The current week is listed; older unread items collapse to one count.
export function splitInbox(items: InboxItem[], weekStart: Date) {
  const ws = weekStart.getTime()
  const thisWeek = items.filter(i => new Date(i.created_at).getTime() >= ws)
  const olderUnread = items.filter(i => new Date(i.created_at).getTime() < ws && !i.is_read).length
  const unread = items.filter(i => !i.is_read).length
  return { thisWeek, olderUnread, unread }
}

export function inboxMeta(item: InboxItem): string {
  const when = item.created_at
    ? new Date(item.created_at).toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' })
    : ''
  return [item.project_name, item.meta, when].filter(Boolean).join(' · ')
}
