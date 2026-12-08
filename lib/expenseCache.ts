// 2026-12-08: what the Expenses screen needs to open with no signal.
//
// A receipt is often photographed where there is no signal — the back of a
// supply house, a basement. The screen used to load the expense types, the
// vendor list and the job's expenses from the server and show an error page
// when it could not, so the worker never even reached the form.
//
// Two small caches, per signed-in person:
//   lookups   expense types, vendors and the person's role — the same for
//             every job, so one visit to ANY job's expenses (or Home, which
//             prefetches them) is enough for every job;
//   per job   that job's name and the expenses already filed, to show what
//             is there.
// The server is still the source of truth: these are only read when it
// cannot be reached, and the screen says so.

import AsyncStorage from '@react-native-async-storage/async-storage'
import { supabase } from './supabase'

export type CachedExpenseType = { id: number; value: string; label: string; sort_order: number; deleted_at: string | null }
export type CachedVendor = { id: number; name: string; deleted_at: string | null }
export type ExpenseLookups = { types: CachedExpenseType[]; vendors: CachedVendor[]; role: string | null; saved_at: string }
export type ExpenseJobCache<E> = { project: { id: number; name: string } | null; expenses: E[]; saved_at: string }

const lookupsKey = (uid: string) => `expenseLookups:v1:${uid}`
const jobKey = (uid: string, projectId: number) => `expensesJob:v1:${uid}:${projectId}`

async function readJson<T>(key: string): Promise<T | null> {
  try {
    const raw = await AsyncStorage.getItem(key)
    return raw ? (JSON.parse(raw) as T) : null
  } catch {
    return null
  }
}

export function saveExpenseLookups(uid: string, lookups: Omit<ExpenseLookups, 'saved_at'>): void {
  AsyncStorage.setItem(lookupsKey(uid), JSON.stringify({ ...lookups, saved_at: new Date().toISOString() })).catch(() => {})
}

export function readExpenseLookups(uid: string): Promise<ExpenseLookups | null> {
  return readJson<ExpenseLookups>(lookupsKey(uid))
}

export function saveExpenseJob<E>(uid: string, projectId: number, job: Omit<ExpenseJobCache<E>, 'saved_at'>): void {
  AsyncStorage.setItem(jobKey(uid, projectId), JSON.stringify({ ...job, saved_at: new Date().toISOString() })).catch(() => {})
}

export function readExpenseJob<E>(uid: string, projectId: number): Promise<ExpenseJobCache<E> | null> {
  return readJson<ExpenseJobCache<E>>(jobKey(uid, projectId))
}

/**
 * Called by Home once it has loaded with signal, so the Expenses screen can
 * open offline even on a job whose expenses were never opened before.
 * Quiet: any failure just leaves the previous cache in place.
 */
export async function prefetchExpenseLookups(uid: string): Promise<void> {
  try {
    const [me, types, vendors] = await Promise.all([
      supabase.from('profiles').select('role').eq('id', uid).single(),
      supabase.from('expense_types').select('id, value, label, sort_order, deleted_at').eq('scope', 'project').order('sort_order'),
      supabase.from('vendors').select('id, name, deleted_at').order('name'),
    ])
    if (types.error || vendors.error) return
    saveExpenseLookups(uid, {
      types: (types.data || []) as CachedExpenseType[],
      vendors: (vendors.data || []) as CachedVendor[],
      role: (me.data as any)?.role ?? null,
    })
  } catch {
    /* keep whatever was cached before */
  }
}
