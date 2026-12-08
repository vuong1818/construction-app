// A project's contract value — ONE rule, everywhere. (2026-12-07)
//
// Copy of the web portal's lib/contractSum.js, and the JS twin of SQL
// public.project_contract_sums() that board_projects() (owner board, project
// header) reads. Change all three together, or the office and the field quote
// different contract values for the same job.
//
// The rule is the AIA G702 one the pay application prints:
//
//   original contract sum  = SOV lines that are not change orders
//   net change by C.O.s    = SOV change-order lines (deductive ones negative)
//   contract sum to date   = the two added
//
// The SOV, not the estimate total, because only the SOV moves when an unbilled
// line is renegotiated. One fallback, for jobs accepted before the SOV
// existed: when the SOV has no base value, the original is the accepted,
// non-archived estimates that are NOT already on the SOV — so a change order
// on the schedule is never counted a second time as a base estimate. (The
// manager Finance screen used to take every accepted estimate as the base and
// add the change-order lines on top, which counted every change order twice.)

export type ContractSovItem = {
  project_id?: number
  scheduled_value: number | string | null
  is_change_order: boolean | null
  source_estimate_id?: number | null
}
export type ContractEstimate = {
  id: number
  project_id?: number
  total_amount: number | string | null
}
export type ContractSum = { original: number; changeOrders: number; toDate: number }

const num = (v: unknown) => Number(v) || 0

export function contractSum(
  { items = [], estimates = [] }: { items?: ContractSovItem[] | null; estimates?: ContractEstimate[] | null } = {},
): ContractSum {
  let base = 0
  let changeOrders = 0
  const onSov = new Set<number>()
  for (const i of items || []) {
    if (i.source_estimate_id != null) onSov.add(i.source_estimate_id)
    if (i.is_change_order) changeOrders += num(i.scheduled_value)
    else base += num(i.scheduled_value)
  }
  const original = base !== 0
    ? base
    : (estimates || [])
        .filter(e => !onSov.has(e.id))
        .reduce((s, e) => s + num(e.total_amount), 0)
  return { original, changeOrders, toDate: original + changeOrders }
}

// Many projects at once. Rows must carry project_id.
export function contractSumsByProject(
  { items = [], estimates = [] }: { items?: ContractSovItem[] | null; estimates?: ContractEstimate[] | null } = {},
): Map<number, ContractSum> {
  const groups = new Map<number, { items: ContractSovItem[]; estimates: ContractEstimate[] }>()
  const bucket = (id: number) => {
    let g = groups.get(id)
    if (!g) { g = { items: [], estimates: [] }; groups.set(id, g) }
    return g
  }
  for (const i of items || []) if (i.project_id != null) bucket(i.project_id).items.push(i)
  for (const e of estimates || []) if (e.project_id != null) bucket(e.project_id).estimates.push(e)
  const out = new Map<number, ContractSum>()
  for (const [id, g] of groups) out.set(id, contractSum(g))
  return out
}

// Column lists, so every caller selects the same fields and none forgets
// source_estimate_id (without it the fallback cannot tell what is on the SOV).
export const CONTRACT_SOV_COLUMNS = 'project_id, scheduled_value, is_change_order, source_estimate_id'
export const CONTRACT_ESTIMATE_COLUMNS = 'id, project_id, total_amount'
