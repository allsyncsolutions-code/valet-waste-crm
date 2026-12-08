import { useEffect, useMemo, useRef, useState } from 'react'
import { MONO } from '../data.js'
import { hasSupabase } from '../lib/supabaseClient.js'
import { loadCustomers, createClient } from '../lib/customersData.js'
import { supabase } from '../lib/supabaseClient.js'
import { paymentsStatus, chargeInvoice, scheduleInvoiceSend, listScheduledSends, cancelScheduledSend, refundCharge } from '../lib/paymentsData.js'
import { loadSettings } from '../lib/settingsData.js'
import { loadRunner, tokenizeCard, tokenizeError } from '../lib/runnerJs.js'
import { RichText, RichTextEditor } from '../components/RichText.jsx'
import {
  loadInvoices,
  createInvoice,
  updateInvoice,
  updateBillTo,
  markPaid,
  PAYMENT_METHODS,
  paymentMethodLabel,
  deleteInvoice,
  textInvoice,
  emailInvoice,
  subscribeInvoices,
  invoiceTotals,
  lineAmount,
  round2,
  loadInvoicePhotos,
  uploadInvoicePhoto,
  deleteInvoicePhoto,
  attachExistingPhoto,
  loadClientServiceHistory,
  mergeInvoiceInto,
  archiveInvoice,
  presetRange,
  flagLineMistake,
  markInvoiceAsCredit,
  loadOpenCredit,
  applyCreditToInvoice,
  clearInvoiceMistakes,
  setInvoiceReview,
} from '../lib/invoicesData.js'
import { loadStopPhotos } from '../lib/photosData.js'
import { currentActorName } from '../lib/activityData.js'
import { printInvoiceDoc, downloadInvoicePdf } from '../lib/printInvoice.js'
import EstimatesBoard from './EstimatesBoard.jsx'
import BillingRun from './BillingRun.jsx'

const money = (v) => '$' + Number(v || 0).toFixed(2)
const initialsOf = (name) =>
  (name || '?').split(/\s+/).slice(0, 2).map((w) => w[0]).join('').toUpperCase()
const fmtDate = (d) => (d ? new Date(d + 'T00:00:00').toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' }) : '—')

const STATUS_META = {
  draft: { label: 'Draft', color: '#7c8a82', bg: '#eef0ed' },
  sent: { label: 'Sent', color: '#b07a1e', bg: '#fdf2e0' },
  paid: { label: 'Paid', color: '#1f7a4d', bg: '#e7f1eb' },
  void: { label: 'Void', color: '#9a2c1e', bg: '#fdecea' },
}
const FILTERS = [['all', 'All'], ['draft', 'Draft'], ['sent', 'Sent'], ['paid', 'Paid'], ['tipped', '🎁 Tipped'], ['dec1', '⚠ Dec 1 corrections'], ['review', '🚩 Review'], ['archived', '🗄 Archived']]
// Today as a LOCAL date — toISOString() would return the UTC date (a day
// ahead after 8 PM Eastern).
const today = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}` }
const blankLine = () => ({ title: '', description: '', quantity: 1, unitPrice: '' })
const blankForm = () => ({ customerId: '', issueDate: today(), dueDate: '', notes: '', discount: '', billToName: '', billToEmail: '', billToPhone: '', items: [blankLine()] })

// The Dec 1, 2026 billing-correction set (40 invoices): 38 correction invoices
// created by the collect run ("Billing correction: invoice X was undercharged
// by a $Y "5th week free" credit applied in error…", INV-1527–INV-1564 — 36
// charged, INV-1557/INV-1562 still open, cards missing billing ZIP) plus
// INV-1521 and INV-1103, zeroed by the same error and re-billed in full
// ("Reopened 2026-12-01…"). Identified from the data, not hardcoded numbers.
const isDec1Correction = (i) =>
  /was undercharged by a \$[\d.]+ "5th week free" credit/.test(i.notes || '') ||
  String(i.paymentNote || '').startsWith('Reopened 2026-12-01')

// Junk/Waste line tags — the Invoicing boards are combined (one list for both
// lines) and each row carries its line instead of the whole page switching.
const LINES = {
  waste: { label: 'Waste', color: '#1f7a4d', bg: '#e7f1eb', border: '#cfe0d5' },
  junk: { label: 'Junk', color: '#2f6db0', bg: '#e9eef6', border: '#cdddee' },
}
const LINE_CHIPS = [['all', 'All'], ['waste', 'Waste'], ['junk', 'Junk']]
function LinePill({ line, style = {} }) {
  const m = LINES[line] || LINES.waste
  return <span title={`${m.label} line`} style={{ fontFamily: MONO, fontSize: 9.5, fontWeight: 600, color: m.color, background: m.bg, border: `1px solid ${m.border}`, padding: '1px 6px', borderRadius: 5, ...style }}>{m.label}</span>
}
const blankClient = () => ({ name: '', contactName: '', email: '', phone: '', address: '', businessLine: '' })

export default function Invoices({ app }) {
  const isMobile = app.isMobile
  const [invoices, setInvoices] = useState([])
  const [customers, setCustomers] = useState([])
  const [loading, setLoading] = useState(true)
  const [err, setErr] = useState(null)
  const [notice, setNotice] = useState(null)
  const [filter, setFilter] = useState('all')
  const [lineFilter, setLineFilter] = useState('all') // all | waste | junk — view filter on the combined board
  const [search, setSearch] = useState('')
  const [datePreset, setDatePresetRaw] = useState(() => { // all | thisMonth | lastMonth | last30 | thisQuarter | lastQuarter | thisYear | lastYear | custom — per-user preference, month-to-date by default
    try { return localStorage.getItem('vw_inv_range') || 'thisMonth' } catch (e) { return 'thisMonth' }
  })
  const setDatePreset = (p) => { setDatePresetRaw(p); try { localStorage.setItem('vw_inv_range', p) } catch (e) {} }
  const [dateFrom, setDateFrom] = useState('')
  const [dateTo, setDateTo] = useState('')
  const [selId, setSelId] = useState(null)
  const [paymentsOk, setPaymentsOk] = useState(false)
  const [payCfg, setPayCfg] = useState(null) // Runner.js config for "Take payment"
  const [takePay, setTakePay] = useState(false)
  const [photosOpen, setPhotosOpen] = useState(false) // Add-photos modal (manual proof-of-service)

  const [showForm, setShowForm] = useState(false)
  const [editId, setEditId] = useState(null)
  const [saving, setSaving] = useState(false)
  const [form, setForm] = useState(blankForm())
  const [billToOpen, setBillToOpen] = useState(false) // bill-to override modal (any status)
  const [billToEditing, setBillToEditing] = useState(false) // override fields expanded in the create/edit form

  // Inline "add new client" inside the invoice form
  const [addingClient, setAddingClient] = useState(false)
  const [newClient, setNewClient] = useState(blankClient())
  const [savingClient, setSavingClient] = useState(false)

  // (Retired 2026-08-26) the old "tick addresses × weeks" builder is gone —
  // line items now come from the drivers' check-in/out "Add to draft invoice?"
  // prompt (stop-billing fn): one line per completed stop. Staff can still add
  // blank lines by hand below for credits/edge cases.

  const [busy, setBusy] = useState(false) // detail-pane action in flight
  const [settings, setSettings] = useState(null) // logo/terms/contact for the invoice preview
  const [pendingSends, setPendingSends] = useState([]) // future-dated invoice sends for the selected invoice
  const [schedOpen, setSchedOpen] = useState(false)
  // Merge flow: fold a draft's lines into another draft (or a fresh one)
  const [mergeOpen, setMergeOpen] = useState(false)
  const [mergeTargetId, setMergeTargetId] = useState('') // '' = brand-new draft for the same client
  const [schedChannel, setSchedChannel] = useState('sms')
  const [schedDate, setSchedDate] = useState('')
  const [schedTime, setSchedTime] = useState('09:00')

  // Mark-paid flow: pick how it was paid (check # when Check) + optional note
  const [paidOpen, setPaidOpen] = useState(false)
  const [paidMethod, setPaidMethod] = useState(null)
  const [paidCheck, setPaidCheck] = useState('')
  const [paidNote, setPaidNote] = useState('')
  const [paidErr, setPaidErr] = useState(null)

  async function refresh() {
    const rows = await loadInvoices() // both lines — the board is combined and filters client-side
    setInvoices(rows)
    setSelId((cur) => (cur && rows.some((r) => r.id === cur) ? cur : rows[0]?.id || null))
  }

  useEffect(() => {
    if (!hasSupabase) {
      setErr('Supabase env vars not set — check .env.local')
      setLoading(false)
      return
    }
    refresh().catch((e) => setErr(e.message || String(e))).finally(() => setLoading(false))
    loadCustomers().then(setCustomers).catch(() => {})
    loadSettings().then(setSettings).catch(() => {})
    paymentsStatus().then((d) => { setPaymentsOk(!!(d && d.connected)); setPayCfg(d?.runner || null) }).catch(() => {})
    const unsub = subscribeInvoices(() => refresh().catch(() => {}))
    return () => unsub && unsub()
  }, [app.activeLine])

  // Cross-view prefill: "+ New invoice" on a client's record opens the create
  // form already pointed at that client, with a first line pre-filled from
  // their billing (rate / service, captured at click time).
  useEffect(() => {
    const p = app.invoicePrefill
    if (!p || !p.tick) return
    setEditId(null)
    setAddingClient(false)
    setNewClient(blankClient())
    setBillToEditing(false)
    setForm({
      ...blankForm(),
      customerId: p.customerId,
      items: [{
        ...blankLine(),
        description: p.description || '',
        unitPrice: p.amount != null ? String(p.amount) : '',
      }],
    })
    setShowForm(true)
  }, [app.invoicePrefill?.tick])

  // Date filter — paid invoices count by their PAID date, everything else by
  // issue date, so "This month" reads as "collected/billed this month".
  // Presets live in invoicesData so the Dashboard KPIs use the exact same ones.
  const range = useMemo(() => {
    if (datePreset === 'custom') return [dateFrom || '', dateTo || '']
    return presetRange(datePreset)
  }, [datePreset, dateFrom, dateTo])

  const dateFiltered = useMemo(() => {
    const [from, to] = range
    if (!from && !to) return invoices
    return invoices.filter((i) => {
      const d = (i.status === 'paid' && i.paidAt ? String(i.paidAt) : i.issueDate || i.createdAt || '').slice(0, 10)
      return !!d && (!from || d >= from) && (!to || d <= to)
    })
  }, [invoices, range])

  const lineFiltered = useMemo(() => (
    lineFilter === 'all' ? dateFiltered : dateFiltered.filter((i) => i.businessLine === lineFilter)
  ), [dateFiltered, lineFilter])

  const list = useMemo(() => {
    // Dec 1 corrections: identified from the invoice text, and NOT date-range
    // filtered — the set must come up whole regardless of the KPI preset.
    if (filter === 'dec1') {
      const rows = invoices.filter((i) => (lineFilter === 'all' || i.businessLine === lineFilter) && isDec1Correction(i))
      const q = search.trim().toLowerCase()
      return q ? rows.filter((i) => `${i.customerName || ''} ${i.number || ''}`.toLowerCase().includes(q)) : rows
    }
    // Review queue — flagged incorrect, any status.
    if (filter === 'review') {
      const rows = invoices.filter((i) => (lineFilter === 'all' || i.businessLine === lineFilter) && i.needsReview)
      const q = search.trim().toLowerCase()
      return q ? rows.filter((i) => `${i.customerName || ''} ${i.number || ''}`.toLowerCase().includes(q)) : rows
    }
    // Archived invoices live behind their own filter — every other view
    // (incl. 'all') hides them so old mistakes don't clutter daily work.
    if (filter === 'archived') {
      const rows = lineFiltered.filter((i) => i.archivedAt)
      const q = search.trim().toLowerCase()
      return q ? rows.filter((i) => `${i.customerName || ''} ${i.number || ''}`.toLowerCase().includes(q)) : rows
    }
    const visible = lineFiltered.filter((i) => !i.archivedAt)
    let rows = filter === 'all' ? visible
      : filter === 'tipped' ? visible.filter((i) => i.status === 'paid' && i.tipAmount > 0)
      : visible.filter((i) => i.status === filter)
    const q = search.trim().toLowerCase()
    const qDigits = q.replace(/\D/g, '') // phone lookups: ignore formatting
    if (q) rows = rows.filter((i) => {
      const hay = `${i.customerName || ''} ${i.customerContact || ''} ${i.customerPhone || ''} ${i.customerEmail || ''} ${i.number || ''}`.toLowerCase()
      if (hay.includes(q)) return true
      if (qDigits.length >= 7 && hay.replace(/\D/g, '').includes(qDigits)) return true
      return false
    })
    return rows
  }, [lineFiltered, filter, search])
  const cur = invoices.find((i) => i.id === selId) || null

  const outstanding = round2(lineFiltered.filter((i) => i.status === 'sent').reduce((s, i) => s + i.total, 0))
  const paidTotal = round2(lineFiltered.filter((i) => i.status === 'paid').reduce((s, i) => s + i.total, 0))
  const tipsTotal = round2(lineFiltered.filter((i) => i.status === 'paid').reduce((s, i) => s + (i.tipAmount || 0), 0))
  const tippedCount = lineFiltered.filter((i) => i.status === 'paid' && i.tipAmount > 0).length
  const draftCount = lineFiltered.filter((i) => i.status === 'draft').length
  // "Running" drafts — the invoices that accumulate line items as drivers
  // complete stops (and the lawn cron adds visits). Same-customer first so a
  // client's month-to-date build-up reads top-down; then by age, oldest first
  // (those need sending the most).
  const running = useMemo(() => invoices
    .filter((i) => i.status === 'draft')
    .filter((i) => lineFilter === 'all' || i.businessLine === lineFilter)
    .sort((a, b) => (a.customerName || '').localeCompare(b.customerName || '') || String(a.createdAt).localeCompare(String(b.createdAt))),
  [invoices, lineFilter])

  // ---- form helpers ----
  const setF = (patch) => setForm((f) => ({ ...f, ...patch }))
  const setItem = (idx, patch) =>
    setForm((f) => ({ ...f, items: f.items.map((it, i) => (i === idx ? { ...it, ...patch } : it)) }))
  const addLine = () => setForm((f) => ({ ...f, items: [...f.items, blankLine()] }))
  const removeLine = (idx) => setForm((f) => ({ ...f, items: f.items.length > 1 ? f.items.filter((_, i) => i !== idx) : f.items }))
  const { subtotal, total } = invoiceTotals(form.items, form.discount)

  // Save a brand-new client created inline, then select it for this invoice.
  async function saveNewClient() {
    const name = newClient.name.trim()
    if (!name) { setErr('Give the new client a name.'); return }
    setSavingClient(true)
    setErr(null)
    try {
      const id = await createClient({
        name,
        contactName: newClient.contactName.trim(),
        email: newClient.email.trim(),
        phone: newClient.phone.trim(),
        address: newClient.address.trim(),
        // Stamp the line so the invoice lands on the right Junk/Waste board
        // (was silently defaulting to 'waste' — the "junk invoice goes to the
        // waste tab" bug). Pre-filled from the app's active line, overridable
        // in the form.
        businessLine: newClient.businessLine || app.activeLine || 'waste',
      })
      const rows = await loadCustomers()
      setCustomers(rows)
      setF({ customerId: id })
      setAddingClient(false)
      setNewClient(blankClient())
    } catch (e) {
      setErr(e.message || String(e))
    } finally {
      setSavingClient(false)
    }
  }
  function cancelNewClient() {
    setAddingClient(false)
    setNewClient(blankClient())
  }

  function openCreate() {
    setEditId(null)
    setAddingClient(false)
    setNewClient(blankClient())
    setBillToEditing(false)
    setForm({ ...blankForm(), customerId: customers[0]?.id || '' })
    setShowForm(true)
  }
  function openEdit(inv) {
    setEditId(inv.id)
    setAddingClient(false)
    setNewClient(blankClient())
    setBillToEditing(!!(inv.billToName || inv.billToEmail || inv.billToPhone))
    setForm({
      customerId: inv.customerId,
      issueDate: inv.issueDate || today(),
      dueDate: inv.dueDate || '',
      notes: inv.notes || '',
      discount: inv.discount ? String(inv.discount) : '',
      billToName: inv.billToName || '',
      billToEmail: inv.billToEmail || '',
      billToPhone: inv.billToPhone || '',
      // stopId rides along so an edit keeps the line tied to its stop — that
      // link is what renders per-line photos + the visit note (and guards
      // double-billing), and it used to be wiped on every edit.
      items: inv.items.length ? inv.items.map((it) => ({ title: it.title || '', description: it.description, quantity: it.quantity, unitPrice: it.unitPrice, stopId: it.stopId || null })) : [blankLine()],
    })
    setShowForm(true)
  }

  async function submit(e) {
    e.preventDefault()
    if (!form.customerId) { setErr('Pick a customer for this invoice.'); return }
    setSaving(true)
    setErr(null)
    try {
      if (editId) {
        const inv = invoices.find((i) => i.id === editId)
        await updateInvoice(editId, { ...form, status: inv?.status || 'draft' })
        setShowForm(false)
        await refresh()
        setSelId(editId)
      } else {
        const id = await createInvoice(form)
        setShowForm(false)
        await refresh()
        setSelId(id)
      }
    } catch (e2) {
      setErr(e2.message || String(e2))
    } finally {
      setSaving(false)
    }
  }

  async function action(fn) {
    setBusy(true)
    setErr(null)
    try {
      await fn()
      await refresh()
    } catch (e) {
      setErr(e.message || String(e))
    } finally {
      setBusy(false)
    }
  }
  const onMarkPaid = () => {
    setPaidMethod(null)
    setPaidCheck('')
    setPaidNote('')
    setPaidErr(null)
    setPaidOpen(true)
  }
  async function submitMarkPaid() {
    if (!paidMethod) { setPaidErr('Pick how this invoice was paid.'); return }
    if (paidMethod === 'check' && !paidCheck.trim()) { setPaidErr('Enter the check number (or pick a different method).'); return }
    setBusy(true)
    setPaidErr(null)
    try {
      await markPaid(cur.id, cur.number, { method: paidMethod, checkNumber: paidCheck, note: paidNote })
      setPaidOpen(false)
      await refresh()
    } catch (e) {
      setPaidErr(e.message || String(e))
    } finally {
      setBusy(false)
    }
  }
  const onEditBillTo = () => setBillToOpen(true)

  // Refunds: void/refund a Run-settled invoice (full void, or partial amount).
  // The processor does NOT return Valet Waste's processing fee on refunds —
  // the modal says so before anyone confirms.
  const [refundOpen, setRefundOpen] = useState(false)
  const [refundAmount, setRefundAmount] = useState('')
  const [refundReason, setRefundReason] = useState('')
  const [refundErr, setRefundErr] = useState(null)
  const openRefund = () => { setRefundAmount(''); setRefundReason(''); setRefundErr(null); setRefundOpen(true) }
  async function submitRefund() {
    setBusy(true)
    setRefundErr(null)
    try {
      const r = await refundCharge(cur.id, { amount: refundAmount.trim() === '' ? null : refundAmount.trim(), reason: refundReason.trim() })
      setRefundOpen(false)
      setNotice(`${r.full ? 'Full refund' : 'Partial refund'} of $${(r.refunded_cents / 100).toFixed(2)} submitted for ${cur.number} — Run confirms in a moment, and the customer gets their money back in a few business days.`)
      await refresh()
    } catch (e) {
      setRefundErr(e.message || String(e))
    } finally {
      setBusy(false)
    }
  }
  const onSendSms = () => action(async () => { await textInvoice(cur) })
  const onSendEmail = () => action(async () => { await emailInvoice(cur) })
  const onSendBoth = () => action(async () => {
    const errs = []
    try { await textInvoice(cur) } catch (e) { errs.push(`the text didn't send (${e.message || e})`) }
    try { await emailInvoice(cur) } catch (e) { errs.push(`the email didn't send (${e.message || e})`) }
    if (errs.length === 2) throw new Error(errs.join(' · '))
    if (errs.length) setErr(`Sent, but ${errs[0]}`)
  })

  // Credits: flag a mistaken line on a PAID invoice (staff), then an admin
  // resolves it by issuing a credit that shows on the customer's portal.
  const onFlagMistake = (lineItemId, flagged) => action(async () => {
    const note = flagged ? window.prompt('Why is this line a mistake? (optional — shown in the activity log)') : null
    const who = await currentActorName().catch(() => null)
    await flagLineMistake(cur, lineItemId, flagged, note, who)
  })
  const onMarkCredit = () => action(async () => {
    if (!window.confirm(`Issue a credit for the flagged lines on ${cur.number}? The credit appears on the customer's portal and is applied to their next invoice.`)) return
    const who = await currentActorName().catch(() => null)
    await markInvoiceAsCredit(cur, who)
  })
  // Undo a mistaken "Credit or Refund needed" — the lines were actually fine.
  const onUndoCredit = () => action(async () => {
    if (!window.confirm(`Clear the "Credit or Refund needed" marking on ${cur.number}? The flagged lines go back to normal.`)) return
    const who = await currentActorName().catch(() => null)
    await clearInvoiceMistakes(cur, who)
  })
  // Correction invoices name the original they fix ("Billing correction:
  // invoice INV-XXXX was undercharged…") — surface it for a side-by-side check
  // before crediting. The full invoice list (with line items) is already loaded.
  const refInv = useMemo(() => {
    if (!cur) return null
    const m = /invoice (INV-\d+) was undercharged/.exec(cur.notes || '')
    if (!m) return null
    return invoices.find((i) => i.number === m[1]) || { number: m[1], missing: true }
  }, [cur, invoices])
  // Review flag: any invoice can be marked incorrect/needs-review — held out
  // of the billing run and customer portal until cleared.
  const onToggleReview = () => action(async () => {
    const who = await currentActorName().catch(() => null)
    if (cur.needsReview) {
      if (!window.confirm(`Clear the review flag on ${cur.number}? It goes back into the billing run and the portal.`)) return
      await setInvoiceReview(cur, false, '', who)
    } else {
      const note = window.prompt('Why does this invoice need review? (optional — shown on the invoice)', '') ?? ''
      await setInvoiceReview(cur, true, note, who)
    }
  })
  // Apply the customer's open credit balance to a DRAFT invoice.
  const [openCredit, setOpenCredit] = useState(0)
  useEffect(() => {
    if (!cur || cur.status !== 'draft') { setOpenCredit(0); return }
    loadOpenCredit(cur.customerId).then(setOpenCredit).catch(() => setOpenCredit(0))
  }, [cur?.id, cur?.status, cur?.customerId])
  const onApplyCredit = () => action(async () => {
    const { data: credits } = await supabase
      .from('credits')
      .select('id')
      .eq('customer_id', cur.customerId)
      .eq('status', 'open')
    if (!credits?.length) throw new Error('No open credit for this customer.')
    if (!window.confirm(`Apply ${money(openCredit)} of open credit to ${cur.number}? It appears as a line item and the balance drops to $0.`)) return
    await applyCreditToInvoice(cur, credits.map((c) => c.id))
  })

  async function refreshSends(invoiceId) {
    if (!invoiceId) { setPendingSends([]); return }
    try {
      const d = await listScheduledSends(invoiceId)
      setPendingSends(d?.scheduled || [])
    } catch (_e) { setPendingSends([]) }
  }
  useEffect(() => { refreshSends(cur?.id) }, [cur?.id])

  // Interpret the picked date+time as an America/New_York wall clock and
  // return the matching UTC instant (handles EST/EDT via two-pass Intl).
  function etToUtcInstant(dateStr, timeStr) {
    const [y, mo, d] = dateStr.split('-').map(Number)
    const [hh, mi] = timeStr.split(':').map(Number)
    const target = Date.UTC(y, mo - 1, d, hh, mi) // wall clock treated as UTC
    let ts = target
    for (let i = 0; i < 3; i++) {
      const parts = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hour12: false, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }).formatToParts(new Date(ts))
      const g = Object.fromEntries(parts.map((p) => [p.type, p.value]))
      const wallAsUtc = Date.UTC(Number(g.year), Number(g.month) - 1, Number(g.day), Number(g.hour === '24' ? 0 : g.hour), Number(g.minute))
      const shift = target - wallAsUtc
      if (shift === 0) break
      ts += shift
    }
    return new Date(ts)
  }

  function openSchedule() {
    const d = new Date(Date.now() + 24 * 3600 * 1000)
    setSchedDate(d.toISOString().slice(0, 10))
    setSchedTime('09:00')
    setSchedChannel(cur?.customerPhone ? (cur?.customerEmail ? 'both' : 'sms') : 'email')
    setSchedOpen(true)
  }

  async function submitSchedule() {
    if (!schedDate || !schedTime) { setErr('Pick a date and time for the scheduled send.'); return }
    const when = etToUtcInstant(schedDate, schedTime)
    setBusy(true); setErr(null)
    try {
      await scheduleInvoiceSend(cur.id, schedChannel, when.toISOString())
      const fmt = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }).format(when)
      setErr(null)
      setNotice(`🗓 Scheduled for ${fmt} ET — we'll ${schedChannel === 'both' ? 'text and email' : schedChannel === 'sms' ? 'text' : 'email'} ${cur.customerName || 'the client'} then.`)
      setSchedOpen(false)
      await refreshSends(cur.id)
    } catch (e) {
      setErr(e.message || String(e))
    } finally {
      setBusy(false)
    }
  }

  const onCancelSend = (id) => action(async () => {
    await cancelScheduledSend(id)
    await refreshSends(cur.id)
  })
  async function onDelete() {
    if (!cur || !window.confirm(`Delete invoice ${cur.number}? This can’t be undone.`)) return
    const id = cur.id
    const number = cur.number
    await action(async () => {
      await deleteInvoice(id, number)
      setSelId(null)
    })
  }

  async function onArchive() {
    if (!cur) return
    if (!window.confirm(`Archive invoice ${cur.number}?\n\nIt will be voided and hidden from the daily boards, but the full document stays in the system as history — find it any time under the 🗄 Archived filter.`)) return
    const id = cur.id
    const number = cur.number
    await action(async () => {
      const who = await currentActorName().catch(() => null)
      await archiveInvoice(id, who)
      setNotice(`Archived ${number} — voided and kept for history (see 🗄 Archived).`)
    })
  }
  function openMerge() {
    setMergeTargetId('')
    setMergeOpen(true)
  }
  // Direct PDF download — rasterizes the open invoice doc and saves it,
  // skipping the print dialog entirely (which is the old "Save as PDF" path).
  const onDownloadPdf = () => action(async () => {
    await downloadInvoicePdf(cur.number)
    setNotice(`Downloaded Invoice ${cur.number} as a PDF.`)
  })
  async function submitMerge() {
    if (!cur) return
    setBusy(true)
    setErr(null)
    try {
      const r = await mergeInvoiceInto(cur.id, { targetId: mergeTargetId || null })
      setMergeOpen(false)
      setNotice(`Moved ${r.moved} line item(s) from ${cur.number} into ${r.targetNumber} — ${cur.number} was voided.`)
      await refresh()
      setSelId(r.targetId)
    } catch (e) {
      setErr(e.message || String(e))
    } finally {
      setBusy(false)
    }
  }

  // Invoices | Billing run | Estimates — one billing tab, three boards.
  // Estimates are laid out like invoices but answered (accept/decline) instead
  // of paid. Billing run is the month-end batch: charge saved cards one at a
  // time + send the rest, with Viewed tracking.
  const [board, setBoard] = useState('invoices')
  const boardToggle = (
    <div style={{ display: 'flex', gap: 3, background: '#eef1ee', borderRadius: 10, padding: 3, width: 'fit-content', marginBottom: 14 }}>
      {[['invoices', 'Invoices'], ['billing', '💳 Billing run'], ['estimates', 'Estimates']].map(([v, l]) => (
        <button key={v} onClick={() => setBoard(v)} style={{ border: 'none', borderRadius: 8, padding: '7px 16px', fontSize: 13, fontWeight: board === v ? 700 : 500, cursor: 'pointer', background: board === v ? '#1f7a4d' : 'transparent', color: board === v ? '#fff' : '#5d6b63' }}>{l}</button>
      ))}
    </div>
  )

  // Deep-link from another view (client record → invoice click): select THAT
  // invoice and neutralize anything that could hide it (search, status/date
  // filters, a different billing board).
  // ⚠ Hooks order: BOTH board returns (billing + estimates) must sit AFTER
  // every hook in this component. An early return above a hook re-renders with
  // fewer hooks → React error #300 → whole app whites out. This was the
  // "Billing run page is blank" bug (2026-11-21).
  useEffect(() => {
    const f = app.invoiceFocus
    if (!f) return
    setBoard('invoices')
    setSearch('')
    setFilter('all')
    setLineFilter('all')
    setDatePresetRaw('all') // session-only — don't clobber the saved preference
    setSelId(f.id)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [app.invoiceFocus])

  // Deep-link from the dashboard draft banner: land on the DRAFTS list with
  // all dates (the banner counts drafts regardless of date range, so the
  // list must not hide any behind the saved date preset).
  useEffect(() => {
    const f = app.invoiceListFocus
    if (!f) return
    setBoard('invoices')
    setSearch('')
    if (f.filter && f.filter !== 'all') setFilter(f.filter)
    setLineFilter('all')
    setDatePresetRaw('all') // session-only — don't clobber the saved preference
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [app.invoiceListFocus])

  if (board === 'billing') {
    return (
      <div style={{ maxWidth: 1240, margin: '0 auto' }}>
        {boardToggle}
        <BillingRun invoices={invoices} loading={loading} app={app} onChanged={refresh} onOpenInvoice={(id) => { setBoard('invoices'); setSelId(id) }} />
      </div>
    )
  }

  if (board === 'estimates') {    return (
      <div style={{ maxWidth: 1240, margin: '0 auto' }}>
        {boardToggle}
        <EstimatesBoard app={app} />
      </div>
    )
  }

  return (
    <div style={{ maxWidth: 1240, margin: '0 auto' }}>
      {boardToggle}
      {/* summary — all cards follow the date filter above the list */}
      <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap', marginBottom: 14 }}>
        <SummaryCard label="Outstanding" value={money(outstanding)} sub={`${dateFiltered.filter((i) => i.status === 'sent').length} sent — click to list`} accent="#b07a1e" onClick={() => setFilter(filter === 'sent' ? 'all' : 'sent')} active={filter === 'sent'} />
        <SummaryCard label="Collected" value={money(paidTotal)} sub={`${dateFiltered.filter((i) => i.status === 'paid').length} paid — click to list`} accent="#1f7a4d" onClick={() => setFilter(filter === 'paid' ? 'all' : 'paid')} active={filter === 'paid'} />
        <SummaryCard label="Tips collected 🎁" value={money(tipsTotal)} sub={tippedCount ? `${tippedCount} tipped — click to list` : 'no tips yet'} accent="#6b4fa0" onClick={() => setFilter(filter === 'tipped' ? 'all' : 'tipped')} active={filter === 'tipped'} />
        <SummaryCard label="Drafts" value={String(draftCount)} sub="not sent yet — click to list" accent="#7c8a82" onClick={() => setFilter(filter === 'draft' ? 'all' : 'draft')} active={filter === 'draft'} />
        <div style={{ flex: 1 }} />
        <button onClick={openCreate} style={{ alignSelf: 'center', background: '#1f7a4d', color: '#fff', border: 'none', borderRadius: 10, padding: '11px 17px', fontSize: 13.5, fontWeight: 600, cursor: 'pointer' }}>+ New invoice</button>
      </div>

      {/* Filters live at the TOP of the page (owner ask 2026-11-21) — the
          summary cards above all follow the date preset chosen here.
          Date preset is a per-user preference (month-to-date by default). */}
      <div style={{ display: 'flex', gap: 5, marginBottom: 14, flexWrap: 'wrap', alignItems: 'center', background: '#fff', border: '1px solid #e6eae6', borderRadius: 13, padding: '10px 12px' }}>
        {LINE_CHIPS.map(([id, label]) => {
          const on = lineFilter === id
          const m = LINES[id]
          const n = id === 'all' ? dateFiltered.length : dateFiltered.filter((i) => i.businessLine === id).length
          return (
            <button key={id} onClick={() => setLineFilter(id)} title={id === 'all' ? 'Both lines' : `${label} line only`} style={{ display: 'inline-flex', alignItems: 'center', gap: 5, background: on ? (m ? m.bg : '#1f7a4d') : '#f3f5f2', color: on ? (m ? m.color : '#fff') : '#5d6b63', border: `1px solid ${on && m ? m.border : 'transparent'}`, borderRadius: 8, padding: '6px 11px', fontSize: 12, fontWeight: 600, cursor: 'pointer' }}>{label} {n ? `· ${n}` : ''}</button>
          )
        })}
        <span style={{ width: 6 }} />
        {FILTERS.map(([id, label]) => {
          const on = filter === id
          const n = id === 'all' ? lineFiltered.length : id === 'tipped' ? lineFiltered.filter((i) => i.status === 'paid' && i.tipAmount > 0).length : id === 'dec1' ? invoices.filter(isDec1Correction).length : id === 'review' ? invoices.filter((i) => i.needsReview).length : id === 'archived' ? lineFiltered.filter((i) => i.archivedAt).length : lineFiltered.filter((i) => i.status === id).length
          return (
            <button key={id} onClick={() => setFilter(id)} style={{ background: on ? '#1f7a4d' : '#f3f5f2', color: on ? '#fff' : '#5d6b63', border: 'none', borderRadius: 8, padding: '6px 11px', fontSize: 12, fontWeight: 600, cursor: 'pointer' }}>{label} {n ? `· ${n}` : ''}</button>
          )
        })}
        <span style={{ flex: 1 }} />
        <select
          value={datePreset}
          onChange={(e) => setDatePreset(e.target.value)}
          style={{ ...inp, width: 'auto', fontSize: 12, fontWeight: 600, padding: '6px 8px', color: datePreset === 'all' ? '#5d6b63' : '#1f7a4d', background: datePreset === 'all' ? '#f3f5f2' : '#e7f1eb', cursor: 'pointer' }}
        >
          <option value="all">All dates</option>
          <option value="thisMonth">This month</option>
          <option value="lastMonth">Last month</option>
          <option value="last30">Last 30 days</option>
          <option value="thisQuarter">This quarter</option>
          <option value="lastQuarter">Last quarter</option>
          <option value="thisYear">This year</option>
          <option value="lastYear">Last year</option>
          <option value="custom">Custom range…</option>
        </select>
        {datePreset === 'custom' && (
          <>
            <input type="date" value={dateFrom} onChange={(e) => setDateFrom(e.target.value)} style={{ ...inp, width: 132, fontSize: 12, padding: '6px 8px', color: '#5d6b63' }} />
            <span style={{ color: '#9aa69e', fontSize: 11 }}>to</span>
            <input type="date" value={dateTo} onChange={(e) => setDateTo(e.target.value)} style={{ ...inp, width: 132, fontSize: 12, padding: '6px 8px', color: '#5d6b63' }} />
          </>
        )}
      </div>

      {err && <div style={errorBox}>{err}</div>}
      {notice && (
        <div style={{ marginBottom: 14, background: '#eef7f1', border: '1px solid #cfe7da', color: '#1f7a4d', borderRadius: 11, padding: '9px 13px', fontSize: 12.5, display: 'flex', gap: 8 }}>
          <span style={{ flex: 1 }}>{notice}</span>
          <button onClick={() => setNotice(null)} style={{ background: 'none', border: 'none', color: '#1f7a4d', fontSize: 15, cursor: 'pointer', padding: 0, lineHeight: 1 }}>×</button>
        </div>
      )}
      {!paymentsOk && !loading && (
        <div style={{ marginBottom: 14, background: '#fff7e9', border: '1px solid #f0dcb0', color: '#8a6320', borderRadius: 11, padding: '9px 13px', fontSize: 12.5 }}>
          Run Merchant isn’t connected yet — you can still create and edit invoices, but “Send” needs Run Merchant set up in Settings → Payments.
        </div>
      )}

      {running.length > 0 && (
        <div style={{ marginBottom: 14, background: '#fff', border: '1px solid #e6eae6', borderRadius: 13, padding: '12px 14px' }}>
          <div style={{ display: 'flex', alignItems: 'baseline', gap: 8, marginBottom: 4 }}>
            <div style={{ fontWeight: 700, fontSize: 13.5 }}>🟢 Running invoices</div>
            <div style={{ fontSize: 11.5, color: '#9aa69e', flex: 1 }}>drafts building up line items from completed stops — send at month end</div>
            <div style={{ fontFamily: MONO, fontSize: 12, fontWeight: 600, color: '#5d6b63' }}>{money(running.reduce((s, i) => s + i.total, 0))}</div>
          </div>
          <div style={{ display: 'flex', gap: 8, overflowX: 'auto', paddingBottom: 2 }}>
            {running.map((inv) => {
              const on = inv.id === selId
              const opened = inv.createdAt ? Math.max(0, Math.floor((Date.now() - new Date(inv.createdAt).getTime()) / 86400000)) : null
              return (
                <div key={inv.id} onClick={() => setSelId(inv.id)} title={`${inv.number} — click to review & send`} style={{ flex: 'none', minWidth: 168, maxWidth: 200, cursor: 'pointer', borderRadius: 10, padding: '9px 11px', border: `1px solid ${on ? '#1f7a4d' : '#e6eae6'}`, background: on ? '#f3faf5' : '#fafbfa' }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 7 }}>
                    <div style={{ width: 26, height: 26, borderRadius: 7, background: '#e7f1eb', color: '#1f7a4d', display: 'flex', alignItems: 'center', justifyContent: 'center', fontFamily: MONO, fontWeight: 600, fontSize: 9, flex: 'none' }}>{initialsOf(inv.customerName)}</div>
                    <div style={{ flex: 1, minWidth: 0 }}>
                      <div style={{ fontWeight: 600, fontSize: 12, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{inv.customerName || 'Unknown'}</div>
                      <div style={{ fontFamily: MONO, fontSize: 9.5, color: '#9aa69e', display: 'flex', alignItems: 'center', gap: 5 }}>{inv.number}<LinePill line={inv.businessLine} /></div>
                    </div>
                  </div>
                  <div style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', marginTop: 6 }}>
                    <span style={{ fontFamily: MONO, fontSize: 12.5, fontWeight: 600 }}>{money(inv.total)}</span>
                    <span style={{ fontSize: 10.5, color: '#9aa69e' }}>{inv.items.length} line{inv.items.length === 1 ? '' : 's'}{opened != null ? ` · ${opened === 0 ? 'today' : opened === 1 ? '1d' : `${opened}d`}` : ''}</span>
                  </div>
                </div>
              )
            })}
          </div>
        </div>
      )}

      <div style={{ display: 'grid', gridTemplateColumns: isMobile ? '1fr' : '0.85fr 1.15fr', gap: 18 }}>
        {/* list */}
        <div style={{ background: '#fff', border: '1px solid #e6eae6', borderRadius: 13, padding: 8 }}>
          <div style={{ position: 'relative', padding: '4px 4px 8px' }}>
            <input
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search client, contact, phone, or invoice #…"
              style={{ ...inp, fontSize: 13, padding: '8px 30px 8px 11px' }}
            />
            {search && (
              <button onClick={() => setSearch('')} title="Clear search" style={{ position: 'absolute', right: 12, top: '50%', transform: 'translateY(-50%)', background: 'none', border: 'none', color: '#9aa69e', fontSize: 16, cursor: 'pointer', padding: 0, lineHeight: 1 }}>×</button>
            )}
          </div>
          {loading && <div style={empty}>Loading invoices…</div>}
          {!loading && !invoices.length && <div style={empty}>No invoices yet. Create your first with “New invoice”.</div>}
          {!loading && !!invoices.length && !list.length && <div style={empty}>{search.trim() ? `No invoices match “${search.trim()}”.` : datePreset !== 'all' ? 'No invoices in this date range.' : `No ${filter} invoices.`}</div>}

          {list.map((inv) => {
            const on = inv.id === selId
            const meta = STATUS_META[inv.status] || STATUS_META.draft
            // Paid chip carries the method: "Paid · Check", "Paid · Card", …
            const shortMethod = { cash_app: 'Cash App', credit: 'Credit', service_swap: 'Service', ach: 'ACH', card: 'Card' }[inv.paymentMethod] || paymentMethodLabel(inv.paymentMethod)
            const chip = inv.status === 'paid' && shortMethod ? `Paid · ${shortMethod}` : meta.label
            return (
              <div key={inv.id} onClick={() => setSelId(inv.id)} style={{ display: 'flex', alignItems: 'center', gap: 11, padding: '11px 10px', borderRadius: 10, cursor: 'pointer', marginBottom: 2, background: on ? '#f3faf5' : '#fff', border: `1px solid ${on ? '#cfe0d5' : 'transparent'}` }}>
                <div style={{ width: 36, height: 36, borderRadius: 9, background: '#e7f1eb', color: '#1f7a4d', display: 'flex', alignItems: 'center', justifyContent: 'center', fontFamily: MONO, fontWeight: 600, fontSize: 11, flex: 'none' }}>{initialsOf(inv.customerName)}</div>
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={{ fontWeight: 600, fontSize: 13, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{inv.customerName || 'Unknown'}</div>
                  <div style={{ fontFamily: MONO, fontSize: 10.5, color: '#9aa69e', display: 'flex', alignItems: 'center', gap: 5 }}>{inv.number}<LinePill line={inv.businessLine} /></div>
                </div>
                <div style={{ textAlign: 'right', flex: 'none' }}>
                  <div style={{ fontFamily: MONO, fontSize: 13, fontWeight: 600 }}>
                    {money(inv.total)}
                    {inv.tipAmount > 0 && <span style={{ color: '#1f7a4d', fontSize: 11 }}> +{money(inv.tipAmount)}🎁</span>}
                  </div>
                  <span title={inv.paymentMethod ? `Paid via ${paymentMethodLabel(inv.paymentMethod)}${inv.paymentMethod === 'check' && inv.checkNumber ? ` #${inv.checkNumber}` : ''}` : undefined} style={{ fontFamily: MONO, fontSize: 9.5, color: meta.color, background: meta.bg, padding: '1px 6px', borderRadius: 5 }}>{chip}</span>
                  {inv.status !== 'paid' && inv.status !== 'void' && inv.declineNote && (
                    <span title={`${inv.declineNote} — needs follow-up`} style={{ fontFamily: MONO, fontSize: 9.5, color: '#c0492f', background: '#fdecea', padding: '1px 6px', borderRadius: 5, marginLeft: 4 }}>⚠ Declined</span>
                  )}
                  {inv.creditStatus === 'needed' && (
                    <span title="A line was flagged as a mistake — credit or refund needed" style={{ fontFamily: MONO, fontSize: 9.5, color: '#8a6320', background: '#fdf3ec', padding: '1px 6px', borderRadius: 5, marginLeft: 4 }}>⚑ Credit?</span>
                  )}
                  {inv.creditStatus === 'credited' && (
                    <span title="A credit was issued from this invoice — visible on the customer's portal" style={{ fontFamily: MONO, fontSize: 9.5, color: '#1f7a4d', background: '#e7f1eb', padding: '1px 6px', borderRadius: 5, marginLeft: 4 }}>🧾 Credited</span>
                  )}
                  {inv.needsReview && (
                    <span title={`Flagged incorrect — needs review${inv.reviewNote ? `: ${inv.reviewNote}` : ''}`} style={{ fontFamily: MONO, fontSize: 9.5, color: '#9a2c1e', background: '#fdecea', padding: '1px 6px', borderRadius: 5, marginLeft: 4 }}>🚩 Review</span>
                  )}
                  {(inv.refundCents || 0) > 0 && (
                    <span title={`Refunded $${(inv.refundCents / 100).toFixed(2)}${inv.refundReason ? ` — ${inv.refundReason}` : ''}`} style={{ fontFamily: MONO, fontSize: 9.5, color: '#9a2c1e', background: '#fdecea', padding: '1px 6px', borderRadius: 5, marginLeft: 4 }}>↩ Refunded</span>
                  )}
                </div>
              </div>
            )
          })}
        </div>

        {/* detail */}
        <div>
          {!cur && !loading && (
            <div style={{ background: '#fff', border: '1px dashed #d8ddd6', borderRadius: 13, padding: '46px 22px', textAlign: 'center', color: '#9aa69e', fontSize: 13 }}>
              Select an invoice, or create a new one.
            </div>
          )}
          {cur && <InvoiceDetail inv={cur} settings={settings} paymentsOk={paymentsOk} busy={busy} onEdit={() => openEdit(cur)} onMarkPaid={onMarkPaid} onSendSms={onSendSms} onSendEmail={onSendEmail} onSendBoth={onSendBoth} onSchedule={openSchedule} pendingSends={pendingSends} onCancelSend={onCancelSend} onDelete={onDelete} onArchive={onArchive} onTakePayment={payCfg ? () => setTakePay(true) : null} onRefund={cur.status === 'paid' && cur.runTransId ? openRefund : null} onAddPhotos={() => setPhotosOpen(true)} onEditBillTo={onEditBillTo} onMerge={openMerge} onDownloadPdf={onDownloadPdf} onFlagMistake={onFlagMistake} onMarkCredit={onMarkCredit} onUndoCredit={onUndoCredit} onToggleReview={onToggleReview} onApplyCredit={openCredit > 0 ? onApplyCredit : null} openCredit={openCredit} refInv={refInv} onOpenRef={refInv && refInv.id ? () => setSelId(refInv.id) : null} />}
        </div>
      </div>

      {takePay && cur && (
        <TakePaymentModal inv={cur} cfg={payCfg} onClose={() => setTakePay(false)} onPaid={() => refresh().catch(() => {})} />
      )}

      {refundOpen && cur && (() => {
        const chargedCents = Math.round(cur.total * 100) + Math.round((cur.surchargeAmount || 0) * 100)
        const remainingCents = chargedCents - (cur.refundCents || 0)
        const full = refundAmount.trim() === ''
        const amt = full ? remainingCents : Math.round(Number(refundAmount) * 100)
        return (
          <div onClick={() => !busy && setRefundOpen(false)} style={overlay}>
            <div onClick={(e) => e.stopPropagation()} style={{ ...modal, width: 440 }}>
              <div style={{ fontWeight: 700, fontSize: 16, marginBottom: 4 }}>↩ Refund {cur.number}</div>
              <div style={{ fontSize: 12, color: '#7c8a82', marginBottom: 14 }}>{cur.customerName} · charged ${(chargedCents / 100).toFixed(2)} (incl. ${((cur.surchargeAmount || 0)).toFixed(2)} card surcharge){cur.refundCents ? ` · already refunded $${(cur.refundCents / 100).toFixed(2)}` : ''}</div>
              {!!refundErr && <div style={{ background: '#fdecea', border: '1px solid #f3b7b0', borderRadius: 8, padding: '8px 10px', fontSize: 12, color: '#9a2c1e', marginBottom: 10 }}>{refundErr}</div>}
              <label style={{ fontSize: 12, color: '#5d6b63', display: 'block', marginBottom: 4 }}>Amount (dollars — leave blank to refund everything remaining)</label>
              <input value={refundAmount} onChange={(e) => setRefundAmount(e.target.value)} placeholder={`${(remainingCents / 100).toFixed(2)}`} inputMode="decimal" style={{ ...inp, width: '100%', marginBottom: 10 }} />
              <label style={{ fontSize: 12, color: '#5d6b63', display: 'block', marginBottom: 4 }}>Reason (shows in the audit log)</label>
              <input value={refundReason} onChange={(e) => setRefundReason(e.target.value)} placeholder="e.g. double-charged in Dec 1 batch" style={{ ...inp, width: '100%', marginBottom: 10 }} />
              <div style={{ background: '#fdf3ec', border: '1px solid #ecc89a', borderRadius: 8, padding: '8px 10px', fontSize: 11.5, color: '#8a6320', marginBottom: 12 }}>
                ⚠ The card processing fee Valet Waste paid on this charge is <b>not</b> returned by the processor — on any refund, that cost stays with Valet Waste. The customer receives their portion back in a few business days.
              </div>
              <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
                <button type="button" onClick={() => setRefundOpen(false)} disabled={busy} style={{ background: '#fff', border: '1px solid #dde2dd', borderRadius: 9, padding: '9px 14px', fontSize: 13, fontWeight: 600, cursor: 'pointer' }}>Cancel</button>
                <button type="button" onClick={submitRefund} disabled={busy || (!full && (!isFinite(amt) || amt <= 0 || amt > remainingCents))} style={{ background: '#c0492f', color: '#fff', border: 'none', borderRadius: 9, padding: '9px 16px', fontSize: 13, fontWeight: 600, cursor: 'pointer', opacity: busy || (!full && (!isFinite(amt) || amt <= 0 || amt > remainingCents)) ? 0.6 : 1 }}>
                  {busy ? 'Sending…' : full ? `Refund $${(remainingCents / 100).toFixed(2)}` : `Refund $${(isFinite(amt) && amt > 0 ? amt / 100 : 0).toFixed(2)}`}
                </button>
              </div>
            </div>
          </div>
        )
      })()}

      {photosOpen && cur && (
        <AddPhotosModal invoice={cur} onClose={() => setPhotosOpen(false)} onDone={() => refresh().catch(() => {})} />
      )}

      {billToOpen && cur && (
        <BillToModal
          inv={cur}
          onClose={() => setBillToOpen(false)}
          onSaved={async (shown) => {
            setBillToOpen(false)
            setNotice(shown ? `Invoice ${cur.number} now shows “${shown}” as the billed-to name.` : `Invoice ${cur.number} is back to showing ${cur.customerName || 'the client'}’s own info.`)
            await refresh()
          }}
        />
      )}

      {schedOpen && cur && (
        <div onClick={() => !busy && setSchedOpen(false)} style={overlay}>
          <div onClick={(e) => e.stopPropagation()} style={{ ...modal, width: 420 }}>
            <div style={{ fontWeight: 700, fontSize: 16, marginBottom: 4 }}>🗓 Send in the future</div>
            <div style={{ fontSize: 12, color: '#7c8a82', marginBottom: 16 }}>Invoice {cur.number} · {cur.customerName}</div>

            <div style={{ display: 'flex', gap: 6, marginBottom: 12 }}>
              {[['sms', '📱 SMS'], ['email', '✉️ Email'], ['both', '📲 Both']].map(([val, label]) => (
                <button key={val} type="button" onClick={() => setSchedChannel(val)} style={{ flex: 1, cursor: 'pointer', fontSize: 12.5, fontWeight: 600, padding: '8px 6px', borderRadius: 8, border: `1px solid ${schedChannel === val ? '#1f7a4d' : '#dde2dd'}`, background: schedChannel === val ? '#e7f1eb' : '#fff', color: schedChannel === val ? '#1f7a4d' : '#7c8a82' }}>{label}</button>
              ))}
            </div>

            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10, marginBottom: 6 }}>
              <label style={{ fontSize: 11.5, color: '#5d6b63', fontWeight: 600 }}>
                Date
                <input type="date" value={schedDate} onChange={(e) => setSchedDate(e.target.value)} style={{ ...inp, marginTop: 4 }} />
              </label>
              <label style={{ fontSize: 11.5, color: '#5d6b63', fontWeight: 600 }}>
                Time (Eastern)
                <input type="time" value={schedTime} onChange={(e) => setSchedTime(e.target.value)} style={{ ...inp, marginTop: 4 }} />
              </label>
            </div>
            <div style={{ fontSize: 11.5, color: '#9aa69e', marginBottom: 16 }}>Times are Eastern ({Intl.DateTimeFormat().resolvedOptions().timeZone === 'America/New_York' ? 'your local time' : 'converted from your local clock automatically'}). Sends go out within ~5 minutes of the scheduled time.</div>

            <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
              <button type="button" onClick={() => setSchedOpen(false)} style={ghostBtn}>Cancel</button>
              <button type="button" onClick={submitSchedule} disabled={busy || !schedDate || !schedTime} style={{ background: '#1f7a4d', color: '#fff', border: 'none', borderRadius: 9, padding: '10px 16px', fontSize: 13, fontWeight: 600, cursor: 'pointer', opacity: busy || !schedDate || !schedTime ? 0.6 : 1 }}>{busy ? 'Scheduling…' : 'Schedule send'}</button>
            </div>
          </div>
        </div>
      )}

      {mergeOpen && cur && (
        <div onClick={() => !busy && setMergeOpen(false)} style={overlay}>
          <div onClick={(e) => e.stopPropagation()} style={{ ...modal, width: 460 }}>
            <div style={{ fontWeight: 700, fontSize: 16, marginBottom: 4 }}>⇲ Merge into another draft</div>
            <div style={{ fontSize: 12, color: '#7c8a82', marginBottom: 14 }}>
              Invoice {cur.number} · {cur.customerName || 'Unknown'} — its {cur.items.length} line item(s) ({money(cur.subtotal)}) move to the invoice you pick, keeping each line tied to its stop (photos, visit notes and the double-billing guard ride along). {cur.number} is then voided.
            </div>

            <label style={{ display: 'block', fontSize: 11.5, color: '#5d6b63', fontWeight: 600, marginBottom: 14 }}>
              Move the lines into…
              <select value={mergeTargetId} onChange={(e) => setMergeTargetId(e.target.value)} style={{ ...inp, marginTop: 4, width: '100%' }}>
                <option value="">＋ New draft for {cur.customerName || 'this client'}</option>
                {invoices
                  .filter((i) => i.status === 'draft' && i.id !== cur.id)
                  .sort((a, b) => (a.customerId === cur.customerId ? -1 : 1) - (b.customerId === cur.customerId ? -1 : 1) || (b.createdAt || '').localeCompare(a.createdAt || ''))
                  .map((i) => (
                    <option key={i.id} value={i.id}>
                      {i.number} — {i.customerName || 'Unknown'}{i.customerId === cur.customerId ? '' : ' (different client)'} · {money(i.total)}
                    </option>
                  ))}
              </select>
            </label>
            {mergeTargetId && invoices.find((i) => i.id === mergeTargetId && i.customerId !== cur.customerId) && (
              <div style={{ fontSize: 11.5, color: '#8a6320', background: '#fdf2e0', border: '1px solid #f0dcb0', borderRadius: 9, padding: '8px 11px', marginBottom: 14 }}>
                Heads up — that draft belongs to a different client. The lines move over as-is, and the target stays assigned to its own customer.
              </div>
            )}

            <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
              <button type="button" onClick={() => setMergeOpen(false)} style={ghostBtn}>Cancel</button>
              <button type="button" onClick={submitMerge} disabled={busy || !cur.items.length} style={{ background: '#1f7a4d', color: '#fff', border: 'none', borderRadius: 9, padding: '10px 16px', fontSize: 13, fontWeight: 600, cursor: 'pointer', opacity: busy || !cur.items.length ? 0.6 : 1 }}>{busy ? 'Merging…' : 'Merge & void this draft'}</button>
            </div>
          </div>
        </div>
      )}

      {paidOpen && cur && (
        <div onClick={() => !busy && setPaidOpen(false)} style={overlay}>
          <div onClick={(e) => e.stopPropagation()} style={{ ...modal, width: 440 }}>
            <div style={{ fontWeight: 700, fontSize: 16, marginBottom: 4 }}>✓ Mark paid</div>
            <div style={{ fontSize: 12, color: '#7c8a82', marginBottom: 14 }}>Invoice {cur.number} · {cur.customerName || 'Unknown'} · {money(cur.total)} — how was it paid?</div>

            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 6, marginBottom: 12 }}>
              {PAYMENT_METHODS.map((m) => (
                <button key={m.value} type="button" onClick={() => { setPaidMethod(m.value); setPaidErr(null) }} style={{ cursor: 'pointer', fontSize: 12.5, fontWeight: 600, padding: '9px 8px', borderRadius: 8, border: `1px solid ${paidMethod === m.value ? '#1f7a4d' : '#dde2dd'}`, background: paidMethod === m.value ? '#e7f1eb' : '#fff', color: paidMethod === m.value ? '#1f7a4d' : '#5d6b63', textAlign: 'left' }}>
                  {paidMethod === m.value ? '● ' : '○ '}{m.label}
                </button>
              ))}
            </div>

            {paidMethod === 'check' && (
              <label style={{ display: 'block', fontSize: 11.5, color: '#5d6b63', fontWeight: 600, marginBottom: 12 }}>
                Check number *
                <input value={paidCheck} onChange={(e) => setPaidCheck(e.target.value)} placeholder="e.g. 1042" style={{ ...inp, marginTop: 4 }} />
              </label>
            )}

            <label style={{ display: 'block', fontSize: 11.5, color: '#5d6b63', fontWeight: 600, marginBottom: 12 }}>
              Note (optional)
              <textarea value={paidNote} onChange={(e) => setPaidNote(e.target.value)} rows={2} placeholder="Anything worth remembering about this payment" style={{ ...inp, marginTop: 4, resize: 'vertical' }} />
            </label>

            {paidErr && <div style={{ color: '#c0492f', fontSize: 12, marginBottom: 10 }}>{paidErr}</div>}

            <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
              <button type="button" onClick={() => setPaidOpen(false)} style={ghostBtn}>Cancel</button>
              <button type="button" onClick={submitMarkPaid} disabled={busy || !paidMethod} style={{ background: '#1f7a4d', color: '#fff', border: 'none', borderRadius: 9, padding: '10px 16px', fontSize: 13, fontWeight: 600, cursor: 'pointer', opacity: busy || !paidMethod ? 0.6 : 1 }}>{busy ? 'Saving…' : 'Mark paid'}</button>
            </div>
          </div>
        </div>
      )}

      {showForm && (
        <div onClick={() => !saving && setShowForm(false)} style={overlay}>
          <form onClick={(e) => e.stopPropagation()} onSubmit={submit} style={{ ...modal, width: 620 }}>
            <div style={{ fontWeight: 700, fontSize: 16, marginBottom: 4 }}>{editId ? 'Edit invoice' : 'New invoice'}</div>
            <div style={{ fontSize: 12, color: '#7c8a82', marginBottom: 16 }}>Add line items — the total updates as you type.</div>
            {editId && invoices.find((i) => i.id === editId)?.status === 'sent' && (
              <div style={{ background: '#fdf3ec', border: '1px solid #ecc89a', borderRadius: 8, padding: '8px 10px', fontSize: 12, color: '#8a6320', marginBottom: 12 }}>
                ℹ️ This invoice was already sent — saving updates it, and the customer’s pay link / any re-send shows the new version. If they already paid, use Refund instead.
              </div>
            )}

            <div style={twoCol}>
              <Field label="Customer *">
                <CustomerSelect
                  customers={customers}
                  value={form.customerId}
                  disabled={!!editId}
                  onChange={(id) => setF({ customerId: id })}
                  onAddNew={(name) => { setNewClient((c) => ({ ...blankClient(), name: name || '', businessLine: app.activeLine || 'waste' })); setAddingClient(true) }}
                />
              </Field>
              <div style={twoCol}>
                <Field label="Issue date"><input value={form.issueDate || ''} onChange={(e) => setF({ issueDate: e.target.value })} style={inp} type="date" /></Field>
                <Field label="Due date"><input value={form.dueDate || ''} onChange={(e) => setF({ dueDate: e.target.value })} style={inp} type="date" /></Field>
                </div>
              </div>

              {(() => {
                const c = customers.find((x) => x.id === form.customerId)
                if (!c) return null
                const overriding = !!(form.billToName || form.billToEmail || form.billToPhone)
                const expanded = billToEditing || overriding
                return (
                  <div style={{ background: '#f7f9f7', border: '1px solid #e6eae6', borderRadius: 11, padding: '10px 14px', marginBottom: 12 }}>
                    <div style={{ fontFamily: MONO, fontSize: 10, letterSpacing: '.1em', color: '#9aa69e', marginBottom: 4 }}>BILL TO</div>
                    <div style={{ fontSize: 13, fontWeight: 600 }}>
                      {overriding ? form.billToName || c.name : c.name}
                      {overriding && form.billToName && <span style={{ fontSize: 10, fontFamily: MONO, color: '#8a6320', background: '#fdf2e0', borderRadius: 5, padding: '1px 6px', marginLeft: 7 }}>CUSTOM NAME</span>}
                    </div>
                    <div style={{ fontSize: 12, color: '#7c8a82', marginTop: 2 }}>
                      {[overriding ? (form.billToEmail || null) : c.email, overriding ? (form.billToPhone || null) : c.phone, overriding ? null : c.address].filter(Boolean).join(' · ') || '—'}
                    </div>
                    {!overriding && !c.email && !c.phone && <div style={{ fontSize: 11.5, color: '#c08a2e', marginTop: 3 }}>No email or phone on file — add them on the client record so the invoice shows contact info.</div>}
                    {expanded ? (
                      <div style={{ marginTop: 10, display: 'flex', flexDirection: 'column', gap: 8 }}>
                        <div style={{ fontSize: 11.5, color: '#8a6320' }}>Shows on the emailed invoice, pay page and PDF — the invoice itself stays assigned to {c.name}. Clear the fields to go back to their info.</div>
                        <div style={twoCol}>
                          <Field label="Name on invoice"><input value={form.billToName} onChange={(e) => setF({ billToName: e.target.value })} style={inp} placeholder={c.name} autoFocus /></Field>
                          <Field label="Email on invoice"><input value={form.billToEmail} onChange={(e) => setF({ billToEmail: e.target.value })} style={inp} placeholder={c.email || '—'} /></Field>
                        </div>
                        <Field label="Phone on invoice"><input value={form.billToPhone} onChange={(e) => setF({ billToPhone: e.target.value })} style={inp} placeholder={c.phone || '—'} /></Field>
                        <button type="button" onClick={() => { setBillToEditing(false); setF({ billToName: '', billToEmail: '', billToPhone: '' }) }} style={{ alignSelf: 'flex-start', background: 'none', border: 'none', color: '#c0492f', fontSize: 12, fontWeight: 600, cursor: 'pointer', padding: 0 }}>× Use {c.name}'s own info</button>
                      </div>
                    ) : (
                      <button type="button" onClick={() => setBillToEditing(true)} style={{ background: 'none', border: 'none', color: '#1f7a4d', fontSize: 11.5, fontWeight: 600, cursor: 'pointer', padding: 0, marginTop: 6 }}>✎ Show a different name on this invoice (e.g. their end client)</button>
                    )}
                  </div>
                )
              })()}

            {addingClient && (
              <div style={{ background: '#f7f9f7', border: '1px solid #e6eae6', borderRadius: 11, padding: 14, marginBottom: 4 }}>
                <div style={{ fontWeight: 600, fontSize: 13, marginBottom: 10 }}>New client</div>
                <div style={twoCol}>
                  <Field label="Name *"><input value={newClient.name} onChange={(e) => setNewClient((c) => ({ ...c, name: e.target.value }))} style={inp} placeholder="Business or person" autoFocus /></Field>
                  <Field label="Contact name"><input value={newClient.contactName} onChange={(e) => setNewClient((c) => ({ ...c, contactName: e.target.value }))} style={inp} placeholder="Optional" /></Field>
                  <Field label="Line">
                    <div style={{ display: 'flex', gap: 6 }}>
                      {['waste', 'junk'].map((l) => {
                        const m = LINES[l]
                        const on = (newClient.businessLine || app.activeLine || 'waste') === l
                        return <button key={l} type="button" onClick={() => setNewClient((c) => ({ ...c, businessLine: l }))} style={{ flex: 1, cursor: 'pointer', fontSize: 12.5, fontWeight: 600, padding: '8px 6px', borderRadius: 8, border: `1px solid ${on ? m.border : '#dde2dd'}`, background: on ? m.bg : '#fff', color: on ? m.color : '#7c8a82' }}>{m.label}</button>
                      })}
                    </div>
                  </Field>
                </div>
                <div style={twoCol}>
                  <Field label="Email"><input value={newClient.email} onChange={(e) => setNewClient((c) => ({ ...c, email: e.target.value }))} style={inp} type="email" placeholder="Optional" /></Field>
                  <Field label="Phone"><input value={newClient.phone} onChange={(e) => setNewClient((c) => ({ ...c, phone: e.target.value }))} style={inp} placeholder="Optional" /></Field>
                </div>
                <Field label="Address"><input value={newClient.address} onChange={(e) => setNewClient((c) => ({ ...c, address: e.target.value }))} style={inp} placeholder="Optional" /></Field>
                <div style={{ display: 'flex', gap: 9, marginTop: 4 }}>
                  <button type="button" onClick={cancelNewClient} disabled={savingClient} style={cancelBtn}>Cancel</button>
                  <button type="button" onClick={saveNewClient} disabled={savingClient || !newClient.name.trim()} style={{ ...primaryBtn, opacity: savingClient || !newClient.name.trim() ? 0.6 : 1 }}>{savingClient ? 'Saving…' : 'Save client'}</button>
                </div>
              </div>
            )}

            <div style={{ fontSize: 11.5, color: '#9aa69e', margin: '4px 0 0' }}>
              Service lines are added automatically when drivers complete stops (check-in/out → "Add to draft invoice"). Add blank lines by hand below only for credits or one-off adjustments.
            </div>

            <div style={{ fontFamily: MONO, fontSize: 10, letterSpacing: '.1em', color: '#9aa69e', margin: '8px 0 8px', paddingTop: 10, borderTop: '1px solid #eef0ed' }}>LINE ITEMS</div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              {form.items.map((it, idx) => (
                <div key={idx} style={{ display: 'grid', gridTemplateColumns: '1fr 56px 80px 64px 24px', gap: 7, alignItems: 'start' }}>
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
                    <input value={it.title || ''} onChange={(e) => setItem(idx, { title: e.target.value })} style={{ ...inp, fontSize: 13, fontWeight: 600 }} placeholder="Title — e.g. Weekly valet trash" />
                    <RichTextEditor
                      value={it.description}
                      onChange={(v) => setItem(idx, { description: v })}
                      placeholder="Description — B, I, U, bullets supported"
                      rows={2}
                    />
                  </div>
                  <input value={it.quantity} onChange={(e) => setItem(idx, { quantity: e.target.value })} style={{ ...inp, fontSize: 13, textAlign: 'center' }} type="number" step="any" placeholder="Qty" />
                  <input value={it.unitPrice} onChange={(e) => setItem(idx, { unitPrice: e.target.value })} style={{ ...inp, fontSize: 13, textAlign: 'right' }} type="number" step="0.01" placeholder="Price" />
                  <div style={{ fontFamily: MONO, fontSize: 12.5, textAlign: 'right', color: '#5d6b63', paddingTop: 66 }}>{money(lineAmount(it))}</div>
                  <button type="button" onClick={() => removeLine(idx)} style={{ background: 'none', border: 'none', color: '#c0492f', fontSize: 16, cursor: 'pointer', padding: 0, paddingTop: 8 }} title="Remove line">×</button>
                </div>
              ))}
            </div>
            <button type="button" onClick={addLine} style={{ marginTop: 9, background: '#f3f5f2', border: '1px solid #e6eae6', borderRadius: 8, padding: '7px 12px', fontSize: 12.5, fontWeight: 600, color: '#1f7a4d', cursor: 'pointer' }}>+ Add line</button>

            <div style={{ marginTop: 14, display: 'grid', gridTemplateColumns: '1fr 200px', gap: 12, alignItems: 'start' }}>
              <Field label="Notes"><textarea value={form.notes} onChange={(e) => setF({ notes: e.target.value })} style={{ ...inp, minHeight: 70, resize: 'vertical', fontFamily: 'inherit' }} placeholder="Payment terms, thank-you note…" /></Field>
              <div style={{ background: '#f7f9f7', borderRadius: 10, padding: '12px 14px' }}>
                <TotalRow label="Subtotal" value={money(subtotal)} />
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', margin: '6px 0' }}>
                  <span style={{ fontSize: 12, color: '#7c8a82' }}>Discount</span>
                  <input value={form.discount} onChange={(e) => setF({ discount: e.target.value })} style={{ width: 78, border: '1px solid #dde2dd', borderRadius: 7, padding: '5px 8px', fontSize: 13, textAlign: 'right', boxSizing: 'border-box' }} type="number" step="0.01" placeholder="0.00" />
                </div>
                <div style={{ height: 1, background: '#e6eae6', margin: '8px 0' }} />
                <TotalRow label="Total" value={money(total)} bold />
              </div>
            </div>

            <div style={{ display: 'flex', gap: 9, marginTop: 16 }}>
              <button type="button" onClick={() => setShowForm(false)} disabled={saving} style={cancelBtn}>Cancel</button>
              <button type="submit" disabled={saving || !form.customerId} style={{ ...primaryBtn, opacity: saving || !form.customerId ? 0.6 : 1 }}>{saving ? 'Saving…' : editId ? 'Save invoice' : 'Create invoice'}</button>
            </div>
          </form>
        </div>
      )}
    </div>
  )
}

// Service photos for the invoice's stops, keyed by stop — the line item that
// bills each stop shows its own thumbnails. Fetched render-time from
// stop_photos so late-added photos show up too.
function useStopPhotoMap(stopIds) {
  const [byStop, setByStop] = useState({})
  const key = (stopIds || []).join(',')
  useEffect(() => {
    let alive = true
    const ids = key ? key.split(',') : []
    if (!ids.length) { setByStop({}); return }
    ;(async () => {
      try {
        const { data: photos } = await supabase
          .from('stop_photos')
          .select('stop_id, path')
          .in('stop_id', ids)
          .order('created_at', { ascending: true })
        if (!alive) return
        const map = {}
        for (const p of photos || []) {
          const url = supabase.storage.from('stop-photos').getPublicUrl(p.path).data.publicUrl
          ;(map[p.stop_id] = map[p.stop_id] || []).push(url)
        }
        setByStop(map)
      } catch (_e) { if (alive) setByStop({}) }
    })()
    return () => { alive = false }
  }, [key])
  return byStop
}

// The tech's visit note for each stop a line item bills (route_stops.checkin_note)
// — same render-time join as the photos, keyed by stop_id.
function useStopNoteMap(stopIds) {
  const [byStop, setByStop] = useState({})
  const key = (stopIds || []).join(',')
  useEffect(() => {
    let alive = true
    const ids = key ? key.split(',') : []
    if (!ids.length) { setByStop({}); return }
    ;(async () => {
      try {
        const { data: stops } = await supabase
          .from('route_stops')
          .select('id, checkin_note')
          .in('id', ids)
        if (!alive) return
        const map = {}
        for (const s of stops || []) {
          const note = String(s.checkin_note || '').trim()
          if (note) map[s.id] = note
        }
        setByStop(map)
      } catch (_e) { if (alive) setByStop({}) }
    })()
    return () => { alive = false }
  }, [key])
  return byStop
}

function InvoiceDetail({ inv, settings, paymentsOk, busy, onEdit, onMarkPaid, onSendSms, onSendEmail, onSendBoth, onSchedule, pendingSends, onCancelSend, onDelete, onArchive, onTakePayment, onRefund, onAddPhotos, onEditBillTo, onMerge, onDownloadPdf, onFlagMistake, onMarkCredit, onUndoCredit, onToggleReview, onApplyCredit, openCredit, refInv, onOpenRef }) {
  const meta = STATUS_META[inv.status] || STATUS_META.draft
  const company = settings || {}
  const contactBits = [company.company_phone, company.company_email, company.company_address].filter(Boolean)
  // Proof-of-service thumbnails live INSIDE each line item (keyed by stop).
  const photoByStop = useStopPhotoMap((inv.items || []).map((it) => it.stopId).filter(Boolean))
  // The tech's visit note rides the same per-stop join.
  const noteByStop = useStopNoteMap((inv.items || []).map((it) => it.stopId).filter(Boolean))
  // Manually attached photos (invoice_photos): ones tied to a line's stop merge
  // into that line's thumbnails; the rest render in a trailing grid.
  const [invPhotos, setInvPhotos] = useState([])
  useEffect(() => {
    let alive = true
    loadInvoicePhotos(inv.id).then((r) => { if (alive) setInvPhotos(r) }).catch(() => { if (alive) setInvPhotos([]) })
    return () => { alive = false }
  }, [inv.id])
  const mergedByStop = useMemo(() => {
    const m = { ...photoByStop }
    for (const p of invPhotos) {
      if (p.stop_id) (m[p.stop_id] = m[p.stop_id] || []).push(p.url)
    }
    return m
  }, [photoByStop, invPhotos])
  const lineStopIds = useMemo(() => new Set((inv.items || []).map((it) => it.stopId).filter(Boolean)), [inv.items])
  const loosePhotos = invPhotos.filter((p) => !p.stop_id || !lineStopIds.has(p.stop_id))
  return (
    <div className="print-doc" style={{ background: '#fff', border: '1px solid #e6eae6', borderRadius: 13, overflow: 'hidden' }}>
      {/* masthead: logo + business name (left) · contact info (right) */}
      <div style={{ padding: '22px 22px 16px', display: 'flex', alignItems: 'flex-start', gap: 14, flexWrap: 'wrap' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 12, flex: 1, minWidth: 200 }}>
          {company.logo_url ? (
            <img src={company.logo_url} alt="logo" style={{ width: 52, height: 52, borderRadius: 11, objectFit: 'cover', border: '1px solid #e6eae6' }} />
          ) : (
            <div style={{ width: 52, height: 52, borderRadius: 11, background: '#1f7a4d', color: '#fff', display: 'flex', alignItems: 'center', justifyContent: 'center', fontWeight: 800, fontSize: 22 }}>
              {(company.company_name || 'V')[0]}
            </div>
          )}
          <div style={{ fontWeight: 800, fontSize: 17 }}>{company.company_name || 'Valet Waste FL'}</div>
        </div>
        {contactBits.length > 0 && (
          <div style={{ textAlign: 'right', fontSize: 12, color: '#5d6b63', lineHeight: 1.6 }}>
            {company.company_phone && <div>{company.company_phone}</div>}
            {company.company_email && <div>{company.company_email}</div>}
            {company.company_address && <div>{company.company_address}</div>}
          </div>
        )}
        <span style={{ flex: 'none', fontFamily: MONO, fontSize: 11, color: meta.color, background: meta.bg, padding: '4px 11px', borderRadius: 7, fontWeight: 600 }}>{meta.label.toUpperCase()}</span>
      </div>
      <div style={{ height: 4, background: 'linear-gradient(90deg, #1f7a4d, #2ea56b)' }} />

      {/* title + number + bill-to */}
      <div style={{ display: 'flex', gap: 22, padding: '16px 22px 4px', flexWrap: 'wrap', alignItems: 'flex-start' }}>
        <div style={{ flex: 1, minWidth: 180 }}>
          <div style={{ fontSize: 22, fontWeight: 800, letterSpacing: '.04em', color: '#15281d' }}>INVOICE</div>
          <div style={{ fontFamily: MONO, fontSize: 13, color: '#5d6b63', marginTop: 2, display: 'flex', alignItems: 'center', gap: 7 }}>{inv.number}<LinePill line={inv.businessLine} /></div>
          <div style={{ fontSize: 12, color: '#9aa69e', marginTop: 6 }}>
            Issued {fmtDate(inv.issueDate)}{inv.dueDate ? ` · Due ${fmtDate(inv.dueDate)}` : ''}{inv.paidAt ? ` · Paid ${new Date(inv.paidAt).toLocaleDateString()}` : ''}{inv.paidAt && inv.paymentMethod ? ` via ${paymentMethodLabel(inv.paymentMethod)}${inv.paymentMethod === 'check' && inv.checkNumber ? ` #${inv.checkNumber}` : ''}` : ''}
          </div>
        </div>
        <div style={{ minWidth: 200 }}>
          <div style={{ fontFamily: MONO, fontSize: 10, letterSpacing: '.1em', color: '#9aa69e', marginBottom: 4, display: 'flex', alignItems: 'center', gap: 7 }}>
            BILL TO
            <button onClick={onEditBillTo} title="Show a different name / email / phone on this invoice (e.g. the property manager's end client, for their insurance) — works on sent and paid invoices too" className="print-hide" style={{ background: 'none', border: 'none', color: '#9aa69e', fontSize: 12, cursor: 'pointer', padding: 0, lineHeight: 1 }}>✎</button>
          </div>
          {inv.billToName ? (
            <>
              <div style={{ fontWeight: 700, fontSize: 14 }}>
                {inv.billToName}
                <span className="print-hide" title={`Overridden — the invoice stays assigned to ${inv.customerName}`} style={{ fontFamily: MONO, fontSize: 9.5, color: '#8a6320', background: '#fdf2e0', padding: '1px 6px', borderRadius: 5, marginLeft: 7, verticalAlign: '1px' }}>CUSTOM</span>
              </div>
              {inv.billToEmail && <div style={{ fontSize: 12.5, color: '#5d6b63', marginTop: 2 }}>{inv.billToEmail}</div>}
              {inv.billToPhone && <div style={{ fontSize: 12.5, color: '#5d6b63', marginTop: 2 }}>{inv.billToPhone}</div>}
              <div className="print-hide" style={{ fontSize: 10.5, color: '#9aa69e', marginTop: 4 }}>Stays assigned to {inv.customerName || 'the client'} — sends, reminders and autopay are unchanged.</div>
            </>
          ) : (
            <>
              <div style={{ fontWeight: 700, fontSize: 14, display: 'flex', alignItems: 'baseline', gap: 8, flexWrap: 'wrap' }}>
                <span>{inv.customerName || 'Unknown customer'}</span>
                <span
                  className="print-hide"
                  onClick={() => app.openClient?.(inv.customerId)}
                  title="Open this client's record in the Clients tab"
                  style={{ fontSize: 11, fontWeight: 600, color: '#1f7a4d', cursor: 'pointer' }}
                >client record →</span>
              </div>
              {inv.customerEmail && <div style={{ fontSize: 12.5, color: '#5d6b63', marginTop: 2 }}>{inv.customerEmail}</div>}
              {inv.customerPhone && <div style={{ fontSize: 12.5, color: '#5d6b63', marginTop: 2 }}>{inv.customerPhone}</div>}
              {inv.customerAddress && <div style={{ fontSize: 12.5, color: '#5d6b63', marginTop: 2 }}>{inv.customerAddress}</div>}
            </>
          )}
        </div>
      </div>

      {/* line items */}
      <div style={{ padding: '14px 22px' }}>
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 50px 90px 90px', gap: 8, padding: '8px 10px', fontFamily: MONO, fontSize: 10, letterSpacing: '.08em', color: '#fff', background: '#1f7a4d', borderRadius: 8 }}>
          <div>DESCRIPTION</div><div style={{ textAlign: 'center' }}>QTY</div><div style={{ textAlign: 'right' }}>PRICE</div><div style={{ textAlign: 'right' }}>AMOUNT</div>
        </div>
        {inv.items.length === 0 && <div style={{ padding: '12px 0', color: '#9aa69e', fontSize: 12.5 }}>No line items.</div>}
        {inv.items.map((it) => {
          const photos = it.stopId ? mergedByStop[it.stopId] || [] : []
          const stopNote = it.stopId ? noteByStop[it.stopId] : ''
          return (
          <div key={it.id} style={{ display: 'grid', gridTemplateColumns: '1fr 50px 90px 90px', gap: 8, padding: '9px 10px', borderBottom: '1px solid #f5f6f4', fontSize: 13, alignItems: 'start', background: it.mistake ? '#fdf3ec' : undefined }}>
            <div style={{ color: '#1a2420' }}>
              {it.title ? <div style={{ fontWeight: 700, fontSize: 13, color: '#1a2420', marginBottom: 2 }}>{it.title}</div> : null}
              {it.description ? <RichText text={it.description} style={{ fontSize: 13, color: '#1a2420' }} /> : (it.title ? null : '—')}
              {stopNote ? <div style={{ fontSize: 11.5, color: '#7c8a82', fontStyle: 'italic', marginTop: 3 }}>📝 {stopNote}</div> : null}
              {it.mistake && <div style={{ fontSize: 11.5, color: '#b07a1e', fontWeight: 600, marginTop: 3 }}>⚑ Flagged as a mistake{it.mistakeNote ? ` — ${it.mistakeNote}` : ''}</div>}
              {inv.status === 'paid' && (
                <button
                  className="print-hide"
                  onClick={() => onFlagMistake(it.id, !it.mistake)}
                  disabled={inv.creditStatus === 'credited' || busy}
                  title={inv.creditStatus === 'credited' ? 'The credit for this invoice has already been issued' : it.mistake ? 'Unflag this line' : 'Flag this line as a mistake — marks the invoice “Credit or Refund needed”'}
                  style={{ marginTop: 5, background: 'none', border: 'none', padding: 0, fontSize: 11.5, fontWeight: 600, color: it.mistake ? '#9aa69e' : '#b07a1e', cursor: inv.creditStatus === 'credited' || busy ? 'not-allowed' : 'pointer', opacity: inv.creditStatus === 'credited' ? 0.5 : 1 }}
                >
                  {it.mistake ? '↩ Unflag' : '⚑ Flag mistake'}
                </button>
              )}
              {photos.length > 0 && (
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, 72px)', gap: 6, marginTop: 7 }}>
                  {photos.map((u, j) => (
                    <a key={j} href={u} target="_blank" rel="noreferrer" title="Proof of service — click to enlarge">
                      <img src={u} alt="Service photo" style={{ width: 72, height: 72, objectFit: 'cover', borderRadius: 7, border: '1px solid #e6eae6', display: 'block' }} />
                    </a>
                  ))}
                </div>
              )}
            </div>
            <div style={{ textAlign: 'center', fontFamily: MONO, color: '#5d6b63', paddingTop: 2 }}>{it.quantity}</div>
            <div style={{ textAlign: 'right', fontFamily: MONO, color: '#5d6b63', paddingTop: 2 }}>{money(it.unitPrice)}</div>
            <div style={{ textAlign: 'right', fontFamily: MONO, paddingTop: 2, color: it.mistake ? '#b07a1e' : undefined }}>{money(it.amount)}</div>
          </div>
          )
        })}

        {/* totals */}
        <div style={{ marginLeft: 'auto', width: 220, marginTop: 12 }}>
          <TotalRow label="Subtotal" value={money(inv.subtotal)} />
          {inv.discount > 0 && <TotalRow label="Discount" value={'– ' + money(inv.discount)} />}
          {inv.tipAmount > 0 && <TotalRow label="Tip" value={'+ ' + money(inv.tipAmount)} />}
          <div style={{ height: 1, background: '#e6eae6', margin: '8px 0' }} />
          <TotalRow label={inv.tipAmount > 0 ? 'Invoice total' : 'Total'} value={money(inv.total)} bold />
          {inv.tipAmount > 0 && <TotalRow label="Charged (with tip)" value={money(inv.total + inv.tipAmount)} bold />}
        </div>

        {/* Side-by-side with the invoice this correction references — the
            notes say "Billing correction: invoice INV-XXXX was undercharged…".
            Lets Loura confirm the charge was actually good before flagging. */}
        {refInv && (
          <div style={{ marginTop: 14, border: '1px solid #e6eae6', borderRadius: 11, overflow: 'hidden' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '9px 12px', background: '#f7f9f7', borderBottom: '1px solid #e6eae6' }}>
              <span style={{ fontSize: 13 }}>🔍</span>
              <div style={{ flex: 1, fontSize: 12, color: '#5d6b63' }}>
                <b>Correcting {refInv.number}</b> — compare both sides before flagging or crediting
              </div>
              {onOpenRef && <button onClick={onOpenRef} style={{ background: '#fff', border: '1px solid #cfe0d5', color: '#1f7a4d', borderRadius: 8, padding: '5px 11px', fontSize: 11.5, fontWeight: 600, cursor: 'pointer' }}>Open {refInv.number} →</button>}
            </div>
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr' }}>
              <div style={{ padding: '10px 12px', borderRight: '1px solid #e6eae6' }}>
                <div style={{ fontFamily: MONO, fontSize: 9.5, letterSpacing: '.08em', color: '#9aa69e', marginBottom: 6 }}>ORIGINAL — {refInv.number}</div>
                {refInv.missing ? (
                  <div style={{ fontSize: 12, color: '#9aa69e' }}>Not in the loaded list — open it by number.</div>
                ) : (
                  <>
                    <div style={{ display: 'flex', gap: 6, alignItems: 'center', marginBottom: 6 }}>
                      <span style={{ fontFamily: MONO, fontSize: 9.5, fontWeight: 700, color: (STATUS_META[refInv.status] || STATUS_META.draft).color, background: (STATUS_META[refInv.status] || STATUS_META.draft).bg, padding: '1px 6px', borderRadius: 4 }}>{(STATUS_META[refInv.status] || STATUS_META.draft).label.toUpperCase()}</span>
                      <span style={{ fontSize: 11, color: '#9aa69e' }}>{refInv.issueDate ? fmtDate(refInv.issueDate) : ''}</span>
                    </div>
                    {(refInv.items || []).map((it) => (
                      <div key={it.id} style={{ display: 'flex', justifyContent: 'space-between', gap: 8, fontSize: 12, padding: '3px 0', borderBottom: '1px dashed #f0f2ef' }}>
                        <span style={{ color: '#1a2420', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{it.title || it.description || '—'}</span>
                        <span style={{ fontFamily: MONO, color: '#5d6b63', flex: 'none' }}>{money(it.amount)}</span>
                      </div>
                    ))}
                    <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 12.5, fontWeight: 700, paddingTop: 6 }}>
                      <span>Total</span><span style={{ fontFamily: MONO }}>{money(refInv.total)}</span>
                    </div>
                  </>
                )}
              </div>
              <div style={{ padding: '10px 12px' }}>
                <div style={{ fontFamily: MONO, fontSize: 9.5, letterSpacing: '.08em', color: '#9aa69e', marginBottom: 6 }}>THIS CORRECTION — {inv.number}</div>
                {(inv.items || []).map((it) => (
                  <div key={it.id} style={{ display: 'flex', justifyContent: 'space-between', gap: 8, fontSize: 12, padding: '3px 0', borderBottom: '1px dashed #f0f2ef' }}>
                    <span style={{ color: '#1a2420', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{it.title || it.description || '—'}</span>
                    <span style={{ fontFamily: MONO, color: '#5d6b63', flex: 'none' }}>{money(it.amount)}</span>
                  </div>
                ))}
                <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 12.5, fontWeight: 700, paddingTop: 6 }}>
                  <span>Collected</span><span style={{ fontFamily: MONO }}>{money(inv.total)}</span>
                </div>
              </div>
            </div>
          </div>
        )}

        {/* how it was paid (manual mark-paid or Card for gateway charges) */}
        {inv.status === 'paid' && (inv.paymentMethod || inv.paymentNote) && (
          <div style={{ marginTop: 10, background: '#e7f1eb', border: '1px solid #cfe7da', borderRadius: 9, padding: '8px 12px', fontSize: 12, color: '#1f7a4d' }}>
            <b>Paid{inv.paymentMethod ? ` via ${paymentMethodLabel(inv.paymentMethod)}${inv.paymentMethod === 'check' && inv.checkNumber ? ` #${inv.checkNumber}` : ''}` : ''}</b>
            {inv.paymentNote && <div className="print-hide" style={{ marginTop: 2, color: '#3d6852' }}>{inv.paymentNote}</div>}
          </div>
        )}

        {/* refund audit (mig 0087) — full or partial refunds issued via Run */}
        {(inv.refundCents || 0) > 0 && (
          <div className="print-hide" style={{ marginTop: 10, background: '#fdecea', border: '1px solid #f3b7b0', borderRadius: 9, padding: '8px 12px', fontSize: 12, color: '#9a2c1e' }}>
            <b>↩ Refunded ${(inv.refundCents / 100).toFixed(2)}</b>
            {inv.refundAt ? ` on ${new Date(inv.refundAt).toLocaleDateString()}` : ''}{inv.refundBy ? ` by ${inv.refundBy}` : ''}
            {(Math.round(inv.total * 100) + Math.round((inv.surchargeAmount || 0) * 100)) > inv.refundCents ? ' (partial)' : ' (full — invoice reopens when Run confirms)'}
            {inv.refundReason ? <div style={{ marginTop: 2 }}>{inv.refundReason}</div> : null}
          </div>
        )}

        {/* archived: voided but kept as history */}
        {inv.archivedAt && (
          <div className="print-hide" style={{ marginTop: 10, background: '#fbf6e7', border: '1px solid #e8d79a', borderRadius: 9, padding: '8px 12px', fontSize: 12, color: '#6d5711' }}>
            <b>🗄 Archived</b>{inv.archivedBy ? ` by ${inv.archivedBy}` : ''} on {fmtDate(String(inv.archivedAt).slice(0, 10))} — voided and kept for history.
          </div>
        )}

        {/* flagged incorrect — held from the billing run + customer portal */}
        {inv.needsReview && (
          <div className="print-hide" style={{ marginTop: 10, background: '#fdecea', border: '1px solid #f3b7b0', borderRadius: 9, padding: '8px 12px', fontSize: 12, color: '#9a2c1e' }}>
            <b>🚩 Flagged incorrect — needs review</b>
            {inv.reviewMarkedBy ? ` by ${inv.reviewMarkedBy}` : ''}{inv.reviewMarkedAt ? ` on ${fmtDate(String(inv.reviewMarkedAt).slice(0, 10))}` : ''}
            . Held from the billing run and the customer portal until cleared.
            {inv.reviewNote ? <div style={{ marginTop: 2 }}>{inv.reviewNote}</div> : null}
          </div>
        )}

        {/* credit status: a flagged mistake on a paid invoice → admin issues a
            credit that shows on the customer's portal and applies to their
            next invoice */}
        {inv.creditStatus === 'needed' && (
          <div className="print-hide" style={{ marginTop: 10, background: '#fdf3ec', border: '1px solid #ecc89a', borderRadius: 9, padding: '8px 12px', fontSize: 12, color: '#8a6320' }}>
            <b>Credit or Refund needed</b> — {(inv.items || []).filter((it) => it.mistake).length} line(s) flagged as a mistake. Use “Mark as credit” below to issue a credit the customer sees on their portal.
          </div>
        )}
        {inv.creditStatus === 'credited' && (
          <div style={{ marginTop: 10, background: '#e7f1eb', border: '1px solid #cfe7da', borderRadius: 9, padding: '8px 12px', fontSize: 12, color: '#1f7a4d' }}>
            <b>Credit issued</b> — the customer has a credit on their portal, applied to their next invoice.
          </div>
        )}

        {/* last card attempt declined — the "why" recorded by payments/webhook */}
        {inv.status !== 'paid' && inv.status !== 'void' && inv.declineNote && (
          <div className="print-hide" style={{ marginTop: 10, background: '#fdecea', border: '1px solid #f3b7b0', borderRadius: 9, padding: '8px 12px', fontSize: 12, color: '#9a2c1e' }}>
            <b>Card declined{inv.declinedAt ? ` ${new Date(inv.declinedAt).toLocaleDateString()}` : ''}{inv.declineCode ? ` (code ${inv.declineCode})` : ''}</b>
            <div style={{ marginTop: 2 }}>{inv.declineNote}</div>
          </div>
        )}

        {/* manually attached items not tied to a line's stop: images in a grid,
            other files (PDFs, receipts…) as download chips */}
        {loosePhotos.length > 0 && (
          <div style={{ marginTop: 14 }}>
            <div style={{ fontFamily: MONO, fontSize: 10, letterSpacing: '.08em', color: '#9aa69e', margin: '10px 0 8px' }}>ATTACHED TO THIS INVOICE ({loosePhotos.length})</div>
            {(() => {
              const imgs = loosePhotos.filter((p) => /\.(jpe?g|png|gif|webp)$/i.test(p.path || ''))
              const files = loosePhotos.filter((p) => !/\.(jpe?g|png|gif|webp)$/i.test(p.path || ''))
              return (
                <>
                  {imgs.length > 0 && (
                    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4, 1fr)', gap: 7, marginBottom: files.length ? 8 : 0 }}>
                      {imgs.map((p) => (
                        <a key={p.id} href={p.url} target="_blank" rel="noreferrer" title={[p.taken_on ? fmtDate(p.taken_on) : null, p.note].filter(Boolean).join(' — ')}>
                          <img src={p.url} alt="Attached" style={{ width: '100%', aspectRatio: '1', objectFit: 'cover', borderRadius: 8, border: '1px solid #e6eae6', display: 'block' }} />
                        </a>
                      ))}
                    </div>
                  )}
                  {files.length > 0 && (
                    <div style={{ display: 'flex', gap: 7, flexWrap: 'wrap' }}>
                      {files.map((p) => (
                        <a key={p.id} href={p.url} target="_blank" rel="noreferrer" style={{ display: 'inline-flex', alignItems: 'center', gap: 6, border: '1px solid #e6eae6', background: '#fff', borderRadius: 8, padding: '8px 11px', fontSize: 12.5, fontWeight: 600, color: '#1a2420', textDecoration: 'none', maxWidth: 260 }}>
                          📎 <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{p.note || (p.path || '').split('/').pop()}</span>
                        </a>
                      ))}
                    </div>
                  )}
                </>
              )
            })()}
          </div>
        )}
      </div>

      {(inv.notes || company.invoice_terms) && (
        <div style={{ padding: '4px 22px 14px' }}>
          {inv.notes && (
            <>
              <div style={{ fontFamily: MONO, fontSize: 10, letterSpacing: '.08em', color: '#9aa69e', margin: '10px 0 5px' }}>NOTES</div>
              <RichText text={inv.notes} style={{ fontSize: 12.5, color: '#5d6b63' }} />
            </>
          )}
          {company.invoice_terms && (
            <>
              <div style={{ fontFamily: MONO, fontSize: 10, letterSpacing: '.08em', color: '#9aa69e', margin: '12px 0 5px' }}>TERMS &amp; CONDITIONS</div>
              <RichText text={company.invoice_terms} style={{ fontSize: 11.5, color: '#7c8a82' }} />
            </>
          )}
        </div>
      )}

      {/* pay link */}
      {inv.paymentUrl && (
        <div className="print-hide" style={{ margin: '0 22px 14px', display: 'flex', gap: 8, alignItems: 'center', background: '#eef7f1', border: '1px solid #cfe7da', borderRadius: 10, padding: '10px 12px' }}>
          <div style={{ flex: 1, minWidth: 0 }}>
            <div style={{ fontSize: 11.5, color: '#1f7a4d', fontWeight: 600 }}>Payment link</div>
            <input readOnly value={inv.paymentUrl} onFocus={(e) => e.target.select()} style={{ width: '100%', border: '1px solid #cfe7da', background: '#fff', borderRadius: 7, padding: '6px 9px', fontSize: 11.5, marginTop: 5, boxSizing: 'border-box' }} />
          </div>
          <a href={inv.paymentUrl} target="_blank" rel="noreferrer" style={{ flex: 'none', background: '#1f7a4d', color: '#fff', borderRadius: 8, padding: '9px 13px', fontSize: 12.5, fontWeight: 600, textDecoration: 'none' }}>Open</a>
        </div>
      )}

      {/* scheduled sends */}
      {pendingSends.length > 0 && (
        <div className="print-hide" style={{ margin: '0 22px 10px', display: 'flex', flexDirection: 'column', gap: 6 }}>
          {pendingSends.map((s) => (
            <div key={s.id} style={{ display: 'flex', alignItems: 'center', gap: 8, background: '#f5f0e4', border: '1px solid #e7dcc2', borderRadius: 10, padding: '8px 12px', fontSize: 12.5 }}>
              <span>🗓</span>
              <div style={{ flex: 1, color: '#8a6320' }}>
                Scheduled for <b>{new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }).format(new Date(s.send_at))} ET</b> · {s.channel === 'both' ? 'text + email' : s.channel === 'sms' ? 'text' : 'email'}
              </div>
              <button onClick={() => onCancelSend(s.id)} disabled={busy} style={{ background: 'none', border: 'none', color: '#c0492f', fontSize: 12, fontWeight: 600, cursor: 'pointer' }}>Cancel</button>
            </div>
          ))}
        </div>
      )}

      {/* actions */}
      <div className="print-hide" style={{ display: 'flex', gap: 9, padding: '14px 22px', borderTop: '1px solid #f0f2ef', flexWrap: 'wrap' }}>
        {(inv.status === 'draft' || inv.status === 'sent') && !inv.archivedAt && <button onClick={onEdit} disabled={busy} title={inv.status === 'sent' ? 'Edit and re-save — the customer’s pay link and any future re-send show the updated version' : undefined} style={ghostBtn}>Edit</button>}
        {inv.status === 'draft' && inv.items.length > 0 && <button onClick={onMerge} disabled={busy} title="Fold this draft's lines into another draft (or a new one) and void it — e.g. two drafts built up for the same client" style={{ background: '#fff', border: '1px solid #cfe0d5', color: '#1f7a4d', borderRadius: 9, padding: '10px 15px', fontSize: 13, fontWeight: 600, cursor: 'pointer', opacity: busy ? 0.6 : 1 }}>⇲ Merge into…</button>}
        <button onClick={() => printInvoiceDoc(inv.number)} disabled={busy} title="Open the print dialog (paper or 'Save as PDF')" style={{ background: '#fff', border: '1px solid #cfe0d5', color: '#1f7a4d', borderRadius: 9, padding: '10px 15px', fontSize: 13, fontWeight: 600, cursor: 'pointer', opacity: busy ? 0.6 : 1 }}>🖨 Print</button>
        <button onClick={onDownloadPdf} disabled={busy} title="Download this invoice as a PDF file — no print dialog" style={{ background: '#fff', border: '1px solid #cfe0d5', color: '#1f7a4d', borderRadius: 9, padding: '10px 15px', fontSize: 13, fontWeight: 600, cursor: 'pointer', opacity: busy ? 0.6 : 1 }}>{busy ? 'Building…' : '⬇ Download PDF'}</button>
        {inv.status !== 'paid' && paymentsOk && (
          <SendMenu
            busy={busy}
            hasPhone={!!inv.customerPhone}
            hasEmail={!!inv.customerEmail}
            onSms={onSendSms}
            onEmail={onSendEmail}
            onBoth={onSendBoth}
          />
        )}
        {inv.status !== 'paid' && inv.status !== 'void' && (
          <button onClick={onSchedule} disabled={busy} style={{ background: '#fff', border: '1px solid #cfe0d5', color: '#1f7a4d', borderRadius: 9, padding: '10px 15px', fontSize: 13, fontWeight: 600, cursor: 'pointer', opacity: busy ? 0.6 : 1 }}>🗓 Send in the future…</button>
        )}
        {inv.status !== 'paid' && inv.status !== 'void' && onTakePayment && (
          <button onClick={onTakePayment} disabled={busy} style={{ background: '#fff', border: '1px solid #cfe0d5', color: '#1f7a4d', borderRadius: 9, padding: '10px 15px', fontSize: 13, fontWeight: 600, cursor: 'pointer', opacity: busy ? 0.6 : 1 }}>💳 Take payment</button>
        )}
        {inv.status !== 'paid' && <button onClick={onMarkPaid} disabled={busy} style={{ background: '#1f7a4d', color: '#fff', border: 'none', borderRadius: 9, padding: '10px 15px', fontSize: 13, fontWeight: 600, cursor: 'pointer', opacity: busy ? 0.6 : 1 }}>Mark paid</button>}
        {inv.status === 'paid' && inv.creditStatus === 'needed' && (
          <>
            <button onClick={onMarkCredit} disabled={busy} title="Issue a credit for the flagged lines — it appears on the customer's portal and is applied to their next invoice" style={{ background: '#fff', border: '1px solid #ecc89a', color: '#8a6320', borderRadius: 9, padding: '10px 15px', fontSize: 13, fontWeight: 600, cursor: 'pointer', opacity: busy ? 0.6 : 1 }}>🧾 Mark as credit</button>
            <button onClick={onUndoCredit} disabled={busy} title="The flagged lines were actually correct — clear the marking" style={{ background: '#fff', border: '1px solid #dde2dd', color: '#5d6b63', borderRadius: 9, padding: '10px 15px', fontSize: 13, fontWeight: 600, cursor: 'pointer', opacity: busy ? 0.6 : 1 }}>↩ Undo</button>
          </>
        )}
        {inv.status === 'paid' && onRefund && (inv.refundCents || 0) < Math.round(inv.total * 100) + Math.round((inv.surchargeAmount || 0) * 100) && (
          <button onClick={onRefund} disabled={busy} title="Void or refund this card charge through Run — full amount, or a partial amount. The processing fee Valet Waste paid is not returned." style={{ background: '#fff', border: '1px solid #f0c9c2', color: '#c0492f', borderRadius: 9, padding: '10px 15px', fontSize: 13, fontWeight: 600, cursor: 'pointer', opacity: busy ? 0.6 : 1 }}>↩ Refund</button>
        )}
        {inv.status === 'draft' && onApplyCredit && (
          <button onClick={onApplyCredit} disabled={busy} title="Apply the customer's open credit balance as a line item on this draft" style={{ background: '#fff', border: '1px solid #cfe0d5', color: '#1f7a4d', borderRadius: 9, padding: '10px 15px', fontSize: 13, fontWeight: 600, cursor: 'pointer', opacity: busy ? 0.6 : 1 }}>🧾 Apply credit ({money(openCredit)})</button>
        )}
        <button onClick={onAddPhotos} disabled={busy} title="Attach photos or files (PDFs, receipts, contracts…) to this invoice — with or without a service visit. Attachments go out with the email / pay page." style={{ background: '#fff', border: '1px solid #dde2dd', color: '#1a2420', borderRadius: 9, padding: '10px 14px', fontSize: 13, fontWeight: 600, cursor: 'pointer' }}>📎 Photos & files</button>
        {inv.needsReview
          ? <button onClick={onToggleReview} disabled={busy} title="The invoice checks out — clear the flag and put it back into the billing run and portal" style={{ background: '#fff', border: '1px solid #cfe7da', color: '#1f7a4d', borderRadius: 9, padding: '10px 14px', fontSize: 13, fontWeight: 600, cursor: 'pointer', opacity: busy ? 0.6 : 1 }}>✓ Reviewed — clear flag</button>
          : <button onClick={onToggleReview} disabled={busy} title="Mark this invoice as incorrect — it is held from the billing run and the customer portal until someone clears it" style={{ background: '#fff', border: '1px solid #f0c9c2', color: '#c0492f', borderRadius: 9, padding: '10px 14px', fontSize: 13, fontWeight: 600, cursor: 'pointer', opacity: busy ? 0.6 : 1 }}>🚩 Incorrect — needs review</button>}
        {!inv.archivedAt && (
          <button onClick={onArchive} disabled={busy} title="Void this invoice AND keep it as history — for mistakes that were sent. It leaves the daily boards but stays findable under 🗄 Archived." style={{ background: '#fff', border: '1px solid #e3d6a8', color: '#8a6d1e', borderRadius: 9, padding: '10px 14px', fontSize: 13, fontWeight: 600, cursor: 'pointer', opacity: busy ? 0.6 : 1 }}>🗄 Archive</button>
        )}
        <div style={{ flex: 1 }} />
        <button onClick={onDelete} disabled={busy} style={{ background: '#fff', border: '1px solid #f0c9c2', color: '#c0492f', borderRadius: 9, padding: '10px 14px', fontSize: 13, fontWeight: 600, cursor: 'pointer' }}>Delete</button>
      </div>
    </div>
  )
}

// "Send ▾" split button: paper-plane Send with a dropdown for SMS / email /
// both. Closes on outside click or Esc.
function SendMenu({ busy, hasPhone, hasEmail, onSms, onEmail, onBoth }) {
  const [open, setOpen] = useState(false)
  const ref = useRef(null)
  useEffect(() => {
    if (!open) return
    function onDoc(e) { if (ref.current && !ref.current.contains(e.target)) setOpen(false) }
    function onKey(e) { if (e.key === 'Escape') setOpen(false) }
    document.addEventListener('mousedown', onDoc)
    document.addEventListener('keydown', onKey)
    return () => { document.removeEventListener('mousedown', onDoc); document.removeEventListener('keydown', onKey) }
  }, [open])

  const item = (label, icon, enabled, onClick, hint) => (
    <button
      key={label}
      disabled={!enabled || busy}
      title={enabled ? '' : hint}
      onClick={() => { setOpen(false); onClick() }}
      style={{ display: 'flex', alignItems: 'center', gap: 8, width: '100%', background: 'none', border: 'none', textAlign: 'left', padding: '9px 12px', fontSize: 13, fontWeight: 600, color: enabled ? '#1a2420' : '#b6c0ba', cursor: enabled && !busy ? 'pointer' : 'not-allowed' }}
    >
      <span style={{ width: 18, textAlign: 'center' }}>{icon}</span>{label}
    </button>
  )

  return (
    <div ref={ref} style={{ position: 'relative', flex: 'none' }}>
      <button onClick={() => setOpen((o) => !o)} disabled={busy} style={{ background: '#1f7a4d', color: '#fff', border: 'none', borderRadius: 9, padding: '10px 15px', fontSize: 13, fontWeight: 600, cursor: 'pointer', opacity: busy ? 0.6 : 1, display: 'flex', alignItems: 'center', gap: 6 }}>
        <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M2.01 21 23 12 2.01 3 2 10l15 2-15 2z" /></svg>
        {busy ? 'Working…' : 'Send'} <span style={{ fontSize: 10, opacity: 0.85 }}>▾</span>
      </button>
      {open && (
        /* Opens UPWARD: the Send button sits at the bottom of the invoice
           document, whose wrapper has overflow:hidden for rounded corners —
           a downward dropdown gets clipped by the invoice's bottom edge. */
        <div style={{ position: 'absolute', bottom: 'calc(100% + 6px)', left: 0, zIndex: 30, minWidth: 190, background: '#fff', border: '1px solid #e0e7e2', borderRadius: 10, boxShadow: '0 8px 24px rgba(26,36,32,.12)', padding: 5, display: 'flex', flexDirection: 'column' }}>
          {item('Send SMS', '📱', hasPhone, onSms, 'No phone number on file for this customer')}
          {item('Send Email', '✉️', hasEmail, onEmail, 'No email on file for this customer')}
          {item('Send Both', '📲', hasPhone && hasEmail, onBoth, 'Needs both a phone number and an email on file')}
        </div>
      )}
    </div>
  )
}

// Searchable customer picker used in the invoice form. Type to filter; the
// "+ Add new client…" row stays pinned at the top.
function CustomerSelect({ customers, value, onChange, onAddNew, disabled }) {
  const selected = customers.find((c) => c.id === value) || null
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const boxRef = useRef(null)

  useEffect(() => {
    function onDoc(e) { if (boxRef.current && !boxRef.current.contains(e.target)) setOpen(false) }
    document.addEventListener('mousedown', onDoc)
    return () => document.removeEventListener('mousedown', onDoc)
  }, [])

  if (disabled) {
    return <input value={selected?.name || ''} readOnly style={{ ...inp, background: '#f3f5f2', color: '#5d6b63' }} />
  }

  const q = query.trim().toLowerCase()
  const qDigits = q.replace(/\D/g, '')
  const filtered = q ? customers.filter((c) => {
    const hay = `${c.name || ''} ${c.contactName || ''} ${c.contactPhone || ''} ${c.phone || ''} ${c.email || ''}`.toLowerCase()
    if (hay.includes(q)) return true
    if (qDigits.length >= 7 && hay.replace(/\D/g, '').includes(qDigits)) return true
    return false
  }) : customers
  // Typed a name nobody in the system matches → offer to add them. Exact
  // (case-insensitive) matches mean they're already in the system.
  const exact = q && customers.some((c) => (c.name || '').toLowerCase() === q)
  const typed = query.trim()

  return (
    <div ref={boxRef} style={{ position: 'relative' }}>
      <input
        value={open ? query : (selected?.name || '')}
        onChange={(e) => { setQuery(e.target.value); setOpen(true) }}
        onFocus={() => { setOpen(true); setQuery('') }}
        placeholder={selected ? selected.name : 'Search or type a new name…'}
        style={inp}
      />
      {open && (
        <div style={{ position: 'absolute', top: '100%', left: 0, right: 0, marginTop: 4, background: '#fff', border: '1px solid #dde2dd', borderRadius: 9, boxShadow: '0 12px 32px rgba(0,0,0,.14)', zIndex: 20, maxHeight: 240, overflowY: 'auto', padding: 4 }}>
          {typed && !exact && (
            <div
              onMouseDown={(e) => { e.preventDefault(); setOpen(false); setQuery(''); onAddNew(typed) }}
              style={{ padding: '8px 10px', borderRadius: 7, cursor: 'pointer', fontSize: 13, fontWeight: 600, color: '#1f7a4d', background: '#f3faf5' }}
            >
              {filtered.length ? 'Not them? ' : ''}Add “{typed}” as a new client…
            </div>
          )}
          <div
            onMouseDown={(e) => { e.preventDefault(); setOpen(false); setQuery(''); onAddNew('') }}
            style={{ padding: '8px 10px', borderRadius: 7, cursor: 'pointer', fontSize: 12.5, fontWeight: 600, color: '#5d6b63' }}
          >+ Add a different new client…</div>
          {filtered.length === 0 && <div style={{ padding: '8px 10px', fontSize: 12.5, color: '#9aa69e' }}>No clients match — add them above.</div>}
          {filtered.map((c) => (
            <div
              key={c.id}
              onMouseDown={(e) => { e.preventDefault(); onChange(c.id); setQuery(''); setOpen(false) }}
              style={{ padding: '8px 10px', borderRadius: 7, cursor: 'pointer', fontSize: 13, background: c.id === value ? '#f3faf5' : 'transparent' }}
            >{c.name}</div>
          ))}
        </div>
      )}
    </div>
  )
}

function SummaryCard({ label, value, sub, accent, onClick, active }) {
  const clickable = !!onClick
  return (
    <div
      onClick={onClick}
      title={clickable ? 'Click to filter the list' : undefined}
      style={{
        background: active ? '#f3faf5' : '#fff',
        border: `1px solid ${active ? '#1f7a4d' : '#e6eae6'}`,
        borderRadius: 12, padding: '12px 16px', minWidth: 150,
        cursor: clickable ? 'pointer' : 'default',
        boxShadow: active ? '0 0 0 1px #1f7a4d inset' : 'none',
      }}>
      <div style={{ fontSize: 11, color: '#7c8a82' }}>{label}</div>
      <div style={{ fontFamily: MONO, fontSize: 21, fontWeight: 600, color: accent, marginTop: 2 }}>{value}</div>
      <div style={{ fontSize: 10.5, color: '#9aa69e' }}>{sub}</div>
    </div>
  )
}
function TotalRow({ label, value, bold }) {
  return (
    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '2px 0' }}>
      <span style={{ fontSize: bold ? 13.5 : 12.5, color: bold ? '#15281d' : '#7c8a82', fontWeight: bold ? 700 : 400 }}>{label}</span>
      <span style={{ fontFamily: MONO, fontSize: bold ? 15 : 13, fontWeight: bold ? 700 : 500 }}>{value}</span>
    </div>
  )
}
function Field({ label, children }) {
  return (
    <label style={{ display: 'block', marginBottom: 11 }}>
      <div style={{ fontSize: 11.5, color: '#5d6b63', marginBottom: 5, fontWeight: 500 }}>{label}</div>
      {children}
    </label>
  )
}

const twoCol = { display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 11 }
const inp = { width: '100%', border: '1px solid #dde2dd', background: '#fff', borderRadius: 9, padding: '9px 11px', fontSize: 15, outline: 'none', boxSizing: 'border-box' }
const empty = { padding: '22px 14px', textAlign: 'center', color: '#9aa69e', fontSize: 12.5 }
const errorBox = { marginBottom: 14, background: '#fdecea', border: '1px solid #f3b7b0', color: '#9a2c1e', borderRadius: 11, padding: '10px 14px', fontSize: 12.5 }
const ghostBtn = { background: '#fff', color: '#5d6b63', border: '1px solid #e6eae6', borderRadius: 9, padding: '10px 14px', fontSize: 13, fontWeight: 600, cursor: 'pointer' }
const overlay = { position: 'fixed', inset: 0, background: 'rgba(15,30,20,.45)', zIndex: 500, display: 'flex', alignItems: 'flex-start', justifyContent: 'center', padding: '5vh 16px', overflowY: 'auto' }
const modal = { maxWidth: '100%', background: '#fff', borderRadius: 14, padding: 22, boxShadow: '0 20px 60px rgba(0,0,0,.25)' }
const cancelBtn = { flex: 'none', background: '#fff', border: '1px solid #dde2dd', color: '#5d6b63', borderRadius: 9, padding: '10px 16px', fontSize: 13, fontWeight: 600, cursor: 'pointer' }
const primaryBtn = { flex: 1, background: '#1f7a4d', color: '#fff', border: 'none', borderRadius: 9, padding: '10px 16px', fontSize: 13, fontWeight: 600, cursor: 'pointer' }

// ---- Take payment modal ------------------------------------------------------
// Staff-side charge: key in the customer's card (Runner.js iframe — the PAN
// never touches our code) or charge their saved card on file in one click.
// Uses the same `payments` fn charge_invoice as the customer pay page, so the
// invoice is marked paid on approval.
function TakePaymentModal({ inv, cfg, onClose, onPaid }) {
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')
  const [runnerErr, setRunnerErr] = useState('') // secure-form load failure — keyed card only; saved-card charge is unaffected
  const [done, setDone] = useState(false)
  const [zip, setZip] = useState('') // keyed card's billing zip — required (surcharge-enabled MID)
  const [runnerReady, setRunnerReady] = useState(false)
  const [formKey, setFormKey] = useState(0) // bump = remount the Runner form
  // With a saved card on file the card form is loaded LAZILY — only if the
  // staff member asks to key a different card. Runner.js comes off Run's CDN
  // (Cloudflare-fronted); some remote networks / VPNs / blockers can't reach
  // it, and that must never block the saved-card charge (which is a purely
  // server-side vault charge and needs nothing from the browser).
  const [wantKeyed, setWantKeyed] = useState(!inv.savedCard)
  const runnerRef = useRef(null)

  useEffect(() => {
    if (!cfg?.public_key || !wantKeyed) return
    let cancelled = false
    setRunnerErr('')
    loadRunner().then((Runner) => {
      if (cancelled) return
      const r = new Runner()
      r.init({
        element: '#run-take-form',
        publicKey: cfg.public_key,
        mid: cfg.mid,
        env: cfg.env === 'uat' ? 'staging' : 'production',
        useExpiry: true,
        useCvv: true,
      })
      runnerRef.current = r
      setRunnerReady(true)
    }).catch((e) => { if (!cancelled) setRunnerErr(e.message || String(e)) })
    return () => { cancelled = true; runnerRef.current = null }
  }, [cfg?.public_key, cfg?.mid, cfg?.env, formKey, wantKeyed])

  // Runner's fields are single-use (a tokenize consumes them even when the
  // charge fails) — remount the container to recover; there's no reset() API.
  function resetCardForm() {
    runnerRef.current = null
    setRunnerReady(false)
    setFormKey((k) => k + 1)
  }

  function finish(res) {
    if (res && res.ok) {
      setDone(true)
      onPaid && onPaid()
    } else if (res && res.declined) {
      resetCardForm()
      setErr(res.resp_text || 'The card was declined — re-enter the card details and try again.')
    } else {
      resetCardForm()
      setErr((res && res.error) || 'Payment could not be completed.')
    }
  }

  async function chargeSaved() {
    if (!window.confirm(`Charge ${inv.customerName}'s saved ${String(inv.savedCard?.brand || 'card').toUpperCase()} ••${inv.savedCard?.last4} for ${money(inv.total)}?`)) return
    setBusy(true)
    setErr('')
    try {
      finish(await chargeInvoice({ invoiceId: inv.id, useSaved: true }))
    } catch (e) { setErr(e.message || String(e)) }
    setBusy(false)
  }

  async function chargeKeyed() {
    if (!runnerRef.current) return
    if (!/^\d{5}(-\d{4})?$/.test(zip.trim())) { setErr('Enter the card\'s 5-digit billing ZIP.'); return }
    setBusy(true)
    setErr('')
    try {
      const t = await tokenizeCard(runnerRef.current)
      const tokErr = tokenizeError(t)
      if (tokErr) {
        console.warn('[take-payment] tokenize error:', tokErr)
        resetCardForm()
        setErr(`The card details couldn't be verified: ${tokErr}. Please re-check the number and try again.`)
        setBusy(false)
        return
      }
      if (!t || (!t.account_token && !t.token)) {
        console.warn('[take-payment] empty tokenize response:', t)
        resetCardForm()
        setErr("Couldn't read the card details — please re-enter them and try again.")
        setBusy(false)
        return
      }
      finish(await chargeInvoice({
        invoiceId: inv.id,
        accountToken: t.account_token || t.token,
        expiration: t.expiry,
        cvn: t.cvn || t.cvv,
        name: inv.customerName,
        zip: zip.trim(),
      }))
    } catch (e) {
      setErr(e.message || String(e))
      resetCardForm()
    }
    setBusy(false)
  }

  return (
    <div onClick={() => !busy && onClose()} style={overlay}>
      <div onClick={(e) => e.stopPropagation()} style={{ ...modal, width: 440 }}>
        {done ? (
          <div style={{ textAlign: 'center', padding: '10px 0' }}>
            <div style={{ fontSize: 30 }}>✓</div>
            <div style={{ fontWeight: 700, fontSize: 16, color: '#1f7a4d', marginTop: 6 }}>Payment received</div>
            <div style={{ fontSize: 13, color: '#5d6b63', marginTop: 6 }}>Invoice {inv.number} is paid — {money(inv.total)}.</div>
            <button onClick={onClose} style={{ ...primaryBtn, flex: 'none', marginTop: 16, padding: '10px 22px' }}>Done</button>
          </div>
        ) : (
          <>
            <div style={{ fontWeight: 700, fontSize: 16 }}>Take payment</div>
            <div style={{ fontSize: 12.5, color: '#7c8a82', marginTop: 3, marginBottom: 14 }}>
              Invoice {inv.number} · {inv.customerName} · <b style={{ color: '#1a2420' }}>{money(inv.total)}</b>
            </div>
            {err && <div style={{ ...errorBox, marginBottom: 12 }}>{err}</div>}

            {/* the gateway adds the 3% credit-card surcharge on top of the
                invoice total — show what the client's card will actually see */}
            {(() => {
              const chargeTotal = Math.round(Number(inv.total || 0) * 103) / 100
              return (
                <>
            {inv.savedCard && (
              <>
                <button onClick={chargeSaved} disabled={busy} style={{ ...primaryBtn, width: '100%', padding: '12px 16px', opacity: busy ? 0.6 : 1 }}>
                  {busy ? 'Working…' : `Charge saved ${String(inv.savedCard.brand).toUpperCase()} ••${inv.savedCard.last4} — ${money(chargeTotal)}`}
                </button>
                {inv.savedCard.noSurcharge && (
                  <div style={{ background: '#fdf6ec', border: '1px solid #f0dcb0', color: '#8a6320', borderRadius: 9, padding: '8px 11px', fontSize: 12, marginTop: 8 }}>
                    American Express doesn't support surcharges on this account — this charge will be blocked. Send the invoice instead, or enter a different card.
                  </div>
                )}
                {!wantKeyed && (
                  <div style={{ textAlign: 'center', marginTop: 12 }}>
                    <button onClick={() => setWantKeyed(true)} disabled={busy} style={{ background: 'none', border: 'none', color: '#5d6b63', fontSize: 12.5, fontWeight: 600, cursor: 'pointer', textDecoration: 'underline' }}>
                      or enter a different card
                    </button>
                  </div>
                )}
              </>
            )}

            {/* Runner.js owns #run-take-form's children — keep React out of it
                (rendering inside breaks reconciliation → removeChild crash).
                With a saved card the form mounts only on demand: Runner.js
                loads from Run's CDN, which some remote networks can't reach,
                and that must never block the saved-card charge. */}
            {wantKeyed && (
              <>
            <div key={formKey} id="run-take-form" style={{ minHeight: 64, marginBottom: 6 }} />
            {!runnerReady && !runnerErr && <div style={{ color: '#9aa69e', fontSize: 12.5, padding: '0 2px 8px' }}>Loading secure card form…</div>}
            {runnerErr && (
              <div style={{ background: '#fdf6ec', border: '1px solid #f0dcb0', color: '#8a6320', borderRadius: 9, padding: '8px 11px', fontSize: 12, marginBottom: 8 }}>
                Card form unavailable — {inv.savedCard ? 'use the saved card above, or ' : ''}try again in a moment. ({runnerErr})
              </div>
            )}
            <Field label="Billing ZIP (required — the card's own zip)">
              <input value={zip} onChange={(e) => setZip(e.target.value)} inputMode="numeric" maxLength={10} placeholder="e.g. 32082" style={inp} />
            </Field>
            <div style={{ display: 'flex', gap: 9, marginTop: 10 }}>
              <button onClick={onClose} disabled={busy} style={cancelBtn}>Cancel</button>
              <button onClick={chargeKeyed} disabled={busy || !runnerReady} style={{ ...primaryBtn, opacity: (busy || !runnerReady) ? 0.6 : 1 }}>
                {busy ? 'Processing…' : `Charge ${money(chargeTotal)}`}
              </button>
            </div>
            <div style={{ fontSize: 11, color: '#9aa69e', marginTop: 10 }}>
              Card details are entered in a secure Run Payments field — they never touch this app's code or database.
              Amounts include the 3% credit card surcharge the client pays (debit cards pay {money(inv.total)} — never surcharged).
            </div>
              </>
            )}
                </>
              )
            })()}
          </>
        )}
      </div>
    </div>
  )
}

// ---- Bill-to override modal ---------------------------------------------------
// Change the name / email / phone shown ON the invoice document (emailed
// invoice, pay page, PDF) — e.g. a property manager's end client for
// insurance. Works on any status, including sent and paid: the invoice stays
// assigned to the real customer, and sends/reminders/autopay are untouched.
function BillToModal({ inv, onClose, onSaved }) {
  const [name, setName] = useState(inv.billToName || '')
  const [email, setEmail] = useState(inv.billToEmail || '')
  const [phone, setPhone] = useState(inv.billToPhone || '')
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState(null)

  async function save(e) {
    e.preventDefault()
    setBusy(true)
    setErr(null)
    try {
      await updateBillTo(inv.id, inv.number, { name, email, phone })
      onSaved((name || '').trim())
    } catch (e2) {
      setErr(e2.message || String(e2))
      setBusy(false)
    }
  }

  return (
    <div onClick={() => !busy && onClose()} style={overlay}>
      <form onClick={(e) => e.stopPropagation()} onSubmit={save} style={{ ...modal, width: 460 }}>
        <div style={{ fontWeight: 700, fontSize: 16 }}>Name on invoice</div>
        <div style={{ fontSize: 12.5, color: '#7c8a82', marginTop: 3, marginBottom: 14 }}>
          Invoice {inv.number} · assigned to <b style={{ color: '#1a2420' }}>{inv.customerName || 'the client'}</b>. Leave everything blank to show their own info again.
        </div>
        {err && <div style={{ ...errorBox, marginBottom: 12 }}>{err}</div>}
        <Field label="Name shown on the invoice">
          <input value={name} onChange={(e) => setName(e.target.value)} style={inp} placeholder={inv.customerName || 'e.g. the end client’s name'} autoFocus />
        </Field>
        <div style={twoCol}>
          <Field label="Email shown (optional)"><input value={email} onChange={(e) => setEmail(e.target.value)} style={inp} placeholder={inv.customerEmail || '—'} /></Field>
          <Field label="Phone shown (optional)"><input value={phone} onChange={(e) => setPhone(e.target.value)} style={inp} placeholder={inv.customerPhone || '—'} /></Field>
        </div>
        <div style={{ background: '#f7f9f7', border: '1px solid #e6eae6', borderRadius: 10, padding: '9px 12px', fontSize: 11.5, color: '#7c8a82', marginTop: 4, marginBottom: 14 }}>
          Display only — the emailed invoice, pay page and PDF will show this name. The invoice itself, payment links, texts and reminders stay on {inv.customerName || 'the client'}’s record.
        </div>
        <div style={{ display: 'flex', gap: 9 }}>
          <button type="button" onClick={onClose} disabled={busy} style={cancelBtn}>Cancel</button>
          <button type="submit" disabled={busy} style={{ ...primaryBtn, opacity: busy ? 0.6 : 1 }}>{busy ? 'Saving…' : 'Save'}</button>
        </div>
      </form>
    </div>
  )
}

// Manually attach proof-of-service photos for PAST services: the client's
// service history (date · service · address) with whatever photos already
// exist, plus an upload control per visit. Uploaded photos ride the invoice
// (inside the matching line item when one bills that stop, otherwise in the
// attached-photos grid) and go out with the email / pay page.
function AddPhotosModal({ invoice, onClose, onDone }) {
  const [events, setEvents] = useState(null) // null = loading
  const [stopPics, setStopPics] = useState({}) // stopId -> [photo] (photos on file at the stop)
  const [attached, setAttached] = useState([]) // invoice_photos rows for THIS invoice
  const [busyKey, setBusyKey] = useState(null)
  const [err, setErr] = useState(null)
  const [invNote, setInvNote] = useState('')
  const [invDate, setInvDate] = useState('')

  const isImg = (p) => /\.(jpe?g|png|gif|webp)$/i.test(p.path || '')
  const invLevel = attached.filter((p) => !p.stop_id)

  async function reload() {
    try {
      const [evs, atts] = await Promise.all([
        loadClientServiceHistory(invoice.customerId),
        loadInvoicePhotos(invoice.id),
      ])
      setEvents(evs)
      setAttached(atts)
      if (evs.length) {
        loadStopPhotos(evs.map((e) => e.stopId)).then(setStopPics).catch(() => {})
      }
    } catch (e) {
      setEvents([])
      setErr(e.message || String(e))
    }
  }
  useEffect(() => { reload() }, [invoice.id])

  async function addFiles(ev, stopId, takenOn, note = null) {
    const files = Array.from(ev.target.files || [])
    ev.target.value = ''
    if (!files.length) return
    setBusyKey(String(stopId))
    setErr(null)
    try {
      const who = await currentActorName().catch(() => null)
      for (const f of files) {
        await uploadInvoicePhoto(invoice.id, f, { stopId, takenOn, note, createdBy: who })
      }
      setAttached(await loadInvoicePhotos(invoice.id))
      onDone && onDone()
    } catch (e) {
      setErr(e.message || String(e))
    } finally {
      setBusyKey(null)
    }
  }

  async function removeAttached(p) {
    setErr(null)
    try {
      await deleteInvoicePhoto(p)
      setAttached(await loadInvoicePhotos(invoice.id))
      onDone && onDone()
    } catch (e) {
      setErr(e.message || String(e))
    }
  }

  // Pull a driver-captured photo onto this invoice (references the existing
  // storage object — the original stays on the stop's record untouched).
  async function attachOnFile(p, stopId, date) {
    setBusyKey(`file-${p.id}`)
    setErr(null)
    try {
      const who = await currentActorName().catch(() => null)
      await attachExistingPhoto(invoice.id, { stopId, path: p.path, takenOn: date, createdBy: who })
      setAttached(await loadInvoicePhotos(invoice.id))
      onDone && onDone()
    } catch (e) {
      setErr(e.message || String(e))
    } finally {
      setBusyKey(null)
    }
  }

  const attachedFor = (stopId) => attached.filter((p) => p.stop_id === stopId)

  return (
    <div onClick={() => !busyKey && onClose()} style={overlay}>
      <div onClick={(e) => e.stopPropagation()} style={{ ...modal, width: 600, maxHeight: '86vh', display: 'flex', flexDirection: 'column' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 4 }}>
          <div style={{ fontWeight: 700, fontSize: 16, flex: 1 }}>Add photos & attachments — {invoice.number}</div>
          <div onClick={() => !busyKey && onClose()} style={{ cursor: 'pointer', color: '#7c8a82', fontSize: 18 }}>✕</div>
        </div>
        <div style={{ fontSize: 12.5, color: '#7c8a82', marginBottom: 14 }}>
          {invoice.customerName} — attach files straight to the invoice (any file type), or pick the visit photos belong to. Everything attached goes out with the email / pay page.
        </div>
        {err && <div style={{ background: '#fdecea', border: '1px solid #f3b7b0', color: '#9a2c1e', borderRadius: 9, padding: '8px 12px', fontSize: 12.5, marginBottom: 10 }}>{err}</div>}

        {/* Invoice-level attachments — no visit required (one-time invoices,
            contracts, receipts, before/after photos…). */}
        <div style={{ border: '1px solid #cfe7da', background: '#f7fbf8', borderRadius: 11, padding: '10px 12px', marginBottom: 10 }}>
          <div style={{ fontSize: 13, fontWeight: 700 }}>On this invoice — no visit needed</div>
          <div style={{ display: 'flex', gap: 7, flexWrap: 'wrap', alignItems: 'center', margin: '8px 0' }}>
            <input value={invNote} onChange={(e) => setInvNote(e.target.value)} placeholder="Label / note (e.g. Contract, Gate receipt)" style={{ ...inp, flex: '1 1 170px', fontSize: 12.5 }} />
            <input type="date" value={invDate} onChange={(e) => setInvDate(e.target.value)} style={{ ...inp, fontSize: 12.5 }} title="Date shown with the file (optional)" />
            <label title="Attach a photo or file to the invoice" style={{ display: 'inline-flex', alignItems: 'center', gap: 6, background: '#1f7a4d', color: '#fff', borderRadius: 8, padding: '7px 12px', fontSize: 12, fontWeight: 600, cursor: busyKey ? 'wait' : 'pointer', opacity: busyKey === 'null' ? 0.6 : 1 }}>
              {busyKey === 'null' ? 'Adding…' : '＋ Upload'}
              <input type="file" multiple accept="image/*,.pdf,.doc,.docx,.xls,.xlsx,.csv,.txt" style={{ display: 'none' }} onChange={(ev) => addFiles(ev, null, invDate || null, invNote.trim() || null)} />
            </label>
          </div>
          {invLevel.length > 0 && (
            <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginTop: 4, alignItems: 'center' }}>
              {invLevel.map((p) => (
                <div key={p.id} style={{ position: 'relative' }}>
                  {isImg(p) ? (
                    <a href={p.url} target="_blank" rel="noreferrer" title={p.note || 'Attached photo'}>
                      <img src={p.url} alt="Attached" style={{ width: 54, height: 54, objectFit: 'cover', borderRadius: 7, border: '1px solid #cfe7da', display: 'block' }} />
                    </a>
                  ) : (
                    <a href={p.url} target="_blank" rel="noreferrer" title={p.note || 'Attached file'} style={{ display: 'inline-flex', alignItems: 'center', gap: 6, border: '1px solid #cfe7da', background: '#fff', borderRadius: 8, padding: '8px 10px', fontSize: 12, fontWeight: 600, color: '#1a2420', textDecoration: 'none', maxWidth: 220 }}>
                      📎 <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{p.note || (p.path || '').split('/').pop()}</span>
                    </a>
                  )}
                  <button onClick={() => removeAttached(p)} title="Remove from this invoice" style={{ position: 'absolute', top: -6, right: -6, width: 17, height: 17, borderRadius: '50%', background: '#c0492f', color: '#fff', border: '2px solid #fff', fontSize: 9, lineHeight: 1, cursor: 'pointer', padding: 0 }}>×</button>
                </div>
              ))}
            </div>
          )}
        </div>

        <div style={{ flex: 1, overflowY: 'auto', margin: '0 -8px', padding: '0 8px' }}>
          {events === null ? (
            <div style={{ padding: 24, textAlign: 'center', color: '#9aa69e', fontSize: 13 }}>Loading service history…</div>
          ) : events.length === 0 ? (
            <div style={{ padding: 24, textAlign: 'center', color: '#9aa69e', fontSize: 13 }}>No service history for this client — attach files to the invoice directly in the section above.</div>
          ) : events.map((e) => {
            const mine = attachedFor(e.stopId)
            const onFile = stopPics[e.stopId] || []
            return (
              <div key={e.stopId} style={{ border: '1px solid #e6eae6', borderRadius: 11, padding: '10px 12px', marginBottom: 9 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 9 }}>
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div style={{ fontSize: 13, fontWeight: 700 }}>{fmtDate(e.date)}{e.route ? <span style={{ fontFamily: MONO, fontSize: 10.5, color: '#7c8a82', fontWeight: 600, marginLeft: 7 }}>Route {e.route}</span> : null}</div>
                    <div style={{ fontSize: 11.5, color: '#7c8a82', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{[e.service, e.address].filter(Boolean).join(' · ') || '—'}</div>
                  </div>
                  <label title="Attach photos from this visit to the invoice" style={{ flex: 'none', display: 'inline-flex', alignItems: 'center', gap: 6, background: '#1f7a4d', color: '#fff', borderRadius: 8, padding: '7px 12px', fontSize: 12, fontWeight: 600, cursor: busyKey ? 'wait' : 'pointer', opacity: busyKey === String(e.stopId) ? 0.6 : 1 }}>
                    {busyKey === String(e.stopId) ? 'Adding…' : '＋ Add photos'}
                    <input type="file" accept="image/*" multiple style={{ display: 'none' }} onChange={(ev) => addFiles(ev, e.stopId, e.date)} />
                  </label>
                </div>
                {mine.length > 0 && (
                  <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginTop: 9 }}>
                    <div style={{ width: '100%', fontSize: 10, fontFamily: MONO, letterSpacing: '.06em', color: '#1f7a4d', fontWeight: 700 }}>ON THIS INVOICE</div>
                    {mine.map((p) => (
                      <div key={p.id} style={{ position: 'relative', width: 54, height: 54 }}>
                        <a href={p.url} target="_blank" rel="noreferrer"><img src={p.url} alt="Attached" style={{ width: 54, height: 54, objectFit: 'cover', borderRadius: 7, border: '1px solid #cfe7da', display: 'block' }} /></a>
                        <button onClick={() => removeAttached(p)} title="Remove from this invoice" style={{ position: 'absolute', top: -6, right: -6, width: 17, height: 17, borderRadius: '50%', background: '#c0492f', color: '#fff', border: '2px solid #fff', fontSize: 9, lineHeight: 1, cursor: 'pointer', padding: 0 }}>×</button>
                      </div>
                    ))}
                  </div>
                )}
                {onFile.length > 0 && (
                  <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginTop: mine.length ? 6 : 9, alignItems: 'center' }}>
                    <div style={{ width: '100%', fontSize: 10, fontFamily: MONO, letterSpacing: '.06em', color: '#9aa69e', fontWeight: 700 }}>CAPTURED AT THIS VISIT ({onFile.length}) — tap ＋ to put one on the invoice</div>
                    {onFile.map((p) => {
                      const already = mine.some((m) => m.path === p.path)
                      return (
                        <div key={p.id} style={{ position: 'relative', width: 46, height: 46 }}>
                          <a href={p.url} target="_blank" rel="noreferrer" title="Captured at this visit by the driver">
                            <img src={p.url} alt="On file" style={{ width: 46, height: 46, objectFit: 'cover', borderRadius: 6, border: '1px solid #e6eae6', display: 'block', opacity: already ? 0.4 : 0.85 }} />
                          </a>
                          {!already && (
                            <button onClick={() => attachOnFile(p, e.stopId, e.date)} disabled={!!busyKey} title="Put this photo on the invoice" style={{ position: 'absolute', inset: 0, width: 46, height: 46, borderRadius: 6, border: 'none', background: 'rgba(15,40,25,.35)', color: '#fff', fontSize: 16, fontWeight: 700, cursor: 'pointer', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>{busyKey === `file-${p.id}` ? '…' : '＋'}</button>
                          )}
                        </div>
                      )
                    })}
                  </div>
                )}
              </div>
            )
          })}
        </div>

        <div style={{ display: 'flex', gap: 10, justifyContent: 'flex-end', paddingTop: 14 }}>
          <button onClick={onClose} disabled={!!busyKey} style={ghostBtn}>Done</button>
        </div>
      </div>
    </div>
  )
}
