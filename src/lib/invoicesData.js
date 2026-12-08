// Data layer for invoices + line items. Invoices are real billing documents
// (distinct from invoice_schedules, which is the recurring-billing config).
// Payment links are minted through the `payments` edge function (Run Merchant)
// so merchant credentials stay server-side.
import { supabase } from './supabaseClient.js'
import { invoicePaymentUrl, emailInvoice as emailInvoicePay } from './paymentsData.js'
import { logActivity } from './activityData.js'
import { loadSettings } from './settingsData.js'
import { sendSms, renderTemplate } from './smsData.js'

const DEFAULT_INVOICE_TPL = 'Hi {customerName}, invoice {invoiceNumber} for {total} is ready. Pay here: {payLink} — {companyName}'

const money = (v) => '$' + Number(v || 0).toFixed(2)

export const INVOICE_STATUS = ['draft', 'sent', 'paid', 'void']

// How a manually marked-paid invoice was paid. 'card' is never in this list —
// it's stamped server-side when a gateway charge (pay page, take-payment,
// autopay, webhook) flips the invoice.
export const PAYMENT_METHODS = [
  { value: 'cash', label: 'Cash' },
  { value: 'check', label: 'Check' },
  { value: 'ach', label: 'ACH / Bank transfer' },
  { value: 'zelle', label: 'Zelle' },
  { value: 'cash_app', label: 'Cash App' },
  { value: 'venmo', label: 'Venmo' },
  { value: 'credit', label: 'Valet-Waste Credit' },
  { value: 'service_swap', label: 'Service for Service' },
  { value: 'other', label: 'Other' },
]

export function paymentMethodLabel(value) {
  if (value === 'card') return 'Card (online)'
  return PAYMENT_METHODS.find((m) => m.value === value)?.label || ''
}

const num = (v) => (v == null || v === '' ? 0 : Number(v))
export const round2 = (v) => Math.round(num(v) * 100) / 100

// --- date-range presets (shared by the Dashboard KPIs and the Invoices board)
// Paid invoices count by their PAID date, everything else by issue date, so
// "This month" reads as "collected/billed this month" everywhere.
export const INVOICE_DATE_PRESETS = [
  { id: 'thisMonth', label: 'This month' },
  { id: 'lastMonth', label: 'Last month' },
  { id: 'last30', label: 'Last 30 days' },
  { id: 'thisQuarter', label: 'This quarter' },
  { id: 'lastQuarter', label: 'Last quarter' },
  { id: 'thisYear', label: 'This year' },
  { id: 'lastYear', label: 'Last year' },
  { id: 'all', label: 'All time' },
]

const dstr = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`

export function presetRange(preset, now = new Date()) {
  const mStart = new Date(now.getFullYear(), now.getMonth(), 1)
  const mEnd = new Date(now.getFullYear(), now.getMonth() + 1, 0)
  const qFirstMonth = Math.floor(now.getMonth() / 3) * 3
  const qStart = new Date(now.getFullYear(), qFirstMonth, 1)
  const qEnd = new Date(now.getFullYear(), qFirstMonth + 3, 0)
  const lastQEnd = new Date(now.getFullYear(), qFirstMonth, 0)
  const lastQStart = new Date(lastQEnd.getFullYear(), lastQEnd.getMonth() - 2, 1)
  const yEnd = new Date(now.getFullYear(), 11, 31)
  switch (preset) {
    // "This month/quarter/year" span the WHOLE period, not month-to-date:
    // draft invoices are often dated month-end (e.g. 11-30 for the month's
    // billing run), and a to=today window silently hid them from the list
    // while the dashboard draft banner counts them regardless (Randy's
    // "82 on the dashboard, can't pull them up on Invoicing" report).
    case 'thisMonth': return [dstr(mStart), dstr(mEnd)]
    case 'lastMonth': return [dstr(new Date(now.getFullYear(), now.getMonth() - 1, 1)), dstr(new Date(now.getFullYear(), now.getMonth(), 0))]
    case 'last30': return [dstr(new Date(now.getFullYear(), now.getMonth(), now.getDate() - 30)), dstr(now)]
    case 'thisQuarter': return [dstr(qStart), dstr(qEnd)]
    case 'lastQuarter': return [dstr(lastQStart), dstr(lastQEnd)]
    case 'thisYear': return [dstr(new Date(now.getFullYear(), 0, 1)), dstr(yEnd)]
    case 'lastYear': return [dstr(new Date(now.getFullYear() - 1, 0, 1)), dstr(new Date(now.getFullYear() - 1, 11, 31))]
    default: return ['', '']
  }
}

export function invoiceInRange(inv, from, to) {
  const d = (inv.status === 'paid' && inv.paidAt ? String(inv.paidAt) : inv.issueDate || inv.createdAt || '').slice(0, 10)
  return !!d && (!from || d >= from) && (!to || d <= to)
}

export function filterInvoicesByPreset(invoices, preset) {
  const [from, to] = presetRange(preset)
  if (!from && !to) return invoices
  return invoices.filter((i) => invoiceInRange(i, from, to))
}

// Compute a line's amount + the invoice subtotal/total from items & discount.
export function lineAmount(item) {
  return round2(num(item.quantity) * num(item.unitPrice))
}
export function invoiceTotals(items, discount = 0) {
  const subtotal = round2((items || []).reduce((s, it) => s + lineAmount(it), 0))
  const total = round2(Math.max(0, subtotal - num(discount)))
  return { subtotal, total }
}

function mapInvoice(row) {
  const items = (row.invoice_line_items || [])
    .slice()
    .sort((a, b) => (a.position ?? 0) - (b.position ?? 0))
    .map((li) => ({
      id: li.id,
      title: li.title || '',
      description: li.description || '',
      quantity: num(li.quantity),
      unitPrice: num(li.unit_price),
      amount: num(li.amount),
      stopId: li.stop_id || null,
      mistake: !!li.mistake,
      mistakeNote: li.mistake_note || '',
    }))
  return {
    id: row.id,
    customerId: row.customer_id,
    customerName: row.customers?.name || '',
    customerContact: row.customers?.contact_name || '',
    customerEmail: row.customers?.email || '',
    customerPhone: row.customers?.contact_phone || row.customers?.phone || '',
    customerAddress: row.customers?.address || '',
    // Card on file (Run Merchant vault) — powers the staff "Take payment"
    // modal's charge-saved-card shortcut and the Billing run board. A card
    // saved without its billing ZIP can't be charged (surcharge-enabled MID
    // declines with "Surcharge Not Supported") — flagged as needsZip.
    savedCard: row.customers?.run_vault_id
      ? {
          brand: row.customers.run_card_brand || 'card',
          last4: row.customers.run_card_last4 || '••••',
          needsZip: !row.customers.run_card_zip,
          // American Express prohibits surcharging — an Amex on the
          // surcharge-enabled MID declines "Surcharge Not Supported" every
          // time, so the run sends instead of charging (like a missing ZIP).
          noSurcharge: String(row.customers.run_card_brand || '').toLowerCase() === 'amex',
        }
      : null,
    number: row.number,
    status: row.status,
    // Line tag for the combined Junk/Waste board — comes from the client's
    // business_line (invoices have no line column of their own).
    businessLine: row.customers?.business_line || 'waste',
    // Bill-to override — what the invoice DOCUMENT shows (email, pay page,
    // PDF) instead of the assigned customer's name/email/phone, e.g. a
    // property manager's end client for insurance purposes.
    billToName: row.bill_to_name || '',
    billToEmail: row.bill_to_email || '',
    billToPhone: row.bill_to_phone || '',
    issueDate: row.issue_date,
    dueDate: row.due_date,
    notes: row.notes || '',
    discount: num(row.discount),
    subtotal: num(row.subtotal),
    total: num(row.total),
    tipAmount: num(row.tip_amount),
    stripePaymentUrl: row.payment_url || row.stripe_payment_url || null,
    paymentUrl: row.payment_url || row.stripe_payment_url || null,
    runTransId: row.run_trans_id || null,
    sentAt: row.sent_at,
    paidAt: row.paid_at,
    viewedAt: row.viewed_at || null, // first open of the pay link (Billing run tab)
    paymentMethod: row.payment_method || null,
    surchargeAmount: num(row.surcharge_amount), // card-processing fee passed through on gateway charges
    checkNumber: row.check_number || '',
    paymentNote: row.payment_note || '',
    declineCode: row.decline_code || '',
    declineNote: row.decline_note || '',
    declinedAt: row.declined_at || null,
    creditStatus: row.credit_status || null, // null | 'needed' (mistake flagged) | 'credited' (credit issued)
    createdAt: row.created_at,
    archivedAt: row.archived_at || null, // archive = void + keep (mig 0078)
    archivedBy: row.archived_by || null,
    needsReview: !!row.needs_review, // incorrect — held from billing run + portal until cleared (mig 0080)
    reviewNote: row.review_note || '',
    reviewMarkedBy: row.review_marked_by || '',
    reviewMarkedAt: row.review_marked_at || null,
    // Refund audit (mig 0087) — refund_charge action in the payments fn.
    refundCents: row.refund_cents || 0,
    refundReason: row.refund_reason || '',
    refundAt: row.refund_at || null,
    refundBy: row.refund_by || '',
    refundTransId: row.refund_trans_id || '',
    items,
  }
}

const SELECT = '*, customers(name,email,phone,contact_name,contact_phone,address,business_line,run_vault_id,run_card_brand,run_card_last4,run_card_zip), invoice_line_items(*)'

export async function loadInvoices(line) {
  const { data, error } = await supabase
    .from('invoices')
    .select(SELECT)
    .order('created_at', { ascending: false })
  if (error) throw error
  const rows = line ? (data || []).filter((r) => (r.customers?.business_line || 'waste') === line) : (data || [])
  return rows.map(mapInvoice)
}

// One client's invoices, newest first — powers the Invoices card in the
// client record (Clients tab).
export async function loadInvoicesForCustomer(customerId, limit = 25) {
  const { data, error } = await supabase
    .from('invoices')
    .select('id, number, status, issue_date, due_date, subtotal, total, tip_amount, sent_at, paid_at, created_at')
    .eq('customer_id', customerId)
    .order('created_at', { ascending: false })
    .limit(limit)
  if (error) throw error
  return data || []
}

// Same history, but ALSO catches invoices stranded on duplicate client rows:
// other customers who share this client's email or phone, or who own a
// property with the same normalized service address. Matched rows come back
// with `matchReason` ('email' | 'phone' | 'address') + `matchName` so the UI
// can flag where they came from; the client's own rows have no matchReason.
export async function loadInvoicesForCustomerSmart(customerId, limit = 40) {
  const dig = (p) => String(p || '').replace(/\D/g, '').slice(-10) // last 10 digits
  const norm = (e) => String(e || '').trim().toLowerCase()

  const [{ data: me }, { data: others }, { data: myProps }] = await Promise.all([
    supabase.from('customers').select('id, name, email, phone').eq('id', customerId).maybeSingle(),
    supabase.from('customers').select('id, name, email, phone').neq('id', customerId),
    supabase.from('properties').select('id, norm_address').eq('customer_id', customerId),
  ])
  if (!me) throw new Error('Client not found.')

  const myEmail = norm(me.email)
  const myPhone = dig(me.phone)
  const myAddrs = new Set((myProps || []).map((p) => (p.norm_address || '').trim()).filter(Boolean))

  // customer id -> why they matched (first reason wins)
  const byKey = { email: new Map(), phone: new Map(), address: new Map() }
  for (const c of others || []) {
    if (myEmail && norm(c.email) && norm(c.email) === myEmail) byKey.email.set(c.id, c.name)
    else if (myPhone && dig(c.phone) && dig(c.phone) === myPhone) byKey.phone.set(c.id, c.name)
  }
  if (myAddrs.size) {
    const { data: theirProps } = await supabase
      .from('properties')
      .select('customer_id, norm_address')
      .not('customer_id', 'is', null)
      .in('norm_address', [...myAddrs].slice(0, 40))
    for (const p of theirProps || []) {
      if (p.customer_id === customerId || byKey.email.has(p.customer_id) || byKey.phone.has(p.customer_id)) continue
      if (!byKey.address.has(p.customer_id)) byKey.address.set(p.customer_id, null) // name filled below
    }
  }

  const matchIds = [...new Set([...byKey.email.keys(), ...byKey.phone.keys(), ...byKey.address.keys()])]
  const names = matchIds.length
    ? (await supabase.from('customers').select('id, name').in('id', matchIds)).data || []
    : []
  const nameOf = Object.fromEntries(names.map((n) => [n.id, n.name]))

  const ids = [customerId, ...matchIds].slice(0, 50)
  const { data: invoices, error } = await supabase
    .from('invoices')
    .select('id, number, status, issue_date, due_date, subtotal, total, tip_amount, sent_at, paid_at, created_at, customer_id, customers(name)')
    .in('customer_id', ids)
    .order('created_at', { ascending: false })
    .limit(limit)
  if (error) throw error

  return (invoices || []).map((inv) => {
    if (inv.customer_id === customerId) return inv
    const reason = byKey.email.has(inv.customer_id) ? 'email' : byKey.phone.has(inv.customer_id) ? 'phone' : 'address'
    return { ...inv, matchReason: reason, matchName: nameOf[inv.customer_id] || inv.customers?.name || '' }
  })
}

// ---- manual proof-of-service photos attached to an invoice ------------------
// Files live in the public `stop-photos` bucket under inv/<invoiceId>/ (no new
// bucket); the invoice_photos table tracks metadata. Photos with a stop_id
// render inside the matching line item; the rest render in the invoice's
// trailing photo grid.
const PHOTO_BUCKET = 'stop-photos'
const photoUrl = (path) => supabase.storage.from(PHOTO_BUCKET).getPublicUrl(path).data.publicUrl

export async function loadInvoicePhotos(invoiceId) {
  const { data, error } = await supabase
    .from('invoice_photos')
    .select('id, stop_id, path, taken_on, note, created_by, created_at')
    .eq('invoice_id', invoiceId)
    .order('created_at', { ascending: true })
  if (error) throw error
  return (data || []).map((r) => ({ ...r, url: photoUrl(r.path) }))
}

export async function uploadInvoicePhoto(invoiceId, file, { stopId = null, takenOn = null, note = null, createdBy = null } = {}) {
  const ext = (file.name && file.name.split('.').pop()) || 'jpg'
  const path = `inv/${invoiceId}/${crypto.randomUUID()}.${ext.toLowerCase()}`
  const { error: upErr } = await supabase.storage.from(PHOTO_BUCKET).upload(path, file, {
    cacheControl: '3600', contentType: file.type || 'image/jpeg', upsert: false,
  })
  if (upErr) throw upErr
  const { data, error } = await supabase
    .from('invoice_photos')
    .insert({ invoice_id: invoiceId, stop_id: stopId || null, path, taken_on: takenOn || null, note: note || null, created_by: createdBy || null })
    .select('id, stop_id, path, taken_on, note, created_by, created_at')
    .single()
  if (error) throw error
  return { ...data, url: photoUrl(data.path) }
}

export async function deleteInvoicePhoto(photo) {
  const { error } = await supabase.from('invoice_photos').delete().eq('id', photo.id)
  if (error) throw error
  // Only remove the stored file for photos WE uploaded (inv/ prefix) — rows
  // attached from an existing stop/property photo just borrow that path.
  if (String(photo.path || '').startsWith('inv/')) {
    try { await supabase.storage.from(PHOTO_BUCKET).remove([photo.path]) } catch (e) { /* row gone; object cleanup best-effort */ }
  }
}

// Reference an EXISTING photo (e.g. one the driver captured at the stop)
// on this invoice — no re-upload, just a metadata row pointing at the same
// storage object.
export async function attachExistingPhoto(invoiceId, { stopId = null, path, takenOn = null, createdBy = null }) {
  const { data, error } = await supabase
    .from('invoice_photos')
    .insert({ invoice_id: invoiceId, stop_id: stopId || null, path, taken_on: takenOn || null, created_by: createdBy || null })
    .select('id, stop_id, path, taken_on, note, created_by, created_at')
    .single()
  if (error) throw error
  return { ...data, url: photoUrl(data.path) }
}

// The client's service history for the Add-photos modal: their properties'
// route stops (visit date, service, address), newest first.
export async function loadClientServiceHistory(customerId, limit = 25) {
  const { data, error } = await supabase
    .from('route_stops')
    .select('id, service, properties!inner(address, name, service), routes(service_date, code)')
    .eq('properties.customer_id', customerId)
    .order('created_at', { ascending: false })
    .limit(120)
  if (error) throw error
  return (data || [])
    .filter((s) => s.routes?.service_date)
    .sort((a, b) => String(b.routes.service_date).localeCompare(String(a.routes.service_date)))
    .slice(0, limit)
    .map((s) => ({
      stopId: s.id,
      date: String(s.routes.service_date).slice(0, 10),
      service: s.service || s.properties?.service || '',
      address: s.properties?.address || s.properties?.name || '',
      route: s.routes?.code || null,
    }))
}

// Replace all line items for an invoice (simplest correct edit path).
async function writeLineItems(invoiceId, items) {
  const { error: delErr } = await supabase
    .from('invoice_line_items')
    .delete()
    .eq('invoice_id', invoiceId)
  if (delErr) throw delErr
  const rows = (items || [])
    .filter((it) => (it.title || '').trim() || (it.description || '').trim() || num(it.quantity) || num(it.unitPrice))
    .map((it, i) => ({
      invoice_id: invoiceId,
      title: (it.title || '').trim() || null,
      description: (it.description || '').trim() || null,
      quantity: num(it.quantity) || 1,
      unit_price: num(it.unitPrice),
      amount: lineAmount(it),
      position: i,
      stop_id: it.stopId || null, // keep stop-linked lines linked (per-line photos + visit note render off this)
    }))
  if (rows.length) {
    const { error } = await supabase.from('invoice_line_items').insert(rows)
    if (error) throw error
  }
}

// Create a draft invoice for a customer.
export async function createInvoice(payload) {
  const { subtotal, total } = invoiceTotals(payload.items, payload.discount)
  const { data, error } = await supabase
    .from('invoices')
    .insert({
      customer_id: payload.customerId,
      status: payload.status || 'draft',
      issue_date: payload.issueDate || null,
      due_date: payload.dueDate || null,
      notes: (payload.notes || '').trim() || null,
      discount: num(payload.discount),
      subtotal,
      total,
      bill_to_name: (payload.billToName || '').trim() || null,
      bill_to_email: (payload.billToEmail || '').trim() || null,
      bill_to_phone: (payload.billToPhone || '').trim() || null,
    })
    .select('id, number')
    .single()
  if (error) throw error
  await writeLineItems(data.id, payload.items)
  logActivity({ type: 'invoice_created', summary: `Created invoice ${data.number} (${money(total)})`, entityType: 'invoice', entityId: data.id, meta: { total } })
  return data.id
}

// Update an invoice's header + line items (recomputes totals).
export async function updateInvoice(id, payload) {
  const { subtotal, total } = invoiceTotals(payload.items, payload.discount)
  const { error } = await supabase
    .from('invoices')
    .update({
      customer_id: payload.customerId,
      status: payload.status,
      issue_date: payload.issueDate || null,
      due_date: payload.dueDate || null,
      notes: (payload.notes || '').trim() || null,
      discount: num(payload.discount),
      subtotal,
      total,
      bill_to_name: (payload.billToName || '').trim() || null,
      bill_to_email: (payload.billToEmail || '').trim() || null,
      bill_to_phone: (payload.billToPhone || '').trim() || null,
    })
    .eq('id', id)
  if (error) throw error
  await writeLineItems(id, payload.items)
  return id
}

// Update JUST the bill-to override (name/email/phone shown on the invoice
// document) — editable on any status, including sent + paid invoices, because
// property managers ask for their end client's name after the fact.
export async function updateBillTo(id, number, { name, email, phone }) {
  const { error } = await supabase
    .from('invoices')
    .update({
      bill_to_name: (name || '').trim() || null,
      bill_to_email: (email || '').trim() || null,
      bill_to_phone: (phone || '').trim() || null,
    })
    .eq('id', id)
  if (error) throw error
  const shown = (name || '').trim()
  logActivity({
    type: 'invoice_updated',
    summary: shown
      ? `Set invoice ${number || ''} bill-to override to “${shown}”`.trim()
      : `Cleared the bill-to override on invoice ${number || ''}`.trim(),
    entityType: 'invoice',
    entityId: id,
  })
  return id
}

export async function setInvoiceStatus(id, status, extra = {}) {
  const patch = { status, ...extra }
  const { error } = await supabase.from('invoices').update(patch).eq('id', id)
  if (error) throw error
}

// opts: { method, checkNumber, note } — how the payment came in.
export async function markPaid(id, number, opts = {}) {
  const method = PAYMENT_METHODS.find((m) => m.value === opts.method)?.value || null
  const extra = { paid_at: new Date().toISOString(), payment_method: method }
  if (method === 'check') extra.check_number = (opts.checkNumber || '').trim() || null
  extra.payment_note = (opts.note || '').trim() || null
  // A paid invoice has no open decline hanging over it.
  extra.decline_code = null
  extra.decline_note = null
  extra.declined_at = null
  await setInvoiceStatus(id, 'paid', extra)
  const how = [paymentMethodLabel(method), method === 'check' && extra.check_number ? `#${extra.check_number}` : ''].filter(Boolean).join(' ')
  logActivity({ type: 'invoice_paid', summary: `Marked invoice ${number || ''} paid${how ? ` — ${how}` : ''}`.replace('  ', ' ').trim(), entityType: 'invoice', entityId: id })
}

// Archive: void + keep. Pulls a mistakenly sent invoice out of circulation
// (void excludes it from billing, sends, reminders) while preserving the full
// document as history — who sent it, what it said, when it was archived.
export async function archiveInvoice(id, byName) {
  const { error } = await supabase
    .from('invoices')
    .update({ status: 'void', archived_at: new Date().toISOString(), archived_by: byName || null })
    .eq('id', id)
  if (error) throw error
  logActivity({ type: 'invoice_archived', summary: `Archived invoice ${id.slice(0, 8)} (voided, kept for history)`, entityType: 'invoice', entityId: id })
}

export async function deleteInvoice(id, number) {
  const { error } = await supabase.from('invoices').delete().eq('id', id)
  if (error) throw error
  logActivity({ type: 'invoice_deleted', summary: `Deleted invoice ${number || ''}`.trim(), entityType: 'invoice' })
}

// ── Credits ────────────────────────────────────────────────────────────────
// A staff member flags a mistaken line on a PAID invoice → the invoice is
// marked credit_status='needed'. An admin then "marks it as credit": an open
// credit row is created for the customer, the invoice becomes 'credited', and
// the portal shows the credit. Open credits apply to the customer's next
// invoice (a manual "Apply credit" button on drafts, or automatically when a
// one-time / stop-billing invoice is generated).

// Flag (or unflag) a line item as a mistake. While any line is flagged the
// invoice is marked 'Credit or Refund needed'; unflagging every line clears
// that if no credit has been issued yet.
// Undo a "Credit or Refund needed" marking — turns out the flagged lines were
// correct after all. Unflags every line and clears the invoice's credit status
// (only valid while no credit has been issued).
export async function clearInvoiceMistakes(invoice, byName) {
  const { error } = await supabase
    .from('invoice_line_items')
    .update({ mistake: false, mistake_note: null })
    .eq('invoice_id', invoice.id)
    .eq('mistake', true)
  if (error) throw error
  await supabase.from('invoices').update({ credit_status: null }).eq('id', invoice.id)
  logActivity({
    type: 'invoice_updated',
    summary: `Cleared the "Credit or Refund needed" marking on invoice ${invoice.number} — lines confirmed correct${byName ? ` — ${byName}` : ''}`,
    entityType: 'invoice',
    entityId: invoice.id,
  })
}

// Flag (or clear) an invoice as incorrect / needing review. Flagged invoices
// are held out of the billing run and the customer portal until cleared.
export async function setInvoiceReview(invoice, flagged, note, byName) {
  const patch = flagged
    ? {
        needs_review: true,
        review_note: (note || '').trim() || null,
        review_marked_by: byName || null,
        review_marked_at: new Date().toISOString(),
      }
    : { needs_review: false, review_note: null, review_marked_by: null, review_marked_at: null }
  const { error } = await supabase.from('invoices').update(patch).eq('id', invoice.id)
  if (error) throw error
  logActivity({
    type: 'invoice_updated',
    summary: flagged
      ? `Marked invoice ${invoice.number} as incorrect — needs review${byName ? ` — ${byName}` : ''}`
      : `Cleared the review flag on invoice ${invoice.number}${byName ? ` — ${byName}` : ''}`,
    entityType: 'invoice',
    entityId: invoice.id,
  })
}

export async function flagLineMistake(invoice, lineItemId, flagged, note, byName) {  const { error } = await supabase
    .from('invoice_line_items')
    .update({ mistake: !!flagged, mistake_note: flagged ? (note || '').trim() || null : null })
    .eq('id', lineItemId)
  if (error) throw error

  const { data: lines } = await supabase
    .from('invoice_line_items')
    .select('id, mistake, amount, quantity, unit_price')
    .eq('invoice_id', invoice.id)
  const anyFlagged = (lines || []).some((l) => l.mistake)

  if (invoice.creditStatus !== 'credited') {
    await supabase
      .from('invoices')
      .update({ credit_status: anyFlagged ? 'needed' : null })
      .eq('id', invoice.id)
  }
  const line = (lines || []).find((l) => l.id === lineItemId)
  const amt = line ? round2(num(line.quantity) * num(line.unit_price)) : 0
  logActivity({
    type: 'invoice_updated',
    summary: `${flagged ? 'Flagged' : 'Unflagged'} a mistaken line (${money(amt)}) on paid invoice ${invoice.number}${byName ? ` — ${byName}` : ''}`,
    entityType: 'invoice',
    entityId: invoice.id,
  })
}

// Admin resolves a 'needed' invoice by issuing a credit for the flagged lines.
export async function markInvoiceAsCredit(invoice, byName) {
  const { data: lines } = await supabase
    .from('invoice_line_items')
    .select('id, mistake, quantity, unit_price')
    .eq('invoice_id', invoice.id)
  const flagged = (lines || []).filter((l) => l.mistake)
  if (!flagged.length) throw new Error('Flag at least one line as a mistake first.')
  const amount = round2(flagged.reduce((s, l) => s + round2(num(l.quantity) * num(l.unit_price)), 0))
  if (amount <= 0) throw new Error('The flagged lines total $0.00 — nothing to credit.')

  const { error: insErr } = await supabase.from('credits').insert({
    customer_id: invoice.customerId,
    amount,
    reason: `Credit for invoice ${invoice.number}`,
    source_invoice_id: invoice.id,
    source_line_item_id: flagged[0].id,
    status: 'open',
    created_by: byName || null,
  })
  if (insErr) throw insErr

  await supabase
    .from('invoices')
    .update({ credit_status: 'credited', payment_note: `Credit of ${money(amount)} issued — shown on the customer's portal and applied to their next invoice.` })
    .eq('id', invoice.id)

  logActivity({
    type: 'invoice_updated',
    summary: `Issued a ${money(amount)} credit from invoice ${invoice.number}${byName ? ` — ${byName}` : ''}`,
    entityType: 'invoice',
    entityId: invoice.id,
  })
  return amount
}

// Open (unused) credit balance for a customer — shown on drafts so staff can
// apply it, and on the customer's portal.
export async function loadOpenCredit(customerId) {
  if (!customerId) return 0
  const { data } = await supabase
    .from('credits')
    .select('amount')
    .eq('customer_id', customerId)
    .eq('status', 'open')
  return round2((data || []).reduce((s, c) => s + num(c.amount), 0))
}

// Apply open credit to a DRAFT invoice: adds a visible negative line item and
// marks the credit(s) applied. Caller refetches the invoice afterwards.
export async function applyCreditToInvoice(invoice, creditIds) {
  if (!creditIds.length) return 0
  const { data: credits } = await supabase
    .from('credits')
    .select('id, amount')
    .in('id', creditIds)
    .eq('status', 'open')
  if (!credits?.length) return 0
  const applied = round2(credits.reduce((s, c) => s + num(c.amount), 0))

  const { data: maxPos } = await supabase
    .from('invoice_line_items')
    .select('position')
    .eq('invoice_id', invoice.id)
    .order('position', { ascending: false })
    .limit(1)
  const position = (maxPos?.[0]?.position ?? -1) + 1
  const { error: lineErr } = await supabase.from('invoice_line_items').insert({
    invoice_id: invoice.id,
    title: 'Credit — applied from credit balance',
    description: `Open credit applied (${credits.length} credit${credits.length > 1 ? 's' : ''})`,
    quantity: 1,
    unit_price: -applied,
    amount: -applied,
    position,
  })
  if (lineErr) throw lineErr

  const now = new Date().toISOString()
  for (const c of credits) {
    await supabase
      .from('credits')
      .update({ status: 'applied', applied_invoice_id: invoice.id, applied_at: now })
      .eq('id', c.id)
  }
  await supabase
    .from('invoices')
    .update({ total: Math.max(0, round2(num(invoice.total) - applied)) })
    .eq('id', invoice.id)

  logActivity({
    type: 'invoice_updated',
    summary: `Applied ${money(applied)} of open credit to invoice ${invoice.number}`,
    entityType: 'invoice',
    entityId: invoice.id,
  })
  return applied
}

// Fold one draft's line items into another draft — an existing one (targetId)
// or a fresh draft for the same customer (targetId null) — then void the
// source. Every line keeps its stop_id, so per-line photos / visit notes and
// the double-billing guard survive the move; attached photos & files ride
// along too. Only drafts merge — sent/paid invoices are immutable. Pending
// scheduled sends on the source are cancelled by the send worker (it skips
// void invoices), so nothing fires for the folded invoice.
export async function mergeInvoiceInto(sourceId, { targetId = null } = {}) {
  const { data: src, error: srcErr } = await supabase
    .from('invoices')
    .select('id, number, customer_id, status, discount, invoice_line_items(*)')
    .eq('id', sourceId)
    .single()
  if (srcErr) throw srcErr
  if (!src) throw new Error('That invoice no longer exists.')
  if (src.status !== 'draft') throw new Error('Only draft invoices can be merged.')
  const lines = (src.invoice_line_items || []).slice().sort((a, b) => (a.position ?? 0) - (b.position ?? 0))
  if (!lines.length) throw new Error('This draft has no line items to move.')

  let target
  if (targetId) {
    if (targetId === sourceId) throw new Error('Pick a different invoice to merge into.')
    const { data, error } = await supabase
      .from('invoices')
      .select('id, number, status, discount, invoice_line_items(*)')
      .eq('id', targetId)
      .single()
    if (error) throw error
    if (!data) throw new Error('The target invoice no longer exists.')
    if (data.status !== 'draft') throw new Error('You can only merge into another draft.')
    target = data
  } else {
    const { data, error } = await supabase
      .from('invoices')
      .insert({ customer_id: src.customer_id, status: 'draft', subtotal: 0, total: 0, discount: 0 })
      .select('id, number, discount, invoice_line_items(*)')
      .single()
    if (error) throw error
    target = data
  }

  // Append the source lines after the target's existing ones, stop link intact.
  const basePos = Math.max(-1, ...(target.invoice_line_items || []).map((l) => l.position ?? 0)) + 1
  const rows = lines.map((li, i) => ({
    invoice_id: target.id,
    stop_id: li.stop_id || null,
    title: li.title || null,
    description: li.description || null,
    quantity: num(li.quantity) || 1,
    unit_price: num(li.unit_price),
    amount: round2(num(li.quantity) * num(li.unit_price)),
    position: basePos + i,
  }))
  const { error: insErr } = await supabase.from('invoice_line_items').insert(rows)
  if (insErr) throw insErr

  // Move manually attached photos/files to the target as well.
  await supabase.from('invoice_photos').update({ invoice_id: target.id }).eq('invoice_id', sourceId)

  // Recompute the target's totals from all of its lines.
  const { data: allLines } = await supabase
    .from('invoice_line_items')
    .select('quantity, unit_price')
    .eq('invoice_id', target.id)
  const subtotal = round2((allLines || []).reduce((s, l) => s + round2(num(l.quantity) * num(l.unit_price)), 0))
  await supabase
    .from('invoices')
    .update({ subtotal, total: Math.max(0, round2(subtotal - num(target.discount))) })
    .eq('id', target.id)

  await setInvoiceStatus(sourceId, 'void')
  logActivity({
    type: 'invoice_updated',
    summary: `Merged ${lines.length} line item(s) from ${src.number} into ${target.number} — ${src.number} voided`,
    entityType: 'invoice',
    entityId: target.id,
  })
  return { targetId: target.id, targetNumber: target.number, moved: lines.length }
}

// Mint a Run Merchant pay link (the in-portal Runner.js pay screen) for the
// invoice, store it, and mark sent.
export async function sendInvoiceLink(invoice) {
  if (!invoice.total || invoice.total < 0.5) {
    throw new Error('Invoice total must be at least $0.50 to create a payment link.')
  }
  const d = await invoicePaymentUrl(invoice.id)
  if (!d || !d.url) throw new Error('Could not create a payment link.')
  logActivity({ type: 'invoice_sent', summary: `Sent payment link for invoice ${invoice.number} (${money(invoice.total)})`, entityType: 'invoice', entityId: invoice.id })
  return d.url
}

// Text the customer their invoice: ensure a pay link exists, render the
// invoice SMS template from settings, send via the sms edge function, and
// mark the invoice sent. Mirrors the old app's purpose:"invoice" trigger.
//
// The sms fn answers soft-failures WITHOUT an `error` key (deliberately —
// server callers read `paused`/`blocked_optout` and degrade). The UI is not
// a server caller: here a paused or opted-out text must fail LOUDLY, and it
// must never record the invoice as successfully sent.
export async function textInvoice(invoice, customMessage) {
  if (!invoice.customerPhone) throw new Error('This customer has no phone number on file.')

  const wasDraft = invoice.status === 'draft'
  // Reuse the stored pay link, or mint one. Minting marks a draft invoice
  // 'sent' server-side (payments fn side effect) — if the text then fails we
  // roll the draft back so a silent non-send never records as sent.
  let payUrl = invoice.paymentUrl || invoice.stripePaymentUrl
  if (!payUrl) payUrl = await sendInvoiceLink(invoice)

  const settings = await loadSettings().catch(() => null)
  const tpl = (customMessage && customMessage.trim()) || settings?.sms_invoice_template || DEFAULT_INVOICE_TPL
  const body = renderTemplate(tpl, {
    customerName: invoice.customerName || 'there',
    invoiceNumber: invoice.number,
    total: money(invoice.total),
    payLink: payUrl,
    companyName: settings?.company_name || 'Valet Waste FL',
  })

  const r = await sendSms(invoice.customerPhone, body, { customerId: invoice.customerId, purpose: 'invoice' })

  if (!r || !r.ok) {
    if (wasDraft) await setInvoiceStatus(invoice.id, 'draft', { sent_at: null }).catch(() => {})
    throw new Error((r && r.message) || 'The text could not be sent.')
  }
  if (wasDraft) await setInvoiceStatus(invoice.id, 'sent', { sent_at: new Date().toISOString() })
  logActivity({ type: 'invoice_texted', summary: `Texted invoice ${invoice.number} to ${invoice.customerName || 'customer'}`, entityType: 'invoice', entityId: invoice.id })
  return r
}

// Email the customer their invoice: a full HTML invoice (line items, totals,
// terms) with a Pay Now button, sent server-side via SendGrid through the
// payments edge function. Marks the invoice sent.
export async function emailInvoice(invoice) {
  if (!invoice.customerEmail) throw new Error('This customer has no email on file.')
  const r = await emailInvoicePay(invoice.id)
  if (!r || !r.ok) throw new Error('Could not send the invoice email.')
  if (invoice.status === 'draft') {
    await setInvoiceStatus(invoice.id, 'sent', { sent_at: new Date().toISOString() })
  }
  logActivity({ type: 'invoice_emailed', summary: `Emailed invoice ${invoice.number} to ${invoice.customerEmail}`, entityType: 'invoice', entityId: invoice.id })
  return r
}

export function subscribeInvoices(cb) {
  const channel = supabase
    .channel('invoices-live')
    .on('postgres_changes', { event: '*', schema: 'public', table: 'invoices' }, cb)
    .on('postgres_changes', { event: '*', schema: 'public', table: 'invoice_line_items' }, cb)
    .subscribe()
  return () => supabase.removeChannel(channel)
}
