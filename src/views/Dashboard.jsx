import { useEffect, useMemo, useState } from 'react'
import { MONO } from '../data.js'
import { hasSupabase } from '../lib/supabaseClient.js'
import { loadCustomers, subscribeCustomers } from '../lib/customersData.js'
import { loadInvoices, subscribeInvoices, round2, filterInvoicesByPreset, INVOICE_DATE_PRESETS } from '../lib/invoicesData.js'
import { loadPropertyPickups, subscribeSchedules, freqLabel } from '../lib/schedulesData.js'
import { scheduleHitsDate, loadDayOverrides, loadPendingNewProperties, loadTodayStops } from '../lib/routesData.js'
import { updateProperty } from '../lib/customersData.js'
import { logActivity } from '../lib/activityData.js'
import { loadOpenRequests, subscribeOpenRequests } from '../lib/requestsData.js'
import { supabase } from '../lib/supabaseClient.js'
import RequestTriage from '../components/RequestTriage.jsx'
import { sendSms } from '../lib/smsData.js'

// Local YYYY-MM-DD for "today" (matches how routes key their service_date).
const todayKey = () => {
  const d = new Date()
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

const money = (v) => '$' + Number(v || 0).toFixed(2)
const initialsOf = (name) =>
  (name || '?').split(/\s+/).slice(0, 2).map((w) => w[0]).join('').toUpperCase()
const DOW = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday']
const cap = (s) => (s ? s[0].toUpperCase() + s.slice(1) : s)

const STATUS_META = {
  draft: { label: 'Draft', color: '#7c8a82', bg: '#eef0ed' },
  sent: { label: 'Sent', color: '#b07a1e', bg: '#fdf2e0' },
  paid: { label: 'Paid', color: '#1f7a4d', bg: '#e7f1eb' },
  void: { label: 'Void', color: '#9a2c1e', bg: '#fdecea' },
}

// Status chips for ACTUAL route stops on the Today's pickups panel.
const PICKUP_STATUS = {
  pending: { label: 'PENDING', color: '#5d6b63', bg: '#eef0ed' },
  enroute: { label: 'ON SITE', color: '#8a5a10', bg: '#fdf2e0' },
  done: { label: 'DONE', color: '#1f7a4d', bg: '#e7f1eb' },
  skipped: { label: 'SKIPPED', color: '#8a6d1e', bg: '#f6efdd' },
}

export default function Dashboard({ app }) {
  const { isMobile, go } = app
  const [customers, setCustomers] = useState([])
  const [invoices, setInvoices] = useState([])
  const [schedules, setSchedules] = useState([])
  const [overrides, setOverrides] = useState(null) // one-time day changes for today
  const [loading, setLoading] = useState(true)
  const [err, setErr] = useState(null)
  const [openRequests, setOpenRequests] = useState(null) // null = still loading
  const [triageOpen, setTriageOpen] = useState(false)
  const [pendingNew, setPendingNew] = useState([]) // new properties not yet on a route
  const [todayStops, setTodayStops] = useState([]) // ACTUAL stops on today's routes (same data Routes shows)
  const [openCredits, setOpenCredits] = useState([]) // customers with open credit on file (mig 0079)
  // Invoice KPI range — month-to-date by default, remembered per user/browser
  // (Randy wants month, Matt wants year/quarter; each keeps their own).
  const [invPreset, setInvPreset] = useState(() => {
    try { return localStorage.getItem('vw_dash_range') || 'thisMonth' } catch (e) { return 'thisMonth' }
  })
  const changeInvPreset = (p) => {
    setInvPreset(p)
    try { localStorage.setItem('vw_dash_range', p) } catch (e) {}
  }
  // Weekly route auto-build notice — dismissible, remembered per browser.
  const [routeBannerHidden, setRouteBannerHidden] = useState(() => { try { return !!localStorage.getItem('vw_banner_routeauto') } catch (e) { return false } })

  async function refresh() {
    const [c, i, s, ov, ts] = await Promise.all([
      loadCustomers(), loadInvoices(app.activeLine), loadPropertyPickups(app.activeLine),
      loadDayOverrides(todayKey()).catch(() => null),
      loadTodayStops(todayKey(), app.activeLine).catch(() => []),
    ])
    setCustomers(c.filter((x) => (x.business_line || 'waste') === (app.activeLine || 'waste')))
    setInvoices(i)
    setSchedules(s)
    setOverrides(ov)
    setTodayStops(ts)
    // Open credits — if the table isn't migrated yet this fails quietly.
    supabase
      .from('credits')
      .select('customer_id, amount, reason, created_at')
      .eq('status', 'open')
      .then(({ data }) => setOpenCredits(data || []))
      .catch(() => setOpenCredits([]))
  }

  useEffect(() => {
    if (!hasSupabase) {
      setErr('Supabase env vars not set — check .env.local')
      setLoading(false)
      return
    }
    refresh().catch((e) => setErr(e.message || String(e))).finally(() => setLoading(false))
    let t
    const reload = () => { clearTimeout(t); t = setTimeout(() => refresh().catch(() => {}), 300) }
    const unsubC = subscribeCustomers(reload)
    const unsubI = subscribeInvoices(reload)
    const unsubS = subscribeSchedules(reload)
    // Open client requests (portal tickets) — realtime, plus a light poll in
    // case an insert lands before the channel settles.
    const reloadRequests = () => { loadOpenRequests().then(setOpenRequests).catch(() => {}) }
    reloadRequests()
    const unsubR = subscribeOpenRequests(reloadRequests)
    const poll = setInterval(reloadRequests, 60000)
    // New properties not yet placed on any route — same poll cadence.
    const reloadPending = () => { loadPendingNewProperties(app.activeLine).then(setPendingNew).catch(() => {}) }
    reloadPending()
    const pollPending = setInterval(reloadPending, 60000)
    return () => { clearTimeout(t); unsubC && unsubC(); unsubI && unsubI(); unsubS && unsubS(); unsubR && unsubR(); clearInterval(poll); clearInterval(pollPending) }
  }, [app.activeLine])

  async function rejectProperty(p) {
    if (!window.confirm(`Reject ${p.address}?\n\nIt stays a client address but drops off every route and this list until un-paused in the client record.`)) return
    try {
      await updateProperty(p.id, { paused: true })
      logActivity({ type: 'property_rejected', summary: `Rejected (paused) new property ${p.address}`, entityType: 'property', entityId: p.id })
      setPendingNew((prev) => prev.filter((x) => x.id !== p.id))
    } catch (e) {
      setErr('Could not reject the property: ' + (e.message || e))
    }
  }

  // Saved cards with no billing ZIP — the surcharge-era gateway declines these,
  // so month-end autopay silently skips them. The panel disappears once fixed.
  const needsZip = useMemo(
    () => customers.filter((c) => c.status === 'active' && c.autopay?.saved && !c.autopay?.zip),
    [customers],
  )
  const [zipSmsBusy, setZipSmsBusy] = useState(null)
  const [zipSmsSent, setZipSmsSent] = useState({})
  const [zipSmsErr, setZipSmsErr] = useState('')

  // Customers with open credit on file (mig 0079) — a credit never announces
  // itself mid-draft, so this panel is the staff's notice at billing time.
  // One row per customer, summed across their open credit rows.
  const creditHolders = useMemo(() => {
    const byCust = new Map()
    for (const cr of openCredits) {
      const cur = byCust.get(cr.customer_id) || { amount: 0, reasons: [] }
      cur.amount = round2(cur.amount + Number(cr.amount || 0))
      if (cr.reason) cur.reasons.push(cr.reason)
      byCust.set(cr.customer_id, cur)
    }
    return [...byCust.entries()]
      .map(([customerId, v]) => {
        const c = customers.find((x) => x.id === customerId)
        return { customerId, name: c?.name || 'Unknown client', amount: v.amount, reasons: v.reasons }
      })
      .filter((r) => r.amount > 0)
      .sort((a, b) => b.amount - a.amount)
  }, [openCredits, customers])
  const creditTotal = useMemo(() => round2(creditHolders.reduce((s, r) => s + r.amount, 0)), [creditHolders])
  async function sendZipRequest(c) {
    const link = `${window.location.origin}/?portal=${c.portal_slug || ''}`
    const first = (c.contactName || c.name || 'there').split(' ')[0]
    const card = c.autopay.last4 ? ` ending ${c.autopay.last4}` : ''
    const body = `Hi ${first}, Valet Waste here: card networks now require the billing ZIP for your saved card${card} so monthly auto-pay keeps running. Please open ${link} and tap "Add ZIP" under Payment — 5 seconds, no card re-entry needed. Thanks! — Valet Waste Team`
    setZipSmsBusy(c.id)
    setZipSmsErr('')
    try {
      await sendSms(c.contactPhone || c.phone, body, { customerId: c.id, purpose: 'billing', sentBy: 'Dashboard ZIP fix' })
      setZipSmsSent((s) => ({ ...s, [c.id]: true }))
    } catch (e) {
      setZipSmsErr(`Could not text ${c.name}: ${e.message || e}`)
    } finally {
      setZipSmsBusy(null)
    }
  }

  const stats = useMemo(() => {
    const activeClients = customers.filter((c) => c.status === 'active').length
    const today = todayKey()
    // A property is due today if any of its pickup days lands on today's date
    // (respecting frequency / start date) and its client isn't paused.
    const dueToday = schedules.filter((p) => {
      if (p.customerStatus === 'paused' || p.paused) return false
      if (overrides?.skips?.has(p.id)) return false // one-time moved off today
      if (overrides?.extras?.has(p.id)) return true // one-time moved onto today
      return (p.days || []).some((d) => scheduleHitsDate({ day_of_week: d, frequency: p.frequency, start_date: p.startDate, active: true }, today))
    })
    // Today's pickups = the ACTUAL stops on today's routes (the exact rows the
    // Routes page shows, incl. one-time/carried-over pickups) PLUS any property
    // the schedule says is due but isn't placed on a route yet. Dashboard and
    // Routes can never disagree on the count because stops lead the list.
    const onRouteIds = new Set(todayStops.map((s) => s.propertyId).filter(Boolean))
    const placed = todayStops.map((s) => ({ kind: 'stop', key: `stop:${s.stopId}`, ...s }))
    const unplaced = dueToday
      .filter((p) => !onRouteIds.has(p.id))
      .map((p) => ({ kind: 'due', key: `due:${p.id}`, id: p.id, name: p.name || p.address, address: p.address || '', service: p.service || '', status: 'unrouted', routeCode: null, seq: null, customerName: p.customerName, frequency: p.frequency }))
    const todayPickups = [...placed, ...unplaced]
    // Invoice KPIs respect the selected range preset (month-to-date default).
    const ranged = filterInvoicesByPreset(invoices, invPreset)
    const outstanding = round2(ranged.filter((i) => i.status === 'sent').reduce((a, i) => a + i.total, 0))
    const collected = round2(ranged.filter((i) => i.status === 'paid').reduce((a, i) => a + i.total, 0))
    // Revenue split for the breakdown panel — cards vs everything else, plus
    // the processing-fee surcharges collected on gateway charges.
    const paidRanged = ranged.filter((i) => i.status === 'paid')
    const cardCollected = round2(paidRanged.filter((i) => i.paymentMethod === 'card').reduce((a, i) => a + i.total, 0))
    const surcharges = round2(paidRanged.reduce((a, i) => a + (i.surchargeAmount || 0), 0))
    const drafts = invoices.filter((i) => i.status === 'draft').length
    const sentCount = ranged.filter((i) => i.status === 'sent').length
    const paidCount = ranged.filter((i) => i.status === 'paid').length
    return { activeClients, todayPickups, outstanding, collected, cardCollected, otherCollected: round2(collected - cardCollected), surcharges, drafts, sentCount, paidCount }
  }, [customers, invoices, schedules, overrides, todayStops, invPreset])

  const recentInvoices = invoices.slice(0, 6)
  const hasAnything = customers.length || invoices.length || schedules.length
  // Stops/addresses with no client attached — orphan inventory (e.g. the old
  // Ancient City Hideaways addresses) that should be tied, resumed, or removed.
  const untied = schedules.filter((p) => !p.customerId)
  const untiedPaused = untied.filter((p) => p.paused)

  return (
    <div style={{ maxWidth: 1200, margin: '0 auto' }}>
      {err && <div style={errorBox}>{err}</div>}

      {/* Saturday-night route auto-build — so the whole team knows the week
          stocks itself and hand edits are never overwritten. */}
      {!routeBannerHidden && (
        <div style={{ marginBottom: 16, display: 'flex', alignItems: 'center', gap: 12, background: '#e7f1eb', border: '1px solid #cfe7da', borderRadius: 12, padding: '13px 16px' }}>
          <div style={{ width: 30, height: 30, borderRadius: 8, background: '#d3e8dc', display: 'flex', alignItems: 'center', justifyContent: 'center', flex: 'none', fontSize: 15 }}>🗓</div>
          <div style={{ flex: 1, fontSize: 13, color: '#1f5c3d', lineHeight: 1.45 }}>
            <b>Every Saturday at 8pm, next week's routes pull in automatically</b> — each stop carries over to the same weekday next week (paused clients and skip-days respected). Anything you build or edit by hand is never overwritten.
          </div>
          <div
            onClick={() => { try { localStorage.setItem('vw_banner_routeauto', '1') } catch (e) {} setRouteBannerHidden(true) }}
            title="Dismiss"
            style={{ cursor: 'pointer', color: '#7c8a82', fontSize: 16, padding: 4, flex: 'none' }}
          >✕</div>
        </div>
      )}

      {/* Open client requests — a ticket queue on the dashboard until handled */}
      {!loading && openRequests?.length > 0 && (
        <div onClick={() => setTriageOpen(true)} style={{ marginBottom: 16, display: 'flex', alignItems: 'center', gap: 12, background: '#fdecea', border: '1px solid #f3b7b0', borderRadius: 12, padding: '13px 16px', cursor: 'pointer' }}>
          <div style={{ width: 30, height: 30, borderRadius: 8, background: '#f6c1ba', color: '#9a2c1e', display: 'flex', alignItems: 'center', justifyContent: 'center', flex: 'none', fontWeight: 700 }}>{openRequests.length}</div>
          <div style={{ flex: 1, fontSize: 13, color: '#9a2c1e', lineHeight: 1.4 }}>
            <b>{openRequests.length} client request{openRequests.length > 1 ? 's' : ''} waiting</b> — {openRequests.map((r) => r.name).slice(0, 3).join(', ')}{openRequests.length > 3 ? ` +${openRequests.length - 3} more` : ''}
            <span style={{ color: '#b3261e' }}> · oldest {Math.max(0, Math.floor((Date.now() - new Date(openRequests[openRequests.length - 1].createdAt).getTime()) / 86400000))}d</span>
          </div>
          <div style={{ fontSize: 12.5, fontWeight: 700, color: '#9a2c1e' }}>Review →</div>
        </div>
      )}
      {triageOpen && (
        <RequestTriage requests={openRequests || []} onChanged={() => { loadOpenRequests().then(setOpenRequests).catch(() => {}) }} onClose={() => setTriageOpen(false)} app={app} />
      )}

      {/* New properties awaiting placement — they sit here until someone
          accepts one (it gets added to a route) or rejects it (paused). */}
      {!loading && pendingNew.length > 0 && (
        <div style={{ marginBottom: 16, background: '#fbf6e7', border: '1px solid #e8d79a', borderRadius: 12, padding: '13px 16px' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 10 }}>
            <div style={{ width: 30, height: 30, borderRadius: 8, background: '#f6ebc8', color: '#8a6d1e', display: 'flex', alignItems: 'center', justifyContent: 'center', flex: 'none', fontWeight: 700 }}>🏠</div>
            <div style={{ flex: 1, fontSize: 13, color: '#6d5711', lineHeight: 1.4 }}>
              <b>{pendingNew.length} new propert{pendingNew.length === 1 ? 'y' : 'ies'} awaiting placement</b> — added in the last 30 days and not on any route yet.
            </div>
          </div>
          {pendingNew.map((p) => {
            const age = Math.max(0, Math.floor((Date.now() - new Date(p.createdAt).getTime()) / 86400000))
            return (
              <div key={p.id} style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '8px 0', borderTop: '1px solid #efe3ba', flexWrap: 'wrap' }}>
                <div style={{ flex: 1, minWidth: 220 }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 7, flexWrap: 'wrap' }}>
                    <span style={{ fontWeight: 700, fontSize: 13 }}>{p.address}</span>
                    <span style={{ fontFamily: MONO, fontSize: 9.5, fontWeight: 700, color: '#8a6d1e', background: '#f6ebc8', border: '1px solid #e8d79a', padding: '1px 5px', borderRadius: 4 }}>★ NEW</span>
                  </div>
                  <div style={{ fontSize: 11.5, color: '#9a8b4e', marginTop: 2 }}>
                    {p.clientName || '—'} · {(p.pickupDays || []).map((d) => cap(d.slice(0, 3))).join(' & ') || 'no days set'} {p.pickupFrequency ? `(${freqLabel(p.pickupFrequency)})` : ''} · added {age === 0 ? 'today' : age + 'd ago'}
                  </div>
                </div>
                <div style={{ display: 'flex', gap: 7 }}>
                  <button onClick={() => go('routes')} style={{ background: '#1f7a4d', color: '#fff', border: 'none', borderRadius: 8, padding: '7px 13px', fontSize: 12, fontWeight: 600, cursor: 'pointer' }}>Accept → Routes</button>
                  <button onClick={() => rejectProperty(p)} style={{ background: '#fff', color: '#8a6d1e', border: '1px solid #e8d79a', borderRadius: 8, padding: '7px 13px', fontSize: 12, fontWeight: 600, cursor: 'pointer' }}>✕ Reject</button>
                </div>
              </div>
            )
          })}
        </div>
      )}
      {loading && <div style={empty}>Loading dashboard…</div>}

      {/* Saved cards missing the billing ZIP — the gateway declines these at
          charge time, so month-end autopay skips them. Text each client a
          portal link to add it (they type one field; no card re-entry). */}
      {!loading && needsZip.length > 0 && (
        <div style={{ marginBottom: 16, background: '#fbf6e7', border: '1px solid #e8d79a', borderRadius: 12, padding: '13px 16px' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 10 }}>
            <div style={{ width: 30, height: 30, borderRadius: 8, background: '#f6ebc8', color: '#8a6d1e', display: 'flex', alignItems: 'center', justifyContent: 'center', flex: 'none', fontWeight: 700 }}>💳</div>
            <div style={{ flex: 1, fontSize: 13, color: '#6d5711', lineHeight: 1.4 }}>
              <b>{needsZip.length} saved card{needsZip.length === 1 ? ' is' : 's are'} missing a billing ZIP</b> — the monthly auto-pay run will skip these. Text each client a link to add it (5 seconds on their phone), then this list clears itself.
            </div>
          </div>
          {needsZip.map((c) => {
            const noPhone = !(c.contactPhone || c.phone)
            const sent = !!zipSmsSent[c.id]
            const busy = zipSmsBusy === c.id
            return (
              <div key={c.id} style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '8px 0', borderTop: '1px solid #efe3ba', flexWrap: 'wrap' }}>
                <div style={{ flex: 1, minWidth: 220 }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 7, flexWrap: 'wrap' }}>
                    <span style={{ fontWeight: 700, fontSize: 13 }}>{c.name}</span>
                    <span style={{ fontFamily: MONO, fontSize: 9.5, fontWeight: 700, color: '#8a6d1e', background: '#f6ebc8', border: '1px solid #e8d79a', padding: '1px 5px', borderRadius: 4 }}>NO ZIP</span>
                  </div>
                  <div style={{ fontSize: 11.5, color: '#9a8b4e', marginTop: 2 }}>
                    {[c.autopay.brand, c.autopay.last4 ? `••${c.autopay.last4}` : null, c.contactPhone || c.phone || 'no phone on file'].filter(Boolean).join(' · ')}
                  </div>
                </div>
                <div style={{ display: 'flex', gap: 7 }}>
                  <button
                    onClick={() => sendZipRequest(c)}
                    disabled={busy || sent || noPhone}
                    title={noPhone ? 'No phone number on file' : ''}
                    style={{ background: sent ? '#e7f1eb' : '#1f7a4d', color: sent ? '#1f7a4d' : '#fff', border: sent ? '1px solid #cfe7da' : 'none', borderRadius: 8, padding: '7px 13px', fontSize: 12, fontWeight: 600, cursor: busy || sent || noPhone ? 'default' : 'pointer', opacity: busy || noPhone ? 0.7 : 1 }}
                  >{sent ? '✓ Text sent' : busy ? 'Sending…' : 'Text ZIP request'}</button>
                  <button onClick={() => app.openClient(c.id)} style={{ background: '#fff', color: '#8a6d1e', border: '1px solid #e8d79a', borderRadius: 8, padding: '7px 13px', fontSize: 12, fontWeight: 600, cursor: 'pointer' }}>Open client</button>
                </div>
              </div>
            )
          })}
          {zipSmsErr && <div style={{ marginTop: 8, fontSize: 12, color: '#9a2c1e' }}>{zipSmsErr}</div>}
        </div>
      )}

      {/* Open credits on file — issued from flagged mistakes on paid invoices.
          Auto-applies to one-time invoices; Loura applies them to monthly
          drafts with the 🧾 Apply credit button when sending. */}
      {!loading && creditHolders.length > 0 && (
        <div style={{ marginBottom: 16, background: '#eef7f1', border: '1px solid #cfe7da', borderRadius: 12, padding: '13px 16px' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 10 }}>
            <div style={{ width: 30, height: 30, borderRadius: 8, background: '#d7ebdf', color: '#1f7a4d', display: 'flex', alignItems: 'center', justifyContent: 'center', flex: 'none', fontWeight: 700 }}>🧾</div>
            <div style={{ flex: 1, fontSize: 13, color: '#2c5e43', lineHeight: 1.4 }}>
              <b>{money(creditTotal)} in open credits across {creditHolders.length} client{creditHolders.length === 1 ? '' : 's'}</b> — shown on each client’s portal and auto-applied to their next one-time invoice. On monthly drafts, use “🧾 Apply credit” when sending.
            </div>
            <button onClick={() => go('invoices')} style={{ flex: 'none', background: '#fff', color: '#1f7a4d', border: '1px solid #cfe7da', borderRadius: 8, padding: '7px 13px', fontSize: 12, fontWeight: 700, cursor: 'pointer' }}>Invoices →</button>
          </div>
          {creditHolders.map((r) => (
            <div key={r.customerId} style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '8px 0', borderTop: '1px solid #d7ebdf' }}>
              <div style={{ flex: 1, minWidth: 220 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 7, flexWrap: 'wrap' }}>
                  <span style={{ fontWeight: 700, fontSize: 13 }}>{r.name}</span>
                  <span style={{ fontFamily: MONO, fontSize: 9.5, fontWeight: 700, color: '#1f7a4d', background: '#d7ebdf', padding: '1px 5px', borderRadius: 4 }}>CREDIT</span>
                </div>
                {r.reasons.length > 0 && <div style={{ fontSize: 11.5, color: '#6d8a7b', marginTop: 2 }}>{r.reasons[0]}{r.reasons.length > 1 ? ` · +${r.reasons.length - 1} more` : ''}</div>}
              </div>
              <div style={{ fontFamily: MONO, fontWeight: 700, fontSize: 14, color: '#1f7a4d' }}>{money(r.amount)}</div>
              <button onClick={() => app.openClient(r.customerId)} style={{ background: '#fff', color: '#1f7a4d', border: '1px solid #cfe7da', borderRadius: 8, padding: '7px 13px', fontSize: 12, fontWeight: 600, cursor: 'pointer' }}>Open client</button>
            </div>
          ))}
        </div>
      )}

      {/* Addresses not tied to any client — orphan stops that should be tied
          to a contact, resumed, or removed (bulk review lives on Schedules). */}
      {!loading && untied.length > 0 && (
        <div style={{ marginBottom: 16, background: '#fdecea', border: '1px solid #f3b7b0', borderRadius: 12, padding: '13px 16px' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <div style={{ width: 30, height: 30, borderRadius: 8, background: '#f6c1ba', color: '#9a2c1e', display: 'flex', alignItems: 'center', justifyContent: 'center', flex: 'none', fontWeight: 700 }}>⚠</div>
            <div style={{ flex: 1, fontSize: 13, color: '#9a2c1e', lineHeight: 1.4 }}>
              <b>{untied.length} {untied.length === 1 ? 'address isn’t' : 'addresses aren’t'} tied to a client</b>
              {untiedPaused.length ? ` — ${untiedPaused.length} paused` : ''}
              <span style={{ color: '#b3261e' }}> · e.g. {untied.slice(0, 3).map((p) => p.address || p.name).join(', ')}{untied.length > 3 ? '…' : ''}</span>
            </div>
            <button onClick={() => go('schedule')} style={{ flex: 'none', background: '#fff', color: '#9a2c1e', border: '1px solid #f3b7b0', borderRadius: 8, padding: '7px 13px', fontSize: 12, fontWeight: 700, cursor: 'pointer' }}>Review → Schedules</button>
          </div>
        </div>
      )}

      {!loading && !hasAnything && (
        <div style={{ background: '#fff', border: '1px dashed #d8ddd6', borderRadius: 14, padding: '48px 26px', textAlign: 'center' }}>
          <div style={{ fontSize: 26, marginBottom: 10 }}>▦</div>
          <div style={{ fontWeight: 700, fontSize: 16, marginBottom: 6 }}>Nothing to show yet</div>
          <div style={{ fontSize: 13, color: '#7c8a82', marginBottom: 18 }}>Add your first client to start seeing pickups, billing and activity here.</div>
          <button onClick={() => go('clients')} style={primaryBtn}>Go to Clients</button>
        </div>
      )}

      {!loading && hasAnything && (
        <>
          {/* Invoice range toggle — the same presets the Invoices board uses.
              Default month-to-date; each browser keeps its own preference. */}
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap', marginBottom: 12 }}>
            <span style={{ fontSize: 11.5, color: '#7c8a82', fontWeight: 600 }}>Invoice totals:</span>
            {INVOICE_DATE_PRESETS.map((p) => (
              <span
                key={p.id}
                onClick={() => changeInvPreset(p.id)}
                style={{ fontSize: 11.5, fontWeight: 600, padding: '4px 10px', borderRadius: 7, cursor: 'pointer', border: `1px solid ${invPreset === p.id ? '#1f7a4d' : '#dde2dd'}`, background: invPreset === p.id ? '#e7f1eb' : '#fff', color: invPreset === p.id ? '#1f7a4d' : '#5d6b63' }}
              >{p.label}</span>
            ))}
          </div>

          {/* KPI cards */}
          <div style={{ display: 'grid', gridTemplateColumns: isMobile ? '1fr 1fr' : 'repeat(4,1fr)', gap: 12, marginBottom: 16 }}>
            <Kpi label="Active clients" value={String(stats.activeClients)} sub={`${customers.length} total`} accent="#1f7a4d" onClick={() => go('clients')} />
            <Kpi label="Today's pickups" value={String(stats.todayPickups.length)} sub={DOW[new Date().getDay()].replace(/^./, (m) => m.toUpperCase())} accent="#155e9c" onClick={() => go('routes')} />
            <Kpi label="Outstanding" value={money(stats.outstanding)} sub={`${stats.sentCount} sent · ${INVOICE_DATE_PRESETS.find((p) => p.id === invPreset)?.label.toLowerCase() || ''}`} accent="#b07a1e" onClick={() => go('invoices')} />
            <Kpi label="Collected" value={money(stats.collected)} sub={`${stats.paidCount} paid · ${INVOICE_DATE_PRESETS.find((p) => p.id === invPreset)?.label.toLowerCase() || ''}`} accent="#1f7a4d" onClick={() => go('invoices')} />
          </div>

          <div style={{ display: 'grid', gridTemplateColumns: isMobile ? '1fr' : '1fr 1fr', gap: 16 }}>
            {/* Today's pickups — the same route_stops rows Routes shows, plus
                anything the schedule says is due but isn't placed on a route. */}
            <Panel title="Today's pickups" actionLabel="Routes" onAction={() => go('routes')}>
              {stats.todayPickups.length === 0 && <div style={panelEmpty}>No pickups scheduled for today.</div>}
              {stats.todayPickups.map((s) => {
                const meta = PICKUP_STATUS[s.status] || PICKUP_STATUS.pending
                return (
                  <div key={s.key} style={row}>
                    <div style={avatar}>{initialsOf(s.name)}</div>
                    <div style={{ flex: 1, minWidth: 0 }}>
                      <div style={{ fontWeight: 600, fontSize: 13, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{s.name}</div>
                      <div style={{ fontSize: 11.5, color: '#7c8a82', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{s.address || s.service || 'Pickup'}</div>
                    </div>
                    {s.kind === 'due' ? (
                      <span title="Scheduled today but not placed on a route yet — open Routes to add it" style={{ flex: 'none', fontFamily: MONO, fontSize: 9.5, fontWeight: 700, color: '#8a6d1e', background: '#fbf3e2', padding: '2px 8px', borderRadius: 6 }}>NOT ON ROUTE</span>
                    ) : (
                      <span style={{ flex: 'none', fontFamily: MONO, fontSize: 10, color: meta.color, background: meta.bg, padding: '2px 8px', borderRadius: 6 }}>{s.routeCode ? `${s.routeCode} · ` : ''}{meta.label}</span>
                    )}
                  </div>
                )
              })}
            </Panel>

            {/* Recent invoices */}
            <Panel title="Recent invoices" actionLabel="Invoicing" onAction={() => go('invoices')}>
              {recentInvoices.length === 0 && <div style={panelEmpty}>No invoices yet.</div>}
              {recentInvoices.map((inv) => {
                const meta = STATUS_META[inv.status] || STATUS_META.draft
                return (
                  <div key={inv.id} onClick={() => app.openInvoice(inv.id)} style={{ ...row, cursor: 'pointer' }}>
                    <div style={avatar}>{initialsOf(inv.customerName)}</div>
                    <div style={{ flex: 1, minWidth: 0 }}>
                      <div style={{ fontWeight: 600, fontSize: 13, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{inv.customerName || 'Unknown'}</div>
                      <div style={{ fontFamily: MONO, fontSize: 10.5, color: '#9aa69e' }}>{inv.number}</div>
                    </div>
                    <div style={{ textAlign: 'right', flex: 'none' }}>
                      <div style={{ fontFamily: MONO, fontSize: 13, fontWeight: 600 }}>{money(inv.total)}</div>
                      <span style={{ fontFamily: MONO, fontSize: 9.5, color: meta.color, background: meta.bg, padding: '1px 6px', borderRadius: 5 }}>{meta.label}</span>
                    </div>
                  </div>
                )
              })}
            </Panel>
          </div>

          {/* Revenue breakdown for the same range as the KPIs — card vs other,
              surcharges collected. Click through to Reports for the by-method
              table and month-by-month trend. */}
          <div style={{ marginBottom: 16 }}>
            <Panel title="Revenue breakdown" actionLabel="Reports" onAction={() => go('reports')}>
              <div style={{ display: 'grid', gridTemplateColumns: isMobile ? '1fr 1fr' : 'repeat(4,1fr)', gap: 10, padding: '8px 8px 10px' }}>
                {[
                  { label: 'Collected', value: money(stats.collected), sub: `${stats.paidCount} paid`, color: '#1f7a4d' },
                  { label: 'By card', value: money(stats.cardCollected), sub: 'gateway charges', color: '#155e9c' },
                  { label: 'Check / ACH / other', value: money(stats.otherCollected), sub: 'manual payments', color: '#4c5a51' },
                  { label: 'Surcharges', value: money(stats.surcharges), sub: 'card fees collected', color: '#b07a1e' },
                ].map((s) => (
                  <div key={s.label} style={{ background: '#f7f9f7', border: '1px solid #edf0ed', borderRadius: 10, padding: '10px 12px' }}>
                    <div style={{ fontSize: 11, color: '#7c8a82' }}>{s.label}</div>
                    <div style={{ fontFamily: MONO, fontSize: 19, fontWeight: 600, color: s.color, marginTop: 2 }}>{s.value}</div>
                    <div style={{ fontSize: 10, color: '#9aa69e', marginTop: 1 }}>{s.sub}</div>
                  </div>
                ))}
              </div>
            </Panel>
          </div>
            <div onClick={() => app.openInvoiceList({ filter: 'draft' })} style={{ marginTop: 16, display: 'flex', alignItems: 'center', gap: 11, background: '#fff7e9', border: '1px solid #f0dcb0', borderRadius: 12, padding: '13px 16px', cursor: 'pointer' }}>
              <div style={{ width: 30, height: 30, borderRadius: 8, background: '#f6e3b8', color: '#8a6320', display: 'flex', alignItems: 'center', justifyContent: 'center', flex: 'none', fontWeight: 700 }}>{stats.drafts}</div>
              <div style={{ flex: 1, fontSize: 13, color: '#8a6320' }}>You have {stats.drafts} draft invoice{stats.drafts > 1 ? 's' : ''} not sent yet.</div>
              <div style={{ fontSize: 12.5, fontWeight: 600, color: '#8a6320' }}>Review →</div>
            </div>
          )}
        </>
      )}
    </div>
  )
}

function Kpi({ label, value, sub, accent, onClick }) {
  return (
    <div onClick={onClick} style={{ background: '#fff', border: '1px solid #e6eae6', borderRadius: 12, padding: '14px 16px', cursor: onClick ? 'pointer' : 'default' }}>
      <div style={{ fontSize: 11.5, color: '#7c8a82' }}>{label}</div>
      <div style={{ fontFamily: MONO, fontSize: 25, fontWeight: 600, color: accent, marginTop: 3, lineHeight: 1.1 }}>{value}</div>
      <div style={{ fontSize: 10.5, color: '#9aa69e', marginTop: 2 }}>{sub}</div>
    </div>
  )
}

function Panel({ title, actionLabel, onAction, children }) {
  return (
    <div style={{ background: '#fff', border: '1px solid #e6eae6', borderRadius: 13, padding: '6px 6px 10px' }}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '12px 14px 8px' }}>
        <div style={{ fontWeight: 700, fontSize: 14 }}>{title}</div>
        {actionLabel && <div onClick={onAction} style={{ fontSize: 12, fontWeight: 600, color: '#1f7a4d', cursor: 'pointer' }}>{actionLabel} →</div>}
      </div>
      <div style={{ padding: '0 8px' }}>{children}</div>
    </div>
  )
}

const row = { display: 'flex', alignItems: 'center', gap: 11, padding: '9px 8px', borderTop: '1px solid #f1f3f0' }
const avatar = { width: 34, height: 34, flex: 'none', borderRadius: 9, background: '#e7f1eb', color: '#1f7a4d', display: 'flex', alignItems: 'center', justifyContent: 'center', fontFamily: MONO, fontWeight: 600, fontSize: 11 }
const empty = { padding: '40px 14px', textAlign: 'center', color: '#9aa69e', fontSize: 13 }
const panelEmpty = { padding: '18px 10px', textAlign: 'center', color: '#9aa69e', fontSize: 12.5 }
const errorBox = { marginBottom: 14, background: '#fdecea', border: '1px solid #f3b7b0', color: '#9a2c1e', borderRadius: 11, padding: '10px 14px', fontSize: 12.5 }
const primaryBtn = { background: '#1f7a4d', color: '#fff', border: 'none', borderRadius: 9, padding: '10px 18px', fontSize: 13, fontWeight: 600, cursor: 'pointer' }
