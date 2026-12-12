import { WEB_BASE } from './config'
import { supabase } from './supabase'

// Tell billing the owner changed. (2026-12-12)
//
// Names, phones and roles are saved straight to the database, so the billing
// system never heard that a company had a new owner and kept sending invoices to
// the old one. Call after any such save. Fire and forget: the web's daily cron
// repeats it, so a miss is fixed by morning.
export async function syncBillingContact() {
  try {
    const { data: { session } } = await supabase.auth.getSession()
    if (!session) return
    await fetch(`${WEB_BASE}/api/billing/sync-owner`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${session.access_token}` },
    })
  } catch { /* the cron catches up */ }
}
