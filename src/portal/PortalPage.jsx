// Customer portal (Jobber-style client hub) — reached via each client's
// shareable link (…/?portal=<slug>) or the email-only login on the app's
// login screen. Requires an emailed magic link to unlock; the 30-day session
// token lives in localStorage. No staff auth involved.
//
// Also renders inside the CRM's "Client Portal" tab in PREVIEW mode
// (previewCustomerId prop): staff JWT fetches the same payload via the
// portal fn's admin_data action, and all client actions are disabled.
import { useEffect, useMemo, useRef, useState } from 'react'
import { supabase } from '../lib/supabaseClient.js'
import { loadRunner, tokenizeCard, tokenizeError, initRunnerForm, ACH_ENABLED } from '../lib/runnerJs.js'
import { markInvoiceViewed } from '../lib/paymentsData.js'
import { TipPicker } from '../components/TipPicker.jsx'
import EstimateDoc from '../components/EstimateDoc.jsx'
import { RichText } from '../components/RichText.jsx'
import { printInvoiceDoc } from '../lib/printInvoice.js'

const GREEN = '#1f7a4d'
const tokenKey = (slug) => `vw_portal_${slug}`

async function portalApi(body) {
  const { data, error } = await supabase.functions.invoke('portal', { body })
  if (error) {
    // supabase-js wraps non-2xx — surface the function's message when we can
    let msg = error.message || String(error)
    try { const j = await error.context?.json?.(); if (j?.error) msg = j.error } catch (e) { /* keep msg */ }
    throw new Error(msg)
  }
  if (data?.error) throw new Error(data.error)
  return data
}

const fmtDT = (ts) => { try { return new Date(ts).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) } catch { return ts } }
const fmtD = (ts) => { try { return new Date(ts + (String(ts).length === 10 ? 'T12:00:00' : '')).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' }) } catch { return ts } }
const money = (v) => `$${Number(v || 0).toFixed(2)}`

const DOW = { sun: 0, sunday: 0, mon: 1, monday: 1, tue: 2, tues: 2, tuesday: 2, wed: 3, wednesday: 3, thu: 4, thur: 4, thurs: 4, thursday: 4, fri: 5, friday: 5, sat: 6, saturday: 6 }
const DAY_LABEL = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']

// Next occurrence (Date) of any of the property's pickup days, from today.
function nextPickupDate(pickupDays) {
  const days = (Array.isArray(pickupDays) ? pickupDays : []).map((d) => DOW[String(d).trim().toLowerCase()]).filter((d) => d !== undefined)
  if (!days.length) return null
  const today = new Date(); today.setHours(0, 0, 0, 0)
  for (let i = 0; i < 8; i++) {
    const d = new Date(today.getTime() + i * 86400000)
    if (days.includes(d.getDay())) return d
  }
  return null
}
const fmtNext = (d) => {
  if (!d) return null
  const today = new Date(); today.setHours(0, 0, 0, 0)
  const diff = Math.round((d.getTime() - today.getTime()) / 86400000)
  const label = d.toLocaleDateString(undefined, { weekday: 'long', month: 'short', day: 'numeric' })
  return diff === 0 ? `Today — ${label}` : diff === 1 ? `Tomorrow — ${label}` : label
}

const REQUEST_KINDS = [
  ['extra_pickup', 'Extra trash pickup'],
  ['new_property', 'New property'],
  ['junk_removal', 'Junk removal'],
  ['billing', 'Billing question'],
  ['other', 'Something else'],
]
const kindLabel = (k) => (REQUEST_KINDS.find(([id]) => id === k) || [null, 'Request'])[1]

// "New" tag window — same 30-day rule as the CRM Routes NEW badge (mig 0060).
const isNewProperty = (createdAt) => {
  if (!createdAt) return false
  const t = new Date(createdAt).getTime()
  return Number.isFinite(t) && Date.now() - t < 30 * 86400000
}
const NP_DAYS = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday']
const FREQ_OPTIONS = [['weekly', 'Weekly'], ['biweekly', 'Every 2 weeks'], ['monthly', 'Monthly'], ['1st_3rd', '1st & 3rd week'], ['2nd_4th', '2nd & 4th week']]
const FREQ_SHORT = { weekly: 'weekly', biweekly: 'every 2 weeks', monthly: 'monthly', '1st_3rd': '1st & 3rd weeks', '2nd_4th': '2nd & 4th weeks' }
// Readable summary stored in the request message — the staff alert email/text
// and the triage card render it as-is.
const newPropertyMessage = (d) => {
  const days = (d.days || []).map((x) => x.slice(0, 3)).join(' & ')
  return `New address: ${d.address}\nService: ${days} (${FREQ_SHORT[d.frequency] || d.frequency || 'weekly'})${d.notes ? `\nNotes: ${d.notes}` : ''}`
}

// Junk pickup (owner ask 2026-11-21): structured "Order a junk pickup" form —
// what needs collecting, requested timing, access details for pricing. Same
// details-JSON pattern as new_property (mig 0060); a readable summary also
// lands in `message` for the staff alert email/text.
const JUNK_ITEMS = ['Furniture', 'Mattress / box spring', 'Appliance', 'Electronics', 'Yard debris', 'Construction debris', 'Whole cleanout', 'Just a few bags']
const JUNK_TIMINGS = [['asap', 'As soon as possible'], ['few_days', 'Within a few days'], ['this_week', 'This week'], ['date', 'Pick a date…']]
const JUNK_TIMING_SHORT = { asap: 'ASAP', few_days: 'within a few days', this_week: 'this week', date: 'on a chosen date' }
const junkSummary = (d) => {
  const items = (d.items || []).join(', ')
  const when = d.timing === 'date' && d.date ? `on ${d.date}` : (JUNK_TIMING_SHORT[d.timing] || d.timing || '')
  return `JUNK PICKUP — ${items || 'items to confirm'}${when ? ` — needed ${when}` : ''}${d.access ? `\nAccess: ${d.access}` : ''}${d.notes ? `\nDetails: ${d.notes}` : ''}`
}

const card = { background: '#fff', border: '1px solid #e6eae6', borderRadius: 14, padding: '16px 18px' }
const btnPrimary = { background: GREEN, color: '#fff', border: 'none', borderRadius: 9, padding: '10px 18px', fontSize: 13.5, fontWeight: 700, cursor: 'pointer' }
const btnGhost = { background: '#fff', color: '#5d6b63', border: '1px solid #dde2dd', borderRadius: 9, padding: '10px 18px', fontSize: 13.5, fontWeight: 600, cursor: 'pointer' }
const chip = (bg, fg) => ({ fontSize: 11.5, fontWeight: 700, color: fg, background: bg, borderRadius: 7, padding: '3px 9px', letterSpacing: '.02em' })
// 16px everywhere: iOS Safari auto-zooms focused inputs <16px, which pushes
// the caret off-view and reads to clients as "can't type in the box".
const inputStyle = { border: '1px solid #d8ddd6', borderRadius: 9, padding: '10px 12px', fontSize: 16, outline: 'none', width: '100%', boxSizing: 'border-box' }

export default function PortalPage({ slug, code, previewCustomerId, shareToken, publicLogin }) {
  const preview = !!previewCustomerId
  const shared = !!shareToken // homeowner view-only link: no login, no billing
  const [phase, setPhase] = useState('loading') // loading | email | sent | public | ready
  const [email, setEmail] = useState('')
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')
  const [data, setData] = useState(null)
  const [tab, setTab] = useState('home')
  // Invoice open in the click-to-view document tab (Randy 2026-11-30: clients
  // must be able to open ANY invoice — paid or open — and see the line items).
  const [docInvId, setDocInvId] = useState(null)
  // Preset request kind for the "Order a junk pickup" home shortcut — the
  // RequestTab remounts on every tab switch, so it picks this up as its
  // initial kind each time.
  const [reqKind, setReqKind] = useState('extra_pickup')
  const [notice, setNotice] = useState('')
  const [loginCode, setLoginCode] = useState('') // public login: 6-digit code
  const [loginStep, setLoginStep] = useState('email') // email | code | accounts
  const [loginAccounts, setLoginAccounts] = useState([]) // email matched several accounts

  const token = !preview && !shared ? localStorage.getItem(tokenKey(slug)) : null

  async function loadData(tok) {
    const d = shared
      ? await portalApi({ action: 'shared_data', share: shareToken })
      : preview
        ? await portalApi({ action: 'admin_data', customer_id: previewCustomerId })
        : await portalApi({ action: 'data', token: tok })
    setData(d)
    setPhase('ready')
  }

  // Copy this client's view-only homeowner link (mints it on first use).
  async function copyShareLink() {
    try {
      const r = await portalApi({ action: 'share_link', token })
      await navigator.clipboard.writeText(r.url)
      setNotice('✓ View-only link copied — share it with your homeowner. They can see pickups and photos, never billing.')
    } catch (e) {
      setNotice(`Couldn't copy the link: ${e.message || e}`)
    }
  }

  useEffect(() => {
    (async () => {
      setErr('')
      setData(null)
      setPhase('loading')
      setTab('home')
      try {
        if (shared || preview) { await loadData(); return }
        if (publicLogin) { setPhase('public'); return }

        const params = new URLSearchParams(window.location.search)
        const payInvoice = params.get('pay_invoice')

        if (code) {
          // Arrived from the emailed link: swap the one-time code for a session.
          const r = await portalApi({ action: 'redeem', slug, code })
          localStorage.setItem(tokenKey(slug), r.token)
          const url = new URL(window.location.href)
          url.searchParams.delete('code')
          window.history.replaceState({}, '', url.toString())
          await loadData(r.token)
          if (payInvoice) setTab('pay_invoice')
          return
        }

        const saved = localStorage.getItem(tokenKey(slug))
        if (saved) {
          try {
            await loadData(saved)
            if (payInvoice) setTab('pay_invoice')
            return
          } catch (e) { localStorage.removeItem(tokenKey(slug)) }
        }
        setPhase('email')
      } catch (e) {
        setErr(e.message || String(e))
        setPhase('email')
      }
    })()
  }, [slug, previewCustomerId])

  async function requestLink(e) {
    e.preventDefault()
    setBusy(true)
    setErr('')
    try {
      await portalApi({ action: 'request_link', slug, email })
      setPhase('sent')
    } catch (e2) { setErr(e2.message || String(e2)) }
    setBusy(false)
  }

  // ---- public login (no per-client link): email → 6-digit code → account ----
  // Same request_code/redeem_code actions the mobile app uses. On success we
  // store the session and navigate to the standard ?portal=<slug> page.
  async function sendLoginCode(e) {
    e.preventDefault()
    if (busy || !email.trim()) return
    setBusy(true)
    setErr('')
    try {
      await portalApi({ action: 'request_code', email: email.trim() })
      setLoginStep('code')
    } catch (e2) { setErr(e2.message || String(e2)) }
    setBusy(false)
  }

  async function redeemLoginCode(e) {
    e.preventDefault()
    if (busy || loginCode.trim().length < 6) return
    setBusy(true)
    setErr('')
    try {
      const r = await portalApi({ action: 'redeem_code', email: email.trim(), code: loginCode.trim() })
      const accounts = r.accounts || []
      if (accounts.length === 1) adoptLoginAccount(accounts[0])
      else { setLoginStep('accounts'); setLoginAccounts(accounts) }
    } catch (e2) { setErr(e2.message || String(e2)) }
    setBusy(false)
  }

  function adoptLoginAccount(acct) {
    localStorage.setItem(tokenKey(acct.slug), acct.token)
    window.location.replace(`/?portal=${encodeURIComponent(acct.slug)}`)
  }

  const pendingQuotes = useMemo(() => (data?.quotes || []).filter((q) => q.status === 'sent'), [data])
  const excessCount = useMemo(() => (data?.excess || []).length, [data])
  const nextPickup = useMemo(() => {
    let best = null
    for (const p of data?.properties || []) {
      const d = nextPickupDate(p.pickup_days)
      if (d && (!best || d < best.date)) best = { date: d, property: p }
    }
    return best
  }, [data])

  const shell = (inner) => (
    <div style={{ minHeight: preview ? 'auto' : '100vh', background: '#f2f5f1', fontFamily: 'system-ui, -apple-system, sans-serif', color: '#1a2420', borderRadius: preview ? 14 : 0 }}>
      <div style={{ maxWidth: 780, margin: '0 auto', padding: '20px 14px 60px' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 16 }}>
          {data?.company?.logo_url ? (
            <img src={data.company.logo_url} alt="logo" style={{ width: 38, height: 38, borderRadius: 9, objectFit: 'cover', background: '#fff' }} />
          ) : (
            <div style={{ width: 38, height: 38, borderRadius: 9, background: GREEN, color: '#fff', display: 'flex', alignItems: 'center', justifyContent: 'center', fontWeight: 800, fontSize: 17 }}>
              {(data?.company?.name || 'V')[0]}
            </div>
          )}
          <div>
            <div style={{ fontWeight: 800, fontSize: 16 }}>{data?.company?.name || 'Customer Portal'}</div>
            <div style={{ fontSize: 12, color: '#7c8a82' }}>{shared ? 'Service updates — view only' : `Client hub${preview ? ' — ADMIN PREVIEW' : ''}`}</div>
          </div>
        </div>
        {inner}
      </div>
    </div>
  )

  if (phase === 'loading') return shell(<div style={{ ...card, textAlign: 'center', color: '#9aa69e' }}>Loading…</div>)

  // Generic client login (no per-client link): email → 6-digit code → account.
  if (phase === 'public') {
    return shell(
      <div style={{ ...card, maxWidth: 460, margin: '40px auto' }}>
        <div style={{ fontWeight: 700, fontSize: 16, marginBottom: 8 }}>Sign in to your portal</div>
        {err && <div style={{ background: '#fbeae6', color: '#c0492f', borderRadius: 9, padding: '9px 12px', fontSize: 13, marginBottom: 12 }}>{err}</div>}
        {loginStep === 'email' && (
          <>
            <div style={{ fontSize: 13.5, color: '#5d6b63', marginBottom: 14, lineHeight: 1.5 }}>
              Enter the email on file with your account and we'll send you a 6-digit login code.
            </div>
            <form onSubmit={sendLoginCode} style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              <input
                type="email" required value={email} onChange={(e) => setEmail(e.target.value)} placeholder="you@example.com"
                autoComplete="email" style={{ ...inputStyle, padding: '11px 13px' }}
              />
              <button type="submit" disabled={busy} style={{ ...btnPrimary, padding: '11px 0' }}>
                {busy ? 'Sending…' : 'Email me a login code'}
              </button>
            </form>
          </>
        )}
        {loginStep === 'code' && (
          <>
            <div style={{ fontSize: 13.5, color: '#5d6b63', marginBottom: 14, lineHeight: 1.5 }}>
              We emailed a 6-digit code to <b>{email.trim()}</b>. It expires in 10 minutes.
            </div>
            <form onSubmit={redeemLoginCode} style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              <input
                inputMode="numeric" autoComplete="one-time-code" value={loginCode}
                onChange={(e) => setLoginCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
                placeholder="123456" autoFocus
                style={{ ...inputStyle, padding: '11px 13px', fontSize: 22, fontWeight: 700, letterSpacing: 8, textAlign: 'center' }}
              />
              <button type="submit" disabled={busy || loginCode.trim().length < 6} style={{ ...btnPrimary, padding: '11px 0', opacity: loginCode.trim().length < 6 ? 0.55 : 1 }}>
                {busy ? 'Checking…' : 'Open my portal'}
              </button>
            </form>
            <button onClick={() => { setLoginStep('email'); setLoginCode(''); setErr('') }} style={{ marginTop: 14, background: 'none', border: 'none', color: GREEN, fontSize: 13, fontWeight: 600, cursor: 'pointer', padding: 0 }}>Use a different email or resend the code</button>
          </>
        )}
        {loginStep === 'accounts' && (
          <>
            <div style={{ fontSize: 13.5, color: '#5d6b63', marginBottom: 14 }}>That email is on more than one account with us — pick yours:</div>
            {loginAccounts.map((a) => (
              <button key={a.slug} onClick={() => adoptLoginAccount(a)} style={{ ...card, width: '100%', textAlign: 'left', cursor: 'pointer', marginBottom: 8, fontSize: 14.5, fontWeight: 700, color: '#1a2420' }}>{a.name} ›</button>
            ))}
          </>
        )}
      </div>,
    )
  }

  if (phase === 'email' || phase === 'sent') {
    return shell(
      <div style={{ ...card, maxWidth: 460, margin: '40px auto' }}>
        {phase === 'sent' ? (
          <>
            <div style={{ fontWeight: 700, fontSize: 16, marginBottom: 8 }}>Check your email</div>
            <div style={{ fontSize: 13.5, color: '#5d6b63', lineHeight: 1.5 }}>
              If <b>{email}</b> matches this account, a one-time login link is on its way. It expires in 15 minutes.
            </div>
            <button onClick={() => setPhase('email')} style={{ marginTop: 14, background: 'none', border: 'none', color: GREEN, fontSize: 13, fontWeight: 600, cursor: 'pointer', padding: 0 }}>Use a different email</button>
          </>
        ) : (
          <>
            <div style={{ fontWeight: 700, fontSize: 16, marginBottom: 8 }}>Sign in to your portal</div>
            <div style={{ fontSize: 13.5, color: '#5d6b63', marginBottom: 14 }}>Enter the email on file for your account and we'll send you a secure login link.</div>
            {err && <div style={{ background: '#fbeae6', color: '#c0492f', borderRadius: 9, padding: '9px 12px', fontSize: 13, marginBottom: 12 }}>{err}</div>}
            <form onSubmit={requestLink} style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              <input
                type="email" required value={email} onChange={(e) => setEmail(e.target.value)} placeholder="you@example.com"
                style={{ ...inputStyle, padding: '11px 13px' }}
              />
              <button type="submit" disabled={busy} style={{ ...btnPrimary, padding: '11px 0' }}>
                {busy ? 'Sending…' : 'Email me a login link'}
              </button>
            </form>
          </>
        )}
      </div>,
    )
  }

  // ---- signed-in portal --------------------------------------------------------
  // Homeowner share links only see service info — no billing, quotes, requests.
  const TABS = shared
    ? [['home', 'Home'], ['pickups', 'Pickups'], ['photos', 'Photos']]
    : [
        ['home', 'Home'],
        ['pickups', 'Pickups'],
        ['photos', 'Photos'],
        ['quotes', pendingQuotes.length ? `Estimates (${pendingQuotes.length})` : 'Estimates'],
        ['invoices', 'Invoices'],
        ['payments', 'Payments'],
        ['request', 'Request service'],
      ]

  return shell(
    <>
      {notice && (
        <div style={{ background: notice.startsWith('✓') ? '#e7f1eb' : '#faf3e2', color: notice.startsWith('✓') ? GREEN : '#8a6414', borderRadius: 10, padding: '10px 14px', fontSize: 13, marginBottom: 12, display: 'flex', gap: 10 }}>
          <span style={{ flex: 1 }}>{notice}</span>
          <span onClick={() => setNotice('')} style={{ cursor: 'pointer', fontWeight: 700 }}>✕</span>
        </div>
      )}

      <div style={{ display: 'flex', gap: 7, marginBottom: 14, flexWrap: 'wrap' }}>
        {TABS.map(([v, l]) => (
          <button key={v} onClick={() => setTab(v)} style={{ background: tab === v ? GREEN : '#fff', color: tab === v ? '#fff' : '#5d6b63', border: `1px solid ${tab === v ? GREEN : '#dde2dd'}`, borderRadius: 9, padding: '8px 14px', fontSize: 13, fontWeight: 600, cursor: 'pointer' }}>{l}</button>
        ))}
      </div>

      {tab === 'home' && (
        <HomeTab
          data={data} nextPickup={nextPickup} pendingQuotes={pendingQuotes} excessCount={excessCount}
          go={setTab} shared={shared} onShare={!shared && !preview ? copyShareLink : null}
          token={token} preview={preview}
          onJunk={() => { setReqKind('junk_removal'); setTab('request') }}
        />
      )}
      {tab === 'pickups' && <PickupsTab data={data} />}
      {tab === 'photos' && <PhotosTab data={data} />}
      {tab === 'quotes' && <QuotesTab data={data} token={token} preview={preview} onChanged={() => loadData(token)} />}
      {tab === 'invoices' && <InvoicesTab data={data} onPay={(id) => { const u = new URL(window.location.href); u.searchParams.set('pay_invoice', id); window.history.replaceState({}, '', u.toString()); setTab('pay_invoice') }} onView={(id) => { setDocInvId(id); setTab('invoice_doc') }} />}
      {tab === 'invoice_doc' && <InvoiceDocTab invoiceId={docInvId} slug={data?.slug || slug} preview={preview} onPay={(id) => { const u = new URL(window.location.href); u.searchParams.set('pay_invoice', id); window.history.replaceState({}, '', u.toString()); setTab('pay_invoice') }} onDone={() => setTab('invoices')} />}
      {tab === 'payments' && <PaymentsTab data={data} token={token} preview={preview} onChanged={() => loadData(token)} setNotice={setNotice} />}
      {tab === 'pay_invoice' && <PayInvoiceTab data={data} token={token} preview={preview} onChanged={() => loadData(token)} setNotice={setNotice} onDone={() => setTab('invoices')} />}
      {tab === 'request' && <RequestTab data={data} token={token} preview={preview} onChanged={() => loadData(token)} initialKind={reqKind} />}

      {!preview && !shared && (
        <div style={{ textAlign: 'center', marginTop: 26 }}>
          <button
            onClick={() => { localStorage.removeItem(tokenKey(slug)); setData(null); setPhase('email') }}
            style={{ background: 'none', border: 'none', color: '#9aa69e', fontSize: 12.5, cursor: 'pointer' }}
          >Sign out</button>
        </div>
      )}
    </>,
  )
}

// ---- Home ---------------------------------------------------------------------
function HomeTab({ data, nextPickup, pendingQuotes, excessCount, go, shared, onShare, token, preview, onJunk }) {
  const payment = data.payment || {}
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
      {/* saved card missing its billing zip — surcharge-era gateway requirement;
          the fix lives on the Payments tab (no card re-entry needed) */}
      {!shared && payment.saved && !payment.zip && (
        <div style={{ background: '#faf3e2', border: '1px solid #ecd9a8', borderRadius: 12, padding: '12px 14px', display: 'flex', alignItems: 'center', gap: 12 }}>
          <div style={{ flex: 1, fontSize: 13, color: '#8a6414', lineHeight: 1.5 }}>
            <b>One quick thing:</b> add your saved card's billing ZIP so your automatic monthly charges keep going through.
          </div>
          <button
            onClick={() => go('payments')}
            style={{ flex: 'none', background: '#8a6414', color: '#fff', border: 'none', borderRadius: 9, padding: '9px 14px', fontSize: 12.5, fontWeight: 700, cursor: 'pointer' }}
          >Add ZIP</button>
        </div>
      )}
      {/* hero: next pickup */}
      <div style={{ background: 'linear-gradient(150deg,#1f7a4d,#155e3a)', borderRadius: 15, padding: '18px 20px', color: '#fff' }}>
        <div style={{ fontSize: 11, color: '#bfe6d0', letterSpacing: '.08em' }}>NEXT PICKUP</div>
        {nextPickup ? (
          <>
            <div style={{ fontSize: 19, fontWeight: 800, marginTop: 4 }}>{fmtNext(nextPickup.date)}</div>
            <div style={{ fontSize: 12.5, color: '#cfe6d8', marginTop: 3 }}>
              {nextPickup.property.address}
              {(data.properties || []).length > 1 ? ` · ${(data.properties || []).length} service addresses` : ''}
            </div>
          </>
        ) : (
          <div style={{ fontSize: 15, fontWeight: 600, marginTop: 4 }}>No recurring pickup day on file — contact us to set one up.</div>
        )}
        <div style={{ fontSize: 13, fontWeight: 700, marginTop: 12, display: 'inline-block', background: 'rgba(255,255,255,.14)', borderRadius: 8, padding: '6px 12px' }}>
          Hi, {data.customer.name}
        </div>
      </div>

      {/* balance + card status (never shown on homeowner share links) */}
      {!shared && (
      <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
        <div style={{ ...card, cursor: 'pointer' }} onClick={() => go('invoices')}>
          <div style={{ fontSize: 11.5, color: '#7c8a82' }}>Balance due</div>
          <div style={{ fontSize: 21, fontWeight: 800, marginTop: 4, color: data.balance_due > 0 ? '#1a2420' : GREEN }}>{money(data.balance_due)}</div>
          <div style={{ fontSize: 11.5, color: GREEN, fontWeight: 600, marginTop: 4 }}>{data.balance_due > 0 ? 'View & pay invoices ›' : 'All paid up ✓'}</div>
        </div>
        <div style={{ ...card, cursor: 'pointer' }} onClick={() => go('payments')}>
          <div style={{ fontSize: 11.5, color: '#7c8a82' }}>Payment method</div>
          {payment.saved ? (
            <>
              <div style={{ fontSize: 15, fontWeight: 700, marginTop: 6 }}>{(payment.brand || 'card').toUpperCase()} ••{payment.last4}</div>
              <div style={{ fontSize: 11.5, color: GREEN, fontWeight: 600, marginTop: 4 }}>Autopay on · 5th week free ✓</div>
            </>
          ) : (
            <>
              <div style={{ fontSize: 14, fontWeight: 700, marginTop: 6 }}>None saved</div>
              <div style={{ fontSize: 11.5, color: '#8a6414', fontWeight: 600, marginTop: 4 }}>Save a card — get your 5th week free ›</div>
            </>
          )}
        </div>
      </div>
      )}

      {/* open credit — issued when we corrected a mistaken charge; applied to
          the next invoice automatically (mig 0079 credits ledger) */}
      {!shared && Number(data.credit_balance || 0) > 0 && (
        <div onClick={() => go('invoices')} style={{ ...card, background: '#eef7f1', border: `1px solid ${GREEN}33`, cursor: 'pointer', display: 'flex', alignItems: 'center', gap: 10 }}>
          <span style={{ fontSize: 20 }}>🧾</span>
          <div style={{ flex: 1 }}>
            <div style={{ fontSize: 13.5, fontWeight: 700, color: '#1a2420' }}>You have {money(data.credit_balance)} in credit</div>
            <div style={{ fontSize: 12, color: '#5d6b63', marginTop: 2 }}>Automatically applied to your next invoice.</div>
          </div>
          <span style={{ color: GREEN, fontWeight: 700 }}>›</span>
        </div>
      )}

      {pendingQuotes.length > 0 && (
        <div onClick={() => go('quotes')} style={{ ...card, background: '#faf3e2', border: '1px solid #ecd9a8', cursor: 'pointer', display: 'flex', alignItems: 'center', gap: 10 }}>
          <span style={{ fontSize: 17 }}>📋</span>
          <div style={{ flex: 1 }}>
            <div style={{ fontWeight: 700, fontSize: 13.5, color: '#8a6414' }}>{pendingQuotes.length} estimate{pendingQuotes.length > 1 ? 's' : ''} awaiting your response</div>
            <div style={{ fontSize: 12, color: '#a3873f' }}>Review and accept or decline — takes a few seconds.</div>
          </div>
          <span style={{ color: '#8a6414', fontWeight: 700 }}>›</span>
        </div>
      )}

      {excessCount > 0 && (
        <div onClick={() => go('pickups')} style={{ ...card, background: '#faf3e2', border: '1px solid #ecd9a8', cursor: 'pointer', fontSize: 13, color: '#8a6414' }}>
          ⚠ {excessCount} recent {excessCount === 1 ? 'pickup was' : 'pickups were'} flagged as over the usual volume — see Pickups for photos.
        </div>
      )}

      {/* service addresses */}
      <div style={card}>
        <div style={{ fontWeight: 700, fontSize: 14, marginBottom: 10 }}>Your service {data.properties.length === 1 ? 'address' : 'addresses'}</div>
        {!data.properties.length && <div style={{ fontSize: 13, color: '#9aa69e' }}>No service addresses on file yet.</div>}
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          {data.properties.slice(0, 8).map((p, i) => (
            <div key={i} style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '8px 10px', background: '#f7f9f7', borderRadius: 9 }}>
              <span style={{ color: GREEN, fontSize: 14 }}>⌂</span>
              <div style={{ flex: 1, minWidth: 0 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                  <div style={{ fontSize: 13, fontWeight: 600, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', flex: 1, minWidth: 0 }}>{p.address}</div>
                  {isNewProperty(p.created_at) && <span style={chip('#f6ebc8', '#8a6d1e')}>NEW</span>}
                </div>
                {p.service && <div style={{ fontSize: 11, color: '#7c8a82' }}>{p.service}</div>}
              </div>
              <div style={{ display: 'flex', gap: 4 }}>
                {(p.pickup_days || []).map((d, j) => (
                  <span key={j} style={chip('#e7f1eb', GREEN)}>{String(d).slice(0, 3).toUpperCase()}</span>
                ))}
              </div>
            </div>
          ))}
          {data.properties.length > 8 && <div style={{ fontSize: 12, color: '#9aa69e' }}>+{data.properties.length - 8} more</div>}
        </div>
      </div>

      {/* recent pickups */}
      <div style={card}>
        <div style={{ display: 'flex', alignItems: 'baseline', marginBottom: 10 }}>
          <div style={{ fontWeight: 700, fontSize: 14, flex: 1 }}>Recent pickups</div>
          <button onClick={() => go('pickups')} style={{ background: 'none', border: 'none', color: GREEN, fontSize: 12.5, fontWeight: 600, cursor: 'pointer', padding: 0 }}>See all ›</button>
        </div>
        {!data.pickups.length && <div style={{ fontSize: 13, color: '#9aa69e' }}>No service visits in the last 90 days.</div>}
        {data.pickups.slice(0, 3).map((p, i) => (
          <div key={i} style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '9px 0', borderTop: i ? '1px solid #f0f2ef' : 'none' }}>
            <span style={{ color: GREEN }}>✓</span>
            <div style={{ flex: 1, minWidth: 0 }}>
              <div style={{ fontSize: 13, fontWeight: 600 }}>{fmtD(p.date)}</div>
              <div style={{ fontSize: 11.5, color: '#9aa69e', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{p.address}</div>
            </div>
            {p.photos.length > 0 && <span style={{ fontSize: 11.5, color: '#7c8a82' }}>📷 {p.photos.length}</span>}
          </div>
        ))}
      </div>

      {!shared && <NotifyCard data={data} token={token} preview={preview} />}
      {!shared && <ContactsCard data={data} token={token} preview={preview} />}

      {!shared && onJunk && (
        <button onClick={onJunk} style={{ ...btnPrimary, background: '#2f6db0', padding: '13px 0', fontSize: 14.5, borderRadius: 12 }}>🛻 Order a junk pickup</button>
      )}
      {!shared && <button onClick={() => go('request')} style={{ ...btnPrimary, padding: '13px 0', fontSize: 14.5, borderRadius: 12 }}>+ Request service</button>}

      {/* property managers: view-only link for their homeowners */}
      {onShare && (
        <div style={{ ...card, display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
          <div style={{ flex: 1, minWidth: 200 }}>
            <div style={{ fontWeight: 700, fontSize: 13.5 }}>Managing this for a homeowner?</div>
            <div style={{ fontSize: 12, color: '#7c8a82', marginTop: 2 }}>Share a view-only link — they see pickups and photos, never your billing.</div>
          </div>
          <button onClick={onShare} style={{ ...btnGhost, flex: 'none' }}>Copy view-only link</button>
        </div>
      )}
    </div>
  )
}

// ---- Notification prefs ---------------------------------------------------------
// Client-managed channels (Texts / App notifications / Email). Re-enabling
// Texts also clears the email-unsubscribe master opt-out (portal fn).
function NotifyCard({ data, token, preview }) {
  const prefs0 = data.notify_prefs || { sms: true, push: true, email: true, opted_out: false }
  const [prefs, setPrefs] = useState(prefs0)
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')

  async function toggle(ch) {
    if (preview || busy) return
    const before = prefs
    const next = { ...prefs, [ch]: !prefs[ch] }
    setPrefs(next)
    setBusy(true)
    setErr('')
    try {
      await portalApi({ action: 'set_notify_prefs', token, [ch]: next[ch] })
      if (ch === 'sms' && next.sms) setPrefs((p) => ({ ...p, opted_out: false }))
    } catch (e) {
      setPrefs(before)
      setErr(e.message || String(e))
    } finally {
      setBusy(false)
    }
  }

  const row = (key, icon, label, hint) => (
    <div style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '9px 0', borderTop: '1px solid #f0f2ef' }}>
      <span style={{ fontSize: 15, flex: 'none' }}>{icon}</span>
      <div style={{ flex: 1, minWidth: 0 }}>
        <div style={{ fontSize: 13, fontWeight: 600 }}>{label}</div>
        <div style={{ fontSize: 11.5, color: '#9aa69e' }}>{hint}</div>
      </div>
      <button
        onClick={() => toggle(key)}
        disabled={busy || preview}
        style={{ flex: 'none', background: prefs[key] ? '#e7f1eb' : '#f0f2ef', color: prefs[key] ? GREEN : '#9aa69e', border: `1px solid ${prefs[key] ? '#cfe5d8' : '#e0e4e0'}`, borderRadius: 20, padding: '5px 13px', fontSize: 12, fontWeight: 700, cursor: preview ? 'default' : 'pointer', opacity: busy ? 0.6 : 1 }}
      >{prefs[key] ? 'On' : 'Off'}</button>
    </div>
  )

  return (
    <div style={card}>
      <div style={{ fontWeight: 700, fontSize: 14 }}>🔔 Notifications</div>
      <div style={{ fontSize: 12, color: '#9aa69e', marginTop: 2, marginBottom: 4 }}>
        How we keep you posted about pickups and service. When app notifications are on, they take the place of arrival/completion texts.
      </div>
      {prefs.opted_out && (
        <div style={{ background: '#faf3e2', color: '#8a6414', borderRadius: 9, padding: '8px 11px', fontSize: 12, marginTop: 6 }}>
          You're unsubscribed from service notifications (email link). Turn <b>Texts</b> back on below to re-enable everything.
        </div>
      )}
      {row('sms', '📱', 'Texts', 'Arrival & completion text messages')}
      {row('push', '🔔', 'App notifications', 'Alerts in the app — sign in once and allow notifications')}
      {row('email', '✉️', 'Email', 'Service and invoice emails')}
      {err && <div style={{ color: '#c0492f', fontSize: 12, marginTop: 6 }}>Couldn't save — {err}</div>}
    </div>
  )
}

// Extra contact points (mig 0088) — secondary phones/emails that should also
// get arrival/complete notifications. Clients add/remove them here; staff can
// too, from the client record in the CRM.
function ContactsCard({ data, token, preview }) {
  const [contacts, setContacts] = useState(data.contacts || [])
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')
  const [kind, setKind] = useState('phone')
  const [value, setValue] = useState('')
  const [notify, setNotify] = useState(true)

  async function run(action, body, apply) {
    if (preview || busy) return
    setBusy(true)
    setErr('')
    try {
      await portalApi({ action, token, ...body })
      if (apply) setContacts(apply)
      else {
        const fresh = await portalApi({ action: 'data', token })
        setContacts(fresh.contacts || [])
      }
    } catch (e) {
      setErr(e.message || String(e))
    } finally {
      setBusy(false)
    }
  }

  const add = (e) => {
    e.preventDefault()
    if (!value.trim()) return
    const v = value.trim()
    setContacts((cur) => {
      const existing = cur.find((c) => c.kind === kind && c.value.toLowerCase() === v.toLowerCase())
      if (existing) return cur.map((c) => (c.id === existing.id ? { ...c, notify } : c))
      return [...cur, { id: `tmp-${Date.now()}`, kind, value: v, notify }]
    })
    run('add_contact', { kind, value: v, notify }, (cur) => cur.map((c) => (String(c.id).startsWith('tmp-') && c.value === v && c.kind === kind ? { ...c, id: c.id } : c)))
    setValue('')
    setNotify(true)
  }

  return (
    <div style={card}>
      <div style={{ fontWeight: 700, fontSize: 14 }}>👥 Additional contacts</div>
      <div style={{ fontSize: 12, color: '#9aa69e', marginTop: 2, marginBottom: 6 }}>
        Other phones or emails that should get service notifications — a spouse, office manager, or backup contact.
      </div>
      {contacts.map((c) => (
        <div key={c.id} style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '8px 0', borderTop: '1px solid #f0f2ef' }}>
          <span style={{ flex: 'none', fontSize: 10, fontWeight: 800, color: c.kind === 'phone' ? '#155e9c' : '#1f7a4d', background: c.kind === 'phone' ? '#e8f0fa' : '#e7f1eb', padding: '2px 7px', borderRadius: 5 }}>{c.kind === 'phone' ? 'PHONE' : 'EMAIL'}</span>
          <span style={{ flex: 1, minWidth: 0, fontSize: 13, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{c.value}</span>
          <button
            onClick={() => run('set_contact_notify', { contact_id: c.id, notify: !c.notify }, (cur) => cur.map((x) => (x.id === c.id ? { ...x, notify: !x.notify } : x)))}
            disabled={busy || preview}
            style={{ flex: 'none', background: c.notify ? '#e7f1eb' : '#f0f2ef', color: c.notify ? GREEN : '#9aa69e', border: `1px solid ${c.notify ? '#cfe5d8' : '#e0e4e0'}`, borderRadius: 20, padding: '4px 11px', fontSize: 11.5, fontWeight: 700, cursor: preview ? 'default' : 'pointer', opacity: busy ? 0.6 : 1 }}
          >{c.notify ? 'Notified' : 'Muted'}</button>
          <button onClick={() => run('remove_contact', { contact_id: c.id }, (cur) => cur.filter((x) => x.id !== c.id))} disabled={busy || preview} title="Remove" style={{ flex: 'none', background: 'none', border: 'none', color: '#c0492f', fontSize: 13, fontWeight: 700, cursor: preview ? 'default' : 'pointer', opacity: busy ? 0.6 : 1 }}>✕</button>
        </div>
      ))}
      {!contacts.length && <div style={{ fontSize: 12.5, color: '#9aa69e', padding: '6px 0', borderTop: '1px solid #f0f2ef' }}>No additional contacts yet.</div>}
      <form onSubmit={add} style={{ display: 'flex', gap: 6, marginTop: 10, flexWrap: 'wrap' }}>
        <select value={kind} onChange={(e) => setKind(e.target.value)} disabled={busy || preview} style={{ fontSize: 13, padding: '7px 8px', borderRadius: 8, border: '1px solid #dde2dd', background: '#fff' }}>
          <option value="phone">Phone</option>
          <option value="email">Email</option>
        </select>
        <input value={value} onChange={(e) => setValue(e.target.value)} placeholder={kind === 'phone' ? '(904) 555-0100' : 'name@email.com'} disabled={busy || preview} style={{ flex: 1, minWidth: 130, fontSize: 13, padding: '7px 10px', borderRadius: 8, border: '1px solid #dde2dd' }} />
        <label style={{ display: 'flex', alignItems: 'center', gap: 4, fontSize: 12, color: '#5d6b63' }}>
          <input type="checkbox" checked={notify} onChange={(e) => setNotify(e.target.checked)} disabled={busy || preview} />
          Notify
        </label>
        <button type="submit" disabled={busy || preview || !value.trim()} style={{ flex: 'none', background: GREEN, color: '#fff', border: 'none', borderRadius: 8, padding: '7px 13px', fontSize: 12.5, fontWeight: 700, cursor: preview ? 'default' : 'pointer', opacity: busy || !value.trim() ? 0.6 : 1 }}>{busy ? '…' : 'Add'}</button>
      </form>
      {err && <div style={{ color: '#c0492f', fontSize: 12, marginTop: 6 }}>Couldn't save — {err}</div>}
    </div>
  )
}

// ---- Pickups -------------------------------------------------------------------
function PickupsTab({ data }) {
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
      {!data.pickups.length && <div style={{ ...card, textAlign: 'center', color: '#9aa69e', fontSize: 13 }}>No service visits in the last 90 days.</div>}
      {data.pickups.map((p, i) => (
        <div key={i} style={card}>
          <div style={{ display: 'flex', alignItems: 'baseline', gap: 8, flexWrap: 'wrap' }}>
            <span style={{ fontWeight: 700, fontSize: 14 }}>{fmtD(p.date)}</span>
            <span style={{ fontSize: 12.5, color: '#7c8a82' }}>{p.address}</span>
            <span style={{ flex: 1 }} />
            <span style={{ fontSize: 12, color: GREEN, fontWeight: 600 }}>
              {p.checked_out ? `Serviced ${fmtDT(p.checked_in)} – ${fmtDT(p.checked_out)}` : `Arrived ${fmtDT(p.checked_in)}`}
            </span>
          </div>
          {p.excess && (
            <div style={{ marginTop: 8, background: '#faf3e2', color: '#8a6414', borderRadius: 9, padding: '8px 11px', fontSize: 12.5 }}>
              ⚠ Over usual volume{p.excess.note ? ` — ${p.excess.note}` : ''}
              {p.excess.amount != null
                ? ` · additional charge ${money(p.excess.amount)} (added to your invoice)`
                : p.excess.status !== 'dismissed' ? ' · under review' : ''}
            </div>
          )}
          {p.photos.length > 0 && (
            <div style={{ display: 'flex', gap: 8, marginTop: 10, flexWrap: 'wrap' }}>
              {p.photos.map((ph, j) => (
                <a key={j} href={ph.url} target="_blank" rel="noreferrer">
                  <img src={ph.url} alt="pickup" style={{ width: 92, height: 92, objectFit: 'cover', borderRadius: 9, border: '1px solid #e6eae6' }} />
                </a>
              ))}
            </div>
          )}
        </div>
      ))}
    </div>
  )
}

// ---- Photos --------------------------------------------------------------------
// Every photo we have for this client, grouped per visit — driver service
// photos (all time, with date/address/service/visit-note) merged with the
// staff "address file" photos. Falls back to the old list for old payloads.
function PhotosTab({ data }) {
  const photos = data.photos || data.property_photos || []
  const groups = []
  for (const p of photos) {
    const key = `${String(p.date || '').slice(0, 10)}|${p.address || ''}`
    let g = groups.find((x) => x.key === key)
    if (!g) { g = { key, date: p.date, address: p.address, service: '', note: '', items: [] }; groups.push(g) }
    if (p.service && !g.service) g.service = p.service
    if (p.note && !g.note) g.note = p.note
    g.items.push(p)
  }
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
      {!photos.length && <div style={{ ...card, textAlign: 'center', color: '#9aa69e', fontSize: 13 }}>No photos yet — photos from your services appear here after each visit.</div>}
      {groups.map((g) => (
        <div key={g.key} style={card}>
          <div style={{ display: 'flex', alignItems: 'baseline', gap: 8, flexWrap: 'wrap' }}>
            <span style={{ fontWeight: 700, fontSize: 13.5 }}>{fmtD(g.date)}</span>
            <span style={{ fontSize: 12.5, color: '#7c8a82', flex: 1, minWidth: 0, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{g.address}</span>
            {g.service && <span style={chip('#e7f1eb', GREEN)}>{g.service}</span>}
          </div>
          {g.note && <div style={{ fontSize: 13, color: '#5d6b63', marginTop: 6 }}>📝 {g.note}</div>}
          <div style={{ display: 'flex', gap: 8, marginTop: 10, flexWrap: 'wrap' }}>
            {g.items.filter((p) => p.url).map((p, j) => (
              <a key={j} href={p.url} target="_blank" rel="noreferrer">
                <img src={p.url} alt="service" style={{ width: 104, height: 104, objectFit: 'cover', borderRadius: 10, border: '1px solid #e6eae6' }} />
              </a>
            ))}
          </div>
        </div>
      ))}
    </div>
  )
}

// ---- Estimates (invoice-style documents you accept or decline) -------------
function QuotesTab({ data, token, preview, onChanged }) {
  const [busyId, setBusyId] = useState(null)
  const [noteFor, setNoteFor] = useState(null) // estimate id with the note box open
  const [note, setNote] = useState('')
  const [err, setErr] = useState('')

  async function respond(q, response) {
    if (preview) return
    setBusyId(q.id)
    setErr('')
    try {
      await portalApi({ action: 'quote_respond', token, quote_id: q.id, response, note: noteFor === q.id ? note : '' })
      setNoteFor(null); setNote('')
      await onChanged()
    } catch (e) { setErr(e.message || String(e)) }
    setBusyId(null)
  }

  const company = {
    name: data.company?.name,
    logoUrl: data.company?.logo_url,
    phone: data.company?.phone,
    email: data.company?.email,
    address: data.company?.address,
    terms: data.company?.terms,
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
      {err && <div style={{ background: '#fbeae6', color: '#c0492f', borderRadius: 9, padding: '9px 12px', fontSize: 13 }}>{err}</div>}
      {!data.quotes.length && <div style={{ ...card, textAlign: 'center', color: '#9aa69e', fontSize: 13 }}>No estimates yet. When we send you one it'll show up here to accept or decline.</div>}
      {data.quotes.map((q) => (
        <EstimateDoc
          key={q.id}
          estimate={{
            number: q.number,
            title: q.title,
            status: q.status,
            lineItems: (q.line_items || []).map((li) => ({
              title: li.title || '',
              description: li.description || '',
              quantity: Number(li.quantity || 1),
              unitPrice: Number(li.unit_price || 0),
              amount: Number(li.amount ?? Number(li.quantity || 1) * Number(li.unit_price || 0)),
            })),
            subtotal: q.subtotal,
            total: q.total,
            notes: q.notes,
            sentAt: q.sent_at,
            createdAt: q.created_at,
            respondedAt: q.responded_at,
            responseNote: q.response_note,
          }}
          customer={{ name: data.customer?.name, email: data.customer?.email }}
          company={company}
        >
          {q.status === 'sent' ? (
            <>
              {noteFor === q.id && (
                <div style={{ flexBasis: '100%' }}>
                  <textarea
                    value={note} onChange={(e) => setNote(e.target.value)} rows={2}
                    placeholder="Optional note back to us — especially handy if you're declining…"
                    style={{ ...inputStyle, resize: 'vertical', fontFamily: 'inherit' }}
                  />
                </div>
              )}
              <button
                disabled={busyId === q.id || preview}
                title={preview ? 'Disabled in admin preview' : undefined}
                onClick={() => respond(q, 'approved')}
                style={{ ...btnPrimary, opacity: preview ? 0.55 : 1 }}
              >{busyId === q.id ? 'Working…' : '✓ Accept estimate'}</button>
              <button
                disabled={busyId === q.id || preview}
                title={preview ? 'Disabled in admin preview' : undefined}
                onClick={() => respond(q, 'declined')}
                style={{ background: '#fff', color: '#c0492f', border: '1px solid #eccfc7', borderRadius: 9, padding: '10px 18px', fontSize: 13.5, fontWeight: 700, cursor: 'pointer', opacity: preview ? 0.55 : 1 }}
              >Decline</button>
              {noteFor !== q.id && (
                <button onClick={() => setNoteFor(q.id)} style={{ background: 'none', border: 'none', color: '#7c8a82', fontSize: 13, cursor: 'pointer' }}>+ add a note</button>
              )}
            </>
          ) : (
            <button onClick={() => printInvoiceDoc(q.number, 'Estimate')} style={{ background: '#fff', border: '1px solid #cfe0d5', color: GREEN, borderRadius: 9, padding: '10px 15px', fontSize: 13, fontWeight: 600, cursor: 'pointer' }}>⬇ Download PDF</button>
          )}
        </EstimateDoc>
      ))}
    </div>
  )
}

// ---- Invoices ------------------------------------------------------------------
function InvoicesTab({ data, onPay, onView }) {
  const payment = data.payment || {}
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
      {payment.saved && (
        <div style={{ background: '#e7f1eb', color: GREEN, borderRadius: 10, padding: '9px 13px', fontSize: 12.5, fontWeight: 600 }}>
          Autopay is on — open invoices are charged to your {(payment.brand || 'saved').toUpperCase()} ••{payment.last4} at the start of each month.
        </div>
      )}
      {!data.invoices.length && <div style={{ ...card, textAlign: 'center', color: '#9aa69e', fontSize: 13 }}>No invoices yet.</div>}
      {data.invoices.map((inv, i) => {
        const docUrl = inv.payment_url || inv.stripe_payment_url
        return (
          // Randy 2026-11-30: the whole row opens the invoice document — paid
          // invoices included (the old PDF link only existed when a pay link
          // did, so e.g. INV-1329 was completely unviewable).
          <div key={i} onClick={() => onView && onView(inv.id)} title="View this invoice" style={{ ...card, display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', cursor: 'pointer' }}>
            <div>
              <div style={{ fontWeight: 700, fontSize: 14, color: GREEN, textDecoration: 'underline', textUnderlineOffset: 3 }}>{inv.number}</div>
              <div style={{ fontSize: 12, color: '#7c8a82' }}>
                {inv.due_date ? `Due ${fmtD(inv.due_date)}` : fmtD(inv.issue_date)}
                {inv.status === 'paid' && Number(inv.tip_amount) > 0 ? ` · tipped ${money(inv.tip_amount)}` : ''}
              </div>
            </div>
            <span style={{ flex: 1 }} />
            <div style={{ fontWeight: 800, fontSize: 15 }}>{money(inv.total)}</div>
            {inv.status === 'paid' ? (
              <span style={chip('#e7f1eb', GREEN)}>PAID</span>
            ) : docUrl ? (
              <button onClick={(e) => { e.stopPropagation(); onPay && onPay(inv.id) }} style={{ ...btnPrimary, padding: '8px 16px' }}>Pay now</button>
            ) : (
              <span style={chip('#faf3e2', '#8a6414')}>OPEN</span>
            )}
            {docUrl && (
              <a
                href={docUrl}
                target="_blank"
                rel="noreferrer"
                onClick={(e) => e.stopPropagation()}
                title="View the invoice and download it as a PDF"
                style={{ ...btnGhost, padding: '8px 13px', textDecoration: 'none', display: 'inline-block' }}
              >⬇ PDF</a>
            )}
          </div>
        )
      })}
    </div>
  )
}

// ---- Invoice document (click-to-view from the Invoices tab) ---------------------
// Fetches the same public pay_info payload the standalone pay page uses (the
// slug + invoice id pair is the bearer), so it works for ANY invoice — old
// ones with no stored payment_url/PDF included. Read-only; paying still
// happens on the Pay screen. Rendering mirrors PayPage's docCard.
function InvoiceDocTab({ invoiceId, slug, preview, onPay, onDone }) {
  const [info, setInfo] = useState(null)
  const [loadErr, setLoadErr] = useState('')

  useEffect(() => {
    setInfo(null)
    setLoadErr('')
    if (!invoiceId || !slug) return
    portalApi({ action: 'pay_info', slug, invoice_id: invoiceId })
      .then((d) => {
        setInfo(d)
        // First-open tracking for the staff Billing run tab — best-effort.
        // Staff portal preview must NOT mark the client's invoice as viewed.
        if (!preview && d?.invoice?.id && d.invoice.status !== 'void') markInvoiceViewed(d.invoice.id).catch(() => {})
      })
      .catch((e) => setLoadErr(e.message || String(e)))
  }, [invoiceId, slug, preview])

  if (!invoiceId) return null
  if (loadErr) {
    return (
      <div style={{ ...card, textAlign: 'center', color: '#c0492f', fontSize: 13.5 }}>
        {loadErr}{' '}
        <button onClick={onDone} style={{ color: GREEN, background: 'none', border: 'none', cursor: 'pointer', fontWeight: 600 }}>Back to invoices</button>
      </div>
    )
  }
  if (!info) return <div style={{ ...card, textAlign: 'center', color: '#9aa69e' }}>Loading…</div>

  const inv = info.invoice
  const isPaid = inv.status === 'paid'
  const payable = !preview && inv.status !== 'paid' && inv.status !== 'void' && info.payment?.available
  const terms = info.terms || info.company?.terms

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
      <div className="print-hide" style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
        <button onClick={onDone} style={{ ...btnGhost, padding: '8px 14px' }}>‹ Invoices</button>
        <span style={{ flex: 1 }} />
        {payable && (
          <button onClick={() => onPay && onPay(inv.id)} style={{ ...btnPrimary, padding: '8px 16px' }}>Pay {money(inv.total)}</button>
        )}
        <button onClick={() => printInvoiceDoc(inv.number)} style={{ background: '#fff', border: '1px solid #cfe0d5', color: GREEN, borderRadius: 9, padding: '8px 14px', fontSize: 12.5, fontWeight: 700, cursor: 'pointer' }}>⬇ Download PDF</button>
      </div>

      <div className="print-doc" style={{ ...card, padding: 0, overflow: 'hidden' }}>
        {/* masthead: logo + business name (left) · contact info (right) */}
        <div style={{ padding: '16px 18px 12px', display: 'flex', alignItems: 'flex-start', gap: 12 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, flex: 1, minWidth: 0 }}>
            {info?.company?.logo_url ? (
              <img src={info.company.logo_url} alt="logo" style={{ width: 46, height: 46, borderRadius: 10, objectFit: 'cover', border: '1px solid #e6eae6' }} />
            ) : (
              <div style={{ width: 46, height: 46, borderRadius: 10, background: GREEN, color: '#fff', display: 'flex', alignItems: 'center', justifyContent: 'center', fontWeight: 800, fontSize: 20, flex: 'none' }}>
                {(info?.company?.name || 'V')[0]}
              </div>
            )}
            <div style={{ fontWeight: 800, fontSize: 15.5, minWidth: 0 }}>{info?.company?.name || 'Valet Waste FL'}</div>
          </div>
          {(info?.company?.phone || info?.company?.email || info?.company?.address) && (
            <div style={{ textAlign: 'right', fontSize: 11, color: '#7c8a82', lineHeight: 1.55, flex: 'none' }}>
              {info.company.phone && <div>{info.company.phone}</div>}
              {info.company.email && <div>{info.company.email}</div>}
              {info.company.address && <div>{info.company.address}</div>}
            </div>
          )}
        </div>
        <div style={{ height: 4, background: `linear-gradient(90deg, ${GREEN}, #2ea56b)` }} />

        {/* title + number · bill to */}
        <div style={{ padding: '14px 18px 4px', display: 'flex', gap: 14, flexWrap: 'wrap', alignItems: 'flex-start' }}>
          <div style={{ flex: 1, minWidth: 140 }}>
            <div style={{ fontSize: 20, fontWeight: 800, letterSpacing: '.04em', color: '#15281d' }}>
              INVOICE
              {isPaid && <span style={{ fontSize: 10.5, letterSpacing: '.08em', color: '#fff', background: GREEN, borderRadius: 6, padding: '3px 8px', marginLeft: 9, verticalAlign: '3px' }}>PAID ✓</span>}
            </div>
            <div style={{ fontSize: 12.5, color: '#5d6b63', marginTop: 2 }}>{inv.number}</div>
            <div style={{ fontSize: 11.5, color: '#9aa69e', marginTop: 5 }}>
              {inv.issue_date ? `Issued ${fmtD(inv.issue_date)}` : ''}{inv.due_date ? ` · Due ${fmtD(inv.due_date)}` : ''}
            </div>
          </div>
          <div style={{ minWidth: 150 }}>
            <div style={{ fontSize: 9.5, letterSpacing: '.1em', color: '#9aa69e', marginBottom: 3, fontWeight: 600 }}>BILL TO</div>
            <div style={{ fontWeight: 700, fontSize: 13.5 }}>{info.customer_name}</div>
            {info.customer_email && <div style={{ fontSize: 11.5, color: '#5d6b63', marginTop: 2 }}>{info.customer_email}</div>}
            {info.customer_phone && <div style={{ fontSize: 11.5, color: '#5d6b63', marginTop: 2 }}>{info.customer_phone}</div>}
          </div>
        </div>

        {/* line items */}
        {(inv.items || []).length > 0 && (
          <div style={{ padding: '12px 18px 0' }}>
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 34px 62px 68px', gap: 6, padding: '7px 8px', fontSize: 9.5, letterSpacing: '.08em', color: '#fff', background: GREEN, borderRadius: 8, fontWeight: 600 }}>
              <div>DESCRIPTION</div><div style={{ textAlign: 'center' }}>QTY</div><div style={{ textAlign: 'right' }}>PRICE</div><div style={{ textAlign: 'right' }}>AMOUNT</div>
            </div>
            {inv.items.map((it, i) => (
              <div key={i} style={{ display: 'grid', gridTemplateColumns: '1fr 34px 62px 68px', gap: 6, padding: '8px 8px', borderBottom: '1px solid #f5f6f4', alignItems: 'start' }}>
                <div style={{ fontSize: 12, color: '#1a2420' }}>
                  {it.title ? <div style={{ fontWeight: 700, fontSize: 12.5, marginBottom: 1 }}>{it.title}</div> : null}
                  {it.description ? <RichText text={it.description} style={{ fontSize: 12, color: '#1a2420' }} /> : (it.title ? null : '—')}
                  {it.note ? <div style={{ fontSize: 11, color: '#7c8a82', fontStyle: 'italic', marginTop: 3 }}>📝 {it.note}</div> : null}
                  {(it.photos || []).length > 0 && (
                    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: 6, marginTop: 7 }}>
                      {it.photos.map((u, ui) => (
                        <a key={ui} href={u} target="_blank" rel="noreferrer" title="Proof of service — tap to enlarge">
                          <img src={u} alt="Service photo" style={{ width: '100%', aspectRatio: '1', objectFit: 'cover', borderRadius: 8, border: '1px solid #e6ece8', display: 'block' }} />
                        </a>
                      ))}
                    </div>
                  )}
                </div>
                <div style={{ textAlign: 'center', fontSize: 12, color: '#5d6b63', paddingTop: 1 }}>{it.quantity}</div>
                <div style={{ textAlign: 'right', fontSize: 12, color: '#5d6b63', paddingTop: 1 }}>{money(it.unit_price)}</div>
                <div style={{ textAlign: 'right', fontSize: 12, fontWeight: 600, paddingTop: 1 }}>{money(it.amount)}</div>
              </div>
            ))}
            {Number(inv.discount) > 0 && (
              <div style={{ display: 'flex', gap: 10, padding: '6px 8px', fontSize: 12 }}>
                <div style={{ flex: 1, color: GREEN }}>Discount</div>
                <div style={{ color: GREEN }}>– {money(inv.discount)}</div>
              </div>
            )}
          </div>
        )}

        {/* total */}
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '12px 18px 14px' }}>
          <div style={{ fontSize: 11, color: '#9aa69e' }}>Subtotal {money(inv.subtotal)}</div>
          <span style={{ flex: 1 }} />
          <div style={{ fontSize: 12.5, color: '#5d6b63' }}>Total due</div>
          <div style={{ fontWeight: 800, fontSize: 21 }}>{money(inv.total)}</div>
        </div>

        {/* manually attached service photos (not tied to a specific line) */}
        {(inv.attached_photos || []).length > 0 && (
          <div style={{ margin: '0 18px', padding: '12px 0 14px', borderTop: '1px solid #f0f2ef' }}>
            <div style={{ fontSize: 9.5, letterSpacing: '.1em', color: '#9aa69e', margin: '4px 0 8px', fontWeight: 600 }}>SERVICE PHOTOS</div>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: 6 }}>
              {inv.attached_photos.map((p, i) => (
                <div key={i}>
                  <a href={p.url} target="_blank" rel="noreferrer">
                    <img src={p.url} alt="Service photo" style={{ width: '100%', aspectRatio: '1', objectFit: 'cover', borderRadius: 8, border: '1px solid #e6ece8', display: 'block' }} />
                  </a>
                  {(p.taken_on || p.note) ? <div style={{ fontSize: 9.5, color: '#9aa69e', marginTop: 3 }}>{[p.taken_on, p.note].filter(Boolean).join(' — ')}</div> : null}
                </div>
              ))}
            </div>
          </div>
        )}

        {/* notes + terms */}
        {(inv.notes || terms) && (
          <div style={{ margin: '0 18px', padding: '0 0 14px', borderTop: '1px solid #f0f2ef' }}>
            {inv.notes && (
              <>
                <div style={{ fontSize: 9.5, letterSpacing: '.1em', color: '#9aa69e', margin: '12px 0 4px', fontWeight: 600 }}>NOTES</div>
                <RichText text={inv.notes} style={{ fontSize: 12, color: '#5d6b63' }} />
              </>
            )}
            {terms && (
              <>
                <div style={{ fontSize: 9.5, letterSpacing: '.1em', color: '#9aa69e', margin: '12px 0 4px', fontWeight: 600 }}>TERMS &amp; CONDITIONS</div>
                <RichText text={terms} style={{ fontSize: 11, color: '#7c8a82' }} />
              </>
            )}
          </div>
        )}
      </div>
    </div>
  )
}

// ---- Payments (saved card + 5th-week-free) ---------------------------------------
// Inline Runner.js card form (Run Merchant). Card data is tokenized in an
// iframe Runner owns — only the account_token + expiry reach our backend.
function PaymentsTab({ data, token, preview, onChanged, setNotice }) {
  const payment = data.payment || {}
  const [consent, setConsent] = useState(false)
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')
  const [zip, setZip] = useState('') // card's billing zip — required (surcharge-enabled MID)
  const [fixZip, setFixZip] = useState('') // saved-card-missing-zip banner field
  const [fixBusy, setFixBusy] = useState(false)
  const [runnerReady, setRunnerReady] = useState(false)
  const [formKey, setFormKey] = useState(0) // bump = remount the Runner form
  const runnerRef = useRef(null)
  const formRef = useRef(null)

  // Mount the Runner.js iframe fields once we have the public key/mid.
  useEffect(() => {
    if (preview || !payment.available || !payment.publicKey || !formRef.current) return
    let cancelled = false
    loadRunner().then((Runner) => {
      if (cancelled || !formRef.current) return
      const r = new Runner()
      r.init({
        element: '#run-form',
        publicKey: payment.publicKey,
        mid: payment.mid,
        env: payment.env === 'uat' ? 'staging' : 'production',
        useExpiry: true,
        useCvv: true,
      })
      runnerRef.current = r
      setRunnerReady(true)
    }).catch((e) => setErr(e.message || String(e)))
    return () => { cancelled = true; runnerRef.current = null }
  }, [preview, payment.available, payment.publicKey, payment.mid, payment.env, formKey])

  // Runner's fields are single-use (a tokenize consumes them even when the
  // save fails) — remount the container to recover; there's no reset() API.
  function resetCardForm() {
    runnerRef.current = null
    setRunnerReady(false)
    setFormKey((k) => k + 1)
  }

  async function saveCard() {
    if (preview || !runnerRef.current) return
    if (!consent) { setErr('Please check the box agreeing to automatic monthly charges first.'); return }
    if (!/^\d{5}(-\d{4})?$/.test(zip.trim())) { setErr('Please enter the 5-digit billing ZIP for your card.'); return }
    setBusy(true)
    setErr('')
    try {
      const res = await tokenizeCard(runnerRef.current)
      const saveTokErr = tokenizeError(res)
      if (saveTokErr) {
        console.warn('[save-card] tokenize error:', saveTokErr)
        throw new Error(`The card details couldn't be verified: ${saveTokErr}. Please re-check the number and try again.`)
      }
      if (!res || (!res.account_token && !res.token)) {
        console.warn('[save-card] empty tokenize response:', res)
        throw new Error("We couldn't read the card details. Please re-enter your card information and try again.")
      }
      await portalApi({
        action: 'save_card', token,
        account_token: res.account_token || res.token,
        expiration: res.expiry,
        cvn: res.cvv,
        zip: zip.trim(),
        consent,
      })
      setNotice(`✓ Your card is saved — autopay is on and your 5th pickup week is free.`)
      await onChanged()
    } catch (e) { setErr(e.message || String(e)); resetCardForm() }
    setBusy(false)
  }

  async function removeCard() {
    if (preview) return
    if (!window.confirm('Remove your saved card and turn off autopay? Months with 5 pickup weeks will bill all 5 again.')) return
    setBusy(true)
    setErr('')
    try {
      await portalApi({ action: 'remove_card', token })
      setNotice('Your saved card was removed and autopay is off.')
      await onChanged()
    } catch (e) { setErr(e.message || String(e)) }
    setBusy(false)
  }

  // Saved card predates the surcharge-era zip requirement — collect just the
  // zip (no card re-entry; it's sent along on future charges).
  async function saveCardZip() {
    if (preview) return
    if (!/^\d{5}(-\d{4})?$/.test(fixZip.trim())) { setErr('Please enter the 5-digit billing ZIP for your card.'); return }
    setFixBusy(true)
    setErr('')
    try {
      await portalApi({ action: 'update_card_zip', token, zip: fixZip.trim() })
      setNotice('✓ Billing ZIP saved — your automatic charges are all set.')
      await onChanged()
    } catch (e) { setErr(e.message || String(e)) }
    setFixBusy(false)
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
      {err && <div style={{ background: '#fbeae6', color: '#c0492f', borderRadius: 9, padding: '9px 12px', fontSize: 13 }}>{err}</div>}

      {!payment.saved ? (
        <>
          {/* 5th-week-free banner */}
          <div style={{ background: 'linear-gradient(150deg,#1f7a4d,#155e3a)', borderRadius: 15, padding: '18px 20px', color: '#fff' }}>
            <div style={{ fontSize: 18, fontWeight: 800 }}>🎉 Want your 5th week free?</div>
            <div style={{ fontSize: 13.5, color: '#cfe6d8', marginTop: 6, lineHeight: 1.55 }}>
              Save a payment method and in any month with 5 pickup weeks, the 5th one's on us —
              you only ever pay for 4. Your card is charged automatically at the start of each
              month for the previous month's invoices, so there's nothing to remember.
            </div>
          </div>

          <div style={card}>
            <div style={{ fontWeight: 700, fontSize: 14.5, marginBottom: 10 }}>Save a payment method</div>
            {!payment.available ? (
              <div style={{ background: '#faf3e2', color: '#8a6414', borderRadius: 9, padding: '9px 12px', fontSize: 13, marginBottom: 12 }}>
                Online card setup isn't available yet — please contact us to set up autopay.
              </div>
            ) : (
              <>
                {/* Runner.js owns #run-form's children — React must not render
                    inside it (breaks reconciliation → removeChild crash). */}
                <div ref={formRef}>
                  <div key={formKey} id="run-form" style={{ minHeight: 64, marginBottom: 4 }} />
                </div>
                {!runnerReady && <div style={{ color: '#9aa69e', fontSize: 12.5, padding: '0 2px 8px' }}>{preview ? 'Preview only — the secure card form loads just for the real customer, not in admin preview.' : 'Loading secure card form…'}</div>}
                <label style={{ display: 'block', fontSize: 12, color: '#5d6b63', fontWeight: 600, marginTop: 8, marginBottom: 5 }}>
                  Billing ZIP
                  <input
                    value={zip}
                    onChange={(e) => setZip(e.target.value)}
                    inputMode="numeric"
                    autoComplete="postal-code"
                    maxLength={10}
                    placeholder="e.g. 32082"
                    style={{ width: '100%', border: '1px solid #e6eae6', borderRadius: 9, padding: '11px 12px', fontSize: 16, outline: 'none', boxSizing: 'border-box', marginTop: 5, fontWeight: 400 }}
                  />
                </label>
                <label style={{ display: 'flex', gap: 10, alignItems: 'flex-start', fontSize: 13.5, color: '#3c4a42', lineHeight: 1.5, cursor: 'pointer', marginTop: 8 }}>
                  <input
                    type="checkbox" checked={consent} onChange={(e) => setConsent(e.target.checked)}
                    style={{ marginTop: 3, width: 16, height: 16, accentColor: GREEN }}
                  />
                  <span>
                    I'm OK with my saved card being <b>charged automatically at the start of each month</b> for
                    my open invoices. I can remove my card any time to turn this off.
                  </span>
                </label>
                <button
                  disabled={!consent || busy || preview || !runnerReady}
                  title={preview ? 'Disabled in admin preview' : !consent ? 'Check the box above first' : undefined}
                  onClick={saveCard}
                  style={{ ...btnPrimary, marginTop: 14, padding: '12px 22px', opacity: (!consent || preview || !runnerReady) ? 0.55 : 1 }}
                >{busy ? 'Saving…' : '🔒 Save payment method'}</button>
                <div style={{ fontSize: 11.5, color: '#9aa69e', marginTop: 10 }}>
                  Card details are entered in a secure Run Payments form — we never see or store your card number.
                  A 3% card-processing surcharge applies to credit card charges (debit cards are never surcharged).
                </div>
              </>
            )}
          </div>
        </>
      ) : (
        <>
          {payment.saved && !payment.zip && (
            <div style={{ background: '#faf3e2', border: '1px solid #ecd9a8', borderRadius: 12, padding: '14px 16px' }}>
              <div style={{ fontWeight: 700, fontSize: 14, color: '#8a6414' }}>One quick thing — your card's billing ZIP</div>
              <div style={{ fontSize: 13, color: '#8a6414', marginTop: 5, lineHeight: 1.5 }}>
                Card processing rules changed and we now need the billing ZIP on file for your saved card. It takes 5 seconds — no card re-entry needed.
              </div>
              <div style={{ display: 'flex', gap: 8, marginTop: 10 }}>
                <input
                  value={fixZip}
                  onChange={(e) => setFixZip(e.target.value)}
                  inputMode="numeric"
                  autoComplete="postal-code"
                  maxLength={10}
                  placeholder="Billing ZIP"
                  style={{ flex: 1, border: '1px solid #ecd9a8', borderRadius: 9, padding: '10px 12px', fontSize: 16, outline: 'none', background: '#fff' }}
                />
                <button
                  onClick={saveCardZip}
                  disabled={fixBusy || preview}
                  style={{ flex: 'none', background: '#8a6414', color: '#fff', border: 'none', borderRadius: 9, padding: '10px 16px', fontSize: 13, fontWeight: 700, cursor: 'pointer', opacity: fixBusy ? 0.6 : 1 }}
                >{fixBusy ? 'Saving…' : 'Save ZIP'}</button>
              </div>
            </div>
          )}
          <div style={card}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
              <div style={{ width: 46, height: 32, borderRadius: 6, background: '#15201b', color: '#fff', display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: 10.5, fontWeight: 800, letterSpacing: '.04em' }}>
                {(payment.brand || 'CARD').slice(0, 6).toUpperCase()}
              </div>
              <div style={{ flex: 1 }}>
                <div style={{ fontWeight: 700, fontSize: 15 }}>•••• •••• •••• {payment.last4}</div>
                <div style={{ fontSize: 12, color: GREEN, fontWeight: 600, marginTop: 2 }}>Autopay on — charged at the start of each month ✓</div>
              </div>
              <button
                disabled={busy || preview}
                title={preview ? 'Disabled in admin preview' : undefined}
                onClick={removeCard}
                style={{ ...btnGhost, color: '#c0492f', borderColor: '#eccfc7', opacity: preview ? 0.55 : 1 }}
              >Remove</button>
            </div>
          </div>
          <div style={{ background: '#e7f1eb', color: GREEN, borderRadius: 10, padding: '11px 14px', fontSize: 13, fontWeight: 600 }}>
            🎉 5th-week-free is active — months with 5 pickup weeks only bill 4.
          </div>
        </>
      )}
    </div>
  )
}

// ---- Pay an invoice (one-time charge via Runner.js) ------------------------------
// Fire-and-forget: report a pay-form failure (Runner.js form failed to load or
// tokenization rejected the details — i.e. BEFORE any charge attempt) so staff
// can diagnose "it wouldn't let me pay" reports from the activity log instead
// of guessing. Never blocks the UI. The payments fn's log_pay_event action
// writes one capped activity_log row, best-effort.
function reportPayFailure(invoiceId, method, stage, error) {
  if (!invoiceId) return
  supabase.functions.invoke('payments', {
    body: { action: 'log_pay_event', invoice_id: String(invoiceId), method, stage, error: String(error || '').slice(0, 500) },
  }).catch(() => {})
}

// Reached from an invoice pay link (/?pay_invoice=<id>) or the Invoices tab's
// "Pay now". Shows the invoice + a Runner.js card form; on success marks paid.
function PayInvoiceTab({ data, token, preview, onChanged, setNotice, onDone }) {
  const params = new URLSearchParams(typeof window !== 'undefined' ? window.location.search : '')
  const invoiceId = params.get('pay_invoice')
  const inv = (data.invoices || []).find((i) => String(i.id) === String(invoiceId))
  const payment = data.payment || {}
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')
  const [method, setMethod] = useState('card') // 'card' | 'ach' (bank account)
  const [runnerReady, setRunnerReady] = useState(false)
  const [saveCard, setSaveCard] = useState(false)
  const [tip, setTip] = useState(0) // dollars, customer-chosen; charged on top of inv.total
  // Card's billing zip — required on this surcharge-enabled MID. Prefilled
  // from the saved card's zip when the client already has one on file.
  const [zip, setZip] = useState(payment.zip || '')
  const [achType, setAchType] = useState('personal') // 'personal' (PPD) | 'business' (CCD) — payer picks; we can't detect it from bank numbers
  const [formKey, setFormKey] = useState(0) // bump = remount the Runner form
  const runnerRef = useRef(null)
  const formRef = useRef(null)

  // First-open tracking for the staff Billing run tab — best-effort. Fires for
  // the pay-link landing AND the Invoices tab's "Pay now" (same screen).
  useEffect(() => {
    if (inv?.id && inv.status !== 'void') markInvoiceViewed(inv.id).catch(() => {})
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [inv?.id])

  useEffect(() => {
    if (preview || !payment.available || !formRef.current) return
    // Cards tokenize against the card MID; ACH against the ACH MID with the
    // ISV public key — Runner renders whichever form the key+MID pair points
    // at, so mixing them silently renders the wrong form.
    const pk = method === 'ach' ? payment.ach?.publicKey : payment.publicKey
    const mid = method === 'ach' ? payment.ach?.mid : payment.mid
    if (!pk || !mid) { runnerRef.current = null; setRunnerReady(false); return }
    let cancelled = false
    loadRunner().then((Runner) => {
      if (cancelled || !formRef.current) return
      runnerRef.current = initRunnerForm(Runner, {
        element: '#run-pay-form',
        publicKey: pk,
        mid,
        env: payment.env === 'uat' ? 'staging' : 'production',
        method,
      })
      setRunnerReady(true)
    }).catch((e) => {
      const m = e.message || String(e)
      reportPayFailure(inv?.id, method, 'form_load', m)
      setErr(m)
    })
    return () => { cancelled = true; runnerRef.current = null }
  }, [preview, payment.available, payment.publicKey, payment.mid, payment.env, payment.ach?.publicKey, payment.ach?.mid, formKey, method])

  // Runner's fields are single-use (a tokenize consumes them) — remount the
  // container to recover; there's no reset() API.
  function resetCardForm() {
    runnerRef.current = null
    setRunnerReady(false)
    setFormKey((k) => k + 1)
  }

  async function pay() {
    if (preview || !runnerRef.current || !inv) return
    const isAch = method === 'ach'
    if (!isAch && !/^\d{5}(-\d{4})?$/.test(zip.trim())) { setErr('Please enter the 5-digit billing ZIP for your card.'); return }
    setBusy(true)
    setErr('')
    try {
      const t = await tokenizeCard(runnerRef.current)
      const tokErr = tokenizeError(t)
      if (tokErr) {
        console.warn('[portal-pay] tokenize error:', tokErr)
        reportPayFailure(inv?.id, method, 'tokenize', tokErr)
        throw new Error(`The ${isAch ? 'bank account' : 'card'} details couldn't be verified: ${tokErr}. Please re-check and try again.`)
      }
      if (!t || (!t.account_token && !t.token)) {
        console.warn('[portal-pay] empty tokenize response:', t)
        reportPayFailure(inv?.id, method, 'tokenize_empty', JSON.stringify(t))
        throw new Error(isAch
          ? "We couldn't read the bank account details. Please re-enter them and try again."
          : "We couldn't read the card details. Please re-enter your card information and try again.")
      }
      // charge_invoice lives in the `payments` edge function (not portal).
      const { data, error } = await supabase.functions.invoke('payments', {
        body: {
          action: 'charge_invoice',
          invoice_id: String(inv.id),
          payment_kind: isAch ? 'ach' : undefined,
          account_token: t.account_token || t.token,
          account_type: isAch ? achType : undefined,
          ...(isAch ? {} : { expiration: t.expiry, cvn: t.cvv, account_zip: zip.trim(), save_card: saveCard }),
          tip_amount: isAch ? 0 : tip,
        },
      })
      if (error) {
        let msg = error.message || String(error)
        try { const j = await error.context?.json?.(); if (j?.error) msg = j.error } catch (_e) { /* keep msg */ }
        throw new Error(msg)
      }
      const res = data
      if (res && res.queued) {
        // Run hasn't enabled bank payments yet — the token is parked server-
        // side and the charge auto-runs when they do. Reassure, don't error.
        setNotice(`✓ Bank details received — invoice ${inv.number} will be charged automatically as soon as bank payments reopen. There will be a short delay: your payment should be processed tomorrow, and we'll email your receipt once it clears. No need to re-enter anything.`)
        await onChanged()
        onDone && onDone()
      } else if (res && res.ok) {
        const charged = Number(res.charged ?? (Number(inv.total || 0) + Number(tip || 0)))
        const fee = Number(res.fee_amount) || 0
        setNotice(`✓ Payment of ${money(charged)} received — thank you!${isAch ? ' Your bank payment settles in 2–3 business days.' : ''}${Number(tip) > 0 ? ` (including a ${money(tip)} tip)` : ''}${fee > 0 ? ` Includes a ${money(fee)} credit card surcharge.` : ''}${res.saved ? ' Your card is saved for autopay.' : ''}`)
        await onChanged()
        onDone && onDone()
      } else if (res && res.declined) {
        resetCardForm()
        setErr(`${res.resp_text ? `${res.resp_text} — ` : ''}please re-enter your ${isAch ? 'bank account' : 'card'} details and try again.`)
      } else {
        resetCardForm()
        setErr((res && res.error) || 'Payment could not be completed.')
      }
    } catch (e) {
      setErr(e.message || String(e))
      resetCardForm()
    }
    setBusy(false)
  }

  if (!inv) {
    return <div style={{ ...card, textAlign: 'center', color: '#9aa69e', fontSize: 13 }}>This invoice isn't available. <button onClick={onDone} style={{ color: GREEN, background: 'none', border: 'none', cursor: 'pointer', fontWeight: 600 }}>Back to invoices</button></div>
  }
  if (inv.status === 'paid') {
    return (
      <div style={{ ...card, textAlign: 'center' }}>
        <div style={{ fontSize: 15, fontWeight: 700, color: GREEN }}>✓ Invoice {inv.number} is paid</div>
        <button onClick={onDone} style={{ ...btnGhost, marginTop: 12 }}>Back to invoices</button>
      </div>
    )
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
      {err && <div style={{ background: '#fbeae6', color: '#c0492f', borderRadius: 9, padding: '9px 12px', fontSize: 13 }}>{err}</div>}
      <div style={card}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          <div>
            <div style={{ fontWeight: 700, fontSize: 15 }}>Invoice {inv.number}</div>
            <div style={{ fontSize: 12, color: '#7c8a82' }}>{inv.due_date ? `Due ${fmtD(inv.due_date)}` : fmtD(inv.issue_date)}</div>
          </div>
          <span style={{ flex: 1 }} />
          <div style={{ fontWeight: 800, fontSize: 18 }}>{money(inv.total)}</div>
        </div>
      </div>
      <div style={card}>
        <div style={{ display: 'flex', gap: 6, marginBottom: 12 }}>
          {[['card', '💳 Card'], ...(ACH_ENABLED ? [['ach', '🏦 Bank account (ACH)']] : [])].map(([v, label]) => (
            <button
              key={v}
              type="button"
              onClick={() => { if (!busy) { setMethod(v); setErr('') } }}
              style={{ flex: 1, cursor: 'pointer', fontSize: 13, fontWeight: 700, padding: '9px 8px', borderRadius: 9, border: `1px solid ${method === v ? GREEN : '#dde2dd'}`, background: method === v ? '#e7f1eb' : '#fff', color: method === v ? GREEN : '#5d6b63' }}
            >
              {label}
            </button>
          ))}
        </div>
        <div style={{ fontWeight: 700, fontSize: 14.5, marginBottom: 10 }}>{method === 'ach' ? 'Pay from your bank account' : 'Pay with card'}</div>
        {method === 'ach' && !payment.ach?.available && (
          <div style={{ background: '#faf3e2', border: '1px solid #ecd9a8', color: '#8a6414', borderRadius: 9, padding: '11px 13px', fontSize: 13, lineHeight: 1.55 }}>
            Bank account (ACH) payments are <b>temporarily unavailable</b> while we finish setting them up. Please pay by card — or contact us and we'll help you pay directly from your bank.
          </div>
        )}
        {method === 'ach' && !!payment.ach?.available && (
          <div style={{ marginBottom: 12 }}>
            <div style={{ fontSize: 12, color: '#5d6b63', fontWeight: 600, marginBottom: 5 }}>What kind of account is this?</div>
            <div style={{ display: 'flex', gap: 6 }}>
              {[['personal', '👤 Personal'], ['business', '🏢 Business']].map(([v, label]) => (
                <button
                  key={v}
                  type="button"
                  onClick={() => setAchType(v)}
                  style={{ flex: 1, cursor: 'pointer', fontSize: 13, fontWeight: 700, padding: '9px 8px', borderRadius: 9, border: `1px solid ${achType === v ? GREEN : '#dde2dd'}`, background: achType === v ? '#e7f1eb' : '#fff', color: achType === v ? GREEN : '#5d6b63' }}
                >
                  {label}
                </button>
              ))}
            </div>
            <div style={{ fontSize: 11, color: '#9aa69e', marginTop: 5 }}>Personal accounts debit as PPD; business accounts as CCD.</div>
          </div>
        )}
        {/* Runner.js owns #run-pay-form's children for BOTH methods — React must
            not render inside it (breaks reconciliation → removeChild crash).
            Runner renders CARD fields for the card key/MID and BANK fields for
            the ACH key/MID; the container remounts per method via the key. */}
        <div ref={formRef}>
          <div key={`${formKey}-${method}`} id="run-pay-form" style={{ minHeight: 64, marginBottom: 4 }} />
        </div>
        {!runnerReady && (method !== 'ach' ? !!payment.publicKey : !!payment.ach?.available) && (
          <div style={{ color: '#9aa69e', fontSize: 12.5, padding: '0 2px 8px' }}>{method === 'ach' ? 'Loading secure bank form…' : preview ? 'Preview only — the secure card form loads just for the real customer, not in admin preview.' : 'Loading secure card form…'}</div>
        )}
        {method === 'card' && (
          <>
            <label style={{ display: 'block', fontSize: 12, color: '#5d6b63', fontWeight: 600, marginTop: 8, marginBottom: 5 }}>
              Billing ZIP
              <input
                value={zip}
                onChange={(e) => setZip(e.target.value)}
                inputMode="numeric"
                autoComplete="postal-code"
                maxLength={10}
                placeholder="e.g. 32082"
                style={{ width: '100%', border: '1px solid #e6eae6', borderRadius: 9, padding: '11px 12px', fontSize: 16, outline: 'none', boxSizing: 'border-box', marginTop: 5, fontWeight: 400 }}
              />
            </label>
            {!payment.saved && (
              <label style={{ display: 'flex', gap: 10, alignItems: 'flex-start', fontSize: 13, color: '#3c4a42', lineHeight: 1.5, cursor: 'pointer', marginTop: 8 }}>
                <input type="checkbox" checked={saveCard} onChange={(e) => setSaveCard(e.target.checked)} style={{ marginTop: 3, width: 16, height: 16, accentColor: GREEN }} />
                <span>Save this card for autopay (charged automatically at the start of each month for open invoices).</span>
              </label>
            )}
            <TipPicker total={inv.total} tip={tip} setTip={setTip} green={GREEN} />
          </>
        )}
        {(() => {
          if (method === 'ach') {
            if (!payment.ach?.available) return null
            return (
              <>
                <button
                  disabled={busy || preview || !runnerReady}
                  onClick={pay}
                  style={{ ...btnPrimary, marginTop: 14, padding: '12px 22px', opacity: (busy || preview || !runnerReady) ? 0.55 : 1 }}
                >{busy ? 'Processing…' : `Pay ${money(inv.total)}`}</button>
                <div style={{ fontSize: 11.5, color: '#9aa69e', marginTop: 8 }}>
                  No card surcharge on bank payments. Your payment settles in 2–3 business days.
                </div>
              </>
            )
          }
          const payBase = Number(inv.total || 0) + Number(tip || 0)
          const payTotal = Math.round(payBase * 103) / 100 // + the 3% credit-card surcharge the gateway adds on top
          return (
            <>
              <button
                disabled={busy || preview || !runnerReady}
                onClick={pay}
                style={{ ...btnPrimary, marginTop: 14, padding: '12px 22px', opacity: (busy || preview || !runnerReady) ? 0.55 : 1 }}
              >{busy ? 'Processing…' : `Pay ${money(payTotal)}`}</button>
              <div style={{ fontSize: 11.5, color: '#9aa69e', marginTop: 8 }}>
                Includes a {money(payTotal - payBase)} credit card surcharge (3%) — debit cards aren't surcharged and pay {money(payBase)}.
              </div>
            </>
          )
        })()}
        <div style={{ fontSize: 11.5, color: '#9aa69e', marginTop: 10 }}>
          {method === 'ach'
            ? 'Bank details are entered in a secure Run Payments form — we never see or store your account number.'
            : 'Card details are entered in a secure Run Payments form — we never see or store your card number.'}
        </div>
      </div>
    </div>
  )
}

// ---- Request service --------------------------------------------------------------
// Photo attachments are resized in the browser (~1280px JPEG) and sent as data
// URLs; the portal fn uploads them to storage. File input works in the app's
// WebView too (native photo picker on iOS/Android).
const MAX_REQUEST_PHOTOS = 4

function fileToDataUrl(file) {
  return new Promise((resolve, reject) => {
    const fr = new FileReader()
    fr.onload = () => resolve(fr.result)
    fr.onerror = () => reject(new Error('Could not read that photo.'))
    fr.readAsDataURL(file)
  })
}

async function shrinkToDataUrl(dataUrl) {
  const img = new Image()
  await new Promise((res, rej) => { img.onload = res; img.onerror = rej; img.src = dataUrl })
  const max = 1280
  const scale = Math.min(1, max / Math.max(img.width || 1, img.height || 1))
  const w = Math.max(1, Math.round((img.width || max) * scale))
  const h = Math.max(1, Math.round((img.height || max) * scale))
  const c = document.createElement('canvas')
  c.width = w; c.height = h
  c.getContext('2d').drawImage(img, 0, 0, w, h)
  return c.toDataURL('image/jpeg', 0.82)
}

function RequestTab({ data, token, preview, onChanged, initialKind = 'extra_pickup' }) {
  const [kind, setKind] = useState(initialKind)
  const [selected, setSelected] = useState([])
  const [message, setMessage] = useState('')
  const [photos, setPhotos] = useState([]) // [{ dataUrl }]
  const [busy, setBusy] = useState(false)
  const [done, setDone] = useState(false)
  const [err, setErr] = useState('')
  // new_property (mig 0060): the structured answers asked when a client wants
  // another address added to their service.
  const [npAddress, setNpAddress] = useState('')
  const [npDays, setNpDays] = useState([])
  const [npFreq, setNpFreq] = useState('weekly')
  const [npNotes, setNpNotes] = useState('')
  // junk_removal (2026-11-21): structured junk-pickup order — items, timing,
  // access details for pricing. Details ride the same details-JSON channel as
  // new_property; a readable summary also lands in `message`.
  const [jkItems, setJkItems] = useState([])
  const [jkOther, setJkOther] = useState('')
  const [jkTiming, setJkTiming] = useState('asap')
  const [jkDate, setJkDate] = useState('')
  const [jkAccess, setJkAccess] = useState('')

  function toggleProp(id) {
    setSelected((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]))
  }

  function toggleNpDay(day) {
    setNpDays((prev) => (prev.includes(day) ? prev.filter((x) => x !== day) : [...prev, day]))
  }

  function toggleJkItem(item) {
    setJkItems((prev) => (prev.includes(item) ? prev.filter((x) => x !== item) : [...prev, item]))
  }

  async function addPhotos(files) {
    if (preview || !files?.length) return
    setErr('')
    const room = MAX_REQUEST_PHOTOS - photos.length
    const picked = [...files].filter((f) => f.type.startsWith('image/')).slice(0, room)
    if (!picked.length) return
    try {
      const shrunk = []
      for (const f of picked) shrunk.push(await shrinkToDataUrl(await fileToDataUrl(f)))
      setPhotos((prev) => [...prev, ...shrunk.map((dataUrl) => ({ dataUrl }))].slice(0, MAX_REQUEST_PHOTOS))
    } catch (e) {
      setErr(`Couldn't add those photos — ${e.message || e}. You can still send the request without them.`)
    }
  }

  async function submit(e) {
    e.preventDefault()
    if (preview) return
    if (kind === 'new_property') {
      if (!npAddress.trim()) { setErr('Add the address for the new property.'); return }
      if (!npDays.length) { setErr('Pick at least one service day.'); return }
    } else if (kind === 'junk_removal') {
      if (!jkItems.length && !jkOther.trim() && !message.trim() && !photos.length) {
        setErr('Tell us what needs collecting — tap the items below, or describe it in "Anything else".')
        return
      }
      if (jkTiming === 'date' && !jkDate) { setErr('Pick the date you need it gone by.'); return }
    } else if (!message.trim() && !photos.length) {
      if (!window.confirm('Send this request without a description? A note or photo helps us handle it faster.')) return
    }
    setBusy(true)
    setErr('')
    try {
      const details = kind === 'new_property'
        ? { address: npAddress.trim(), days: npDays, frequency: npFreq, notes: npNotes.trim() || null }
        : kind === 'junk_removal'
          ? {
              items: [...jkItems, ...(jkOther.trim() ? [jkOther.trim()] : [])],
              timing: jkTiming,
              date: jkTiming === 'date' ? jkDate : null,
              access: jkAccess.trim() || null,
              notes: message.trim() || null,
            }
          : undefined
      await portalApi({ action: 'request_service', token, kind, property_ids: selected, message: details ? (kind === 'junk_removal' ? junkSummary(details) : newPropertyMessage(details)) : message, photos: photos.map((p) => p.dataUrl), details })
      setDone(true)
      setMessage('')
      setSelected([])
      setPhotos([])
      setNpAddress(''); setNpDays([]); setNpFreq('weekly'); setNpNotes('')
      setJkItems([]); setJkOther(''); setJkTiming('asap'); setJkDate(''); setJkAccess('')
      await onChanged()
    } catch (e2) { setErr(e2.message || String(e2)) }
    setBusy(false)
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
      {done ? (
        <div style={{ ...card, textAlign: 'center' }}>
          <div style={{ fontSize: 28 }}>✅</div>
          <div style={{ fontWeight: 700, fontSize: 15, marginTop: 6 }}>Request sent!</div>
          <div style={{ fontSize: 13, color: '#7c8a82', marginTop: 4 }}>Our team has been notified and will follow up shortly.</div>
          <button onClick={() => setDone(false)} style={{ ...btnGhost, marginTop: 14 }}>Send another request</button>
        </div>
      ) : (
        <form onSubmit={submit} style={card}>
          <div style={{ fontWeight: 700, fontSize: 14.5, marginBottom: 12 }}>What do you need?</div>
          {err && <div style={{ background: '#fbeae6', color: '#c0492f', borderRadius: 9, padding: '9px 12px', fontSize: 13, marginBottom: 12 }}>{err}</div>}
          <div style={{ display: 'flex', gap: 7, flexWrap: 'wrap', marginBottom: 14 }}>
            {REQUEST_KINDS.map(([id, label]) => (
              <button type="button" key={id} onClick={() => setKind(id)} style={{ background: kind === id ? GREEN : '#fff', color: kind === id ? '#fff' : '#5d6b63', border: `1px solid ${kind === id ? GREEN : '#dde2dd'}`, borderRadius: 9, padding: '8px 13px', fontSize: 12.5, fontWeight: 600, cursor: 'pointer' }}>{label}</button>
            ))}
          </div>

          {kind === 'junk_removal' && (
            <>
              {data.properties.length > 0 && (
                <>
                  <div style={{ fontSize: 12.5, fontWeight: 600, color: '#5d6b63', marginBottom: 8 }}>Which address{data.properties.length > 1 ? 'es' : ''}? <span style={{ color: '#9aa69e', fontWeight: 400 }}>(optional)</span></div>
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 6, marginBottom: 14, maxHeight: 180, overflowY: 'auto' }}>
                    {data.properties.map((p) => (
                      <label key={p.id} style={{ display: 'flex', gap: 9, alignItems: 'center', fontSize: 13, cursor: 'pointer', padding: '6px 9px', background: selected.includes(p.id) ? '#e8f0fa' : '#f7f9f7', borderRadius: 8 }}>
                        <input type="checkbox" checked={selected.includes(p.id)} onChange={() => toggleProp(p.id)} style={{ accentColor: '#2f6db0' }} />
                        {p.address}
                      </label>
                    ))}
                  </div>
                </>
              )}

              <div style={{ fontSize: 12.5, fontWeight: 600, color: '#5d6b63', marginBottom: 8 }}>What needs collecting? <span style={{ color: '#9aa69e', fontWeight: 400 }}>(tap all that apply)</span></div>
              <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginBottom: 10 }}>
                {JUNK_ITEMS.map((item) => {
                  const on = jkItems.includes(item)
                  return (
                    <button key={item} type="button" onClick={() => toggleJkItem(item)} style={{ background: on ? '#2f6db0' : '#fff', color: on ? '#fff' : '#5d6b63', border: `1px solid ${on ? '#2f6db0' : '#dde2dd'}`, borderRadius: 9, padding: '9px 12px', fontSize: 13, fontWeight: 600, cursor: 'pointer' }}>{item}</button>
                  )
                })}
              </div>
              <input
                value={jkOther} onChange={(e) => setJkOther(e.target.value)}
                placeholder="Anything else? (optional — e.g. 'old swing set, two doors')"
                autoCapitalize="sentences" autoCorrect="on" spellCheck
                style={{ ...inputStyle, marginBottom: 14 }}
              />

              <div style={{ fontSize: 12.5, fontWeight: 600, color: '#5d6b63', marginBottom: 8 }}>When do you need it gone?</div>
              <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginBottom: 10 }}>
                {JUNK_TIMINGS.map(([id, label]) => {
                  const on = jkTiming === id
                  return (
                    <button key={id} type="button" onClick={() => setJkTiming(id)} style={{ background: on ? '#2f6db0' : '#fff', color: on ? '#fff' : '#5d6b63', border: `1px solid ${on ? '#2f6db0' : '#dde2dd'}`, borderRadius: 9, padding: '9px 12px', fontSize: 13, fontWeight: 600, cursor: 'pointer' }}>{label}</button>
                  )
                })}
              </div>
              {jkTiming === 'date' && (
                <input
                  type="date" value={jkDate} onChange={(e) => setJkDate(e.target.value)}
                  min={new Date().toISOString().slice(0, 10)}
                  style={{ ...inputStyle, marginBottom: 14 }}
                />
              )}

              <div style={{ fontSize: 12.5, fontWeight: 600, color: '#5d6b63', marginBottom: 8 }}>Access details <span style={{ color: '#9aa69e', fontWeight: 400 }}>(gate code, where the items are, anything that helps us price it)</span></div>
              <textarea
                value={jkAccess} onChange={(e) => setJkAccess(e.target.value)} rows={2}
                placeholder='e.g. "Side of the house by the gate — code 4417. Two flights of stairs from the driveway."'
                autoCapitalize="sentences" autoCorrect="on" spellCheck
                style={{ ...inputStyle, resize: 'vertical', fontFamily: 'inherit', lineHeight: 1.5, marginBottom: 14 }}
              />

              <div style={{ fontSize: 12.5, fontWeight: 600, color: '#5d6b63', marginBottom: 8 }}>Anything else? <span style={{ color: '#9aa69e', fontWeight: 400 }}>(optional)</span></div>
              <textarea
                value={message} onChange={(e) => setMessage(e.target.value)} rows={2}
                placeholder="Size, weight, condition — anything that helps us bring the right truck."
                autoCapitalize="sentences" autoCorrect="on" spellCheck
                style={{ ...inputStyle, resize: 'vertical', fontFamily: 'inherit', lineHeight: 1.5 }}
              />
            </>
          )}

          {kind !== 'junk_removal' && (kind === 'new_property' ? (
            <>
              <div style={{ fontSize: 12.5, fontWeight: 600, color: '#5d6b63', marginBottom: 8 }}>New property address</div>
              <input
                value={npAddress} onChange={(e) => setNpAddress(e.target.value)}
                placeholder="123 Main St, St. Augustine, FL 32084"
                autoCapitalize="sentences" autoCorrect="on" spellCheck
                style={{ ...inputStyle, marginBottom: 14 }}
              />
              <div style={{ fontSize: 12.5, fontWeight: 600, color: '#5d6b63', marginBottom: 8 }}>Which day(s) should we come?</div>
              <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginBottom: 14 }}>
                {NP_DAYS.map((day) => {
                  const on = npDays.includes(day)
                  return (
                    <button key={day} type="button" onClick={() => toggleNpDay(day)} style={{ background: on ? GREEN : '#fff', color: on ? '#fff' : '#5d6b63', border: `1px solid ${on ? GREEN : '#dde2dd'}`, borderRadius: 9, padding: '9px 12px', fontSize: 13, fontWeight: 600, cursor: 'pointer' }}>{day.slice(0, 3)}</button>
                  )
                })}
              </div>
              <div style={{ fontSize: 12.5, fontWeight: 600, color: '#5d6b63', marginBottom: 8 }}>How often?</div>
              <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginBottom: 14 }}>
                {FREQ_OPTIONS.map(([id, label]) => {
                  const on = npFreq === id
                  return (
                    <button key={id} type="button" onClick={() => setNpFreq(id)} style={{ background: on ? GREEN : '#fff', color: on ? '#fff' : '#5d6b63', border: `1px solid ${on ? GREEN : '#dde2dd'}`, borderRadius: 9, padding: '9px 12px', fontSize: 13, fontWeight: 600, cursor: 'pointer' }}>{label}</button>
                  )
                })}
              </div>
              <div style={{ fontSize: 12.5, fontWeight: 600, color: '#5d6b63', marginBottom: 8 }}>Access notes <span style={{ color: '#9aa69e', fontWeight: 400 }}>(gate code, bin location, anything we should know)</span></div>
              <textarea
                value={npNotes} onChange={(e) => setNpNotes(e.target.value)} rows={3}
                placeholder='e.g. "Gate code 4417 — bins are behind the pool house on the left"'
                autoCapitalize="sentences" autoCorrect="on" spellCheck
                style={{ ...inputStyle, resize: 'vertical', fontFamily: 'inherit', lineHeight: 1.5 }}
              />
            </>
          ) : (
            <>
              {data.properties.length > 0 && (
                <>
                  <div style={{ fontSize: 12.5, fontWeight: 600, color: '#5d6b63', marginBottom: 8 }}>Which address{data.properties.length > 1 ? 'es' : ''}? <span style={{ color: '#9aa69e', fontWeight: 400 }}>(optional)</span></div>
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 6, marginBottom: 14, maxHeight: 180, overflowY: 'auto' }}>
                    {data.properties.map((p) => (
                      <label key={p.id} style={{ display: 'flex', gap: 9, alignItems: 'center', fontSize: 13, cursor: 'pointer', padding: '6px 9px', background: selected.includes(p.id) ? '#e7f1eb' : '#f7f9f7', borderRadius: 8 }}>
                        <input type="checkbox" checked={selected.includes(p.id)} onChange={() => toggleProp(p.id)} style={{ accentColor: GREEN }} />
                        {p.address}
                      </label>
                    ))}
                  </div>
                </>
              )}

              <div style={{ fontSize: 12.5, fontWeight: 600, color: '#5d6b63', marginBottom: 8 }}>Tell us more</div>
              <textarea
                value={message} onChange={(e) => setMessage(e.target.value)} rows={3}
                placeholder={kind === 'extra_pickup' ? 'e.g. "Extra bags out back after the weekend event — can you swing by tomorrow?"' : 'Describe what you need…'}
                autoCapitalize="sentences" autoCorrect="on" spellCheck
                style={{ ...inputStyle, resize: 'vertical', fontFamily: 'inherit', lineHeight: 1.5 }}
              />
            </>
          ))}

          <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 12, marginBottom: 2 }}>
            <label
              title={preview ? 'Disabled in admin preview' : photos.length >= MAX_REQUEST_PHOTOS ? `Up to ${MAX_REQUEST_PHOTOS} photos` : undefined}
              style={{ ...btnGhost, display: 'inline-flex', alignItems: 'center', gap: 6, opacity: preview || photos.length >= MAX_REQUEST_PHOTOS ? 0.55 : 1, cursor: preview ? 'default' : 'pointer' }}
            >
              📷 {photos.length ? `Add more photos (${photos.length}/${MAX_REQUEST_PHOTOS})` : 'Add photos of the job'}
              <input
                type="file" accept="image/*" multiple
                disabled={preview || photos.length >= MAX_REQUEST_PHOTOS}
                onChange={(e) => { addPhotos(e.target.files); e.target.value = '' }}
                style={{ display: 'none' }}
              />
            </label>
            {busy && photos.length > 0 && <span style={{ fontSize: 12, color: '#9aa69e' }}>Uploading photos with your request…</span>}
          </div>
          {photos.length > 0 && (
            <div style={{ display: 'flex', gap: 8, marginTop: 8, flexWrap: 'wrap' }}>
              {photos.map((p, i) => (
                <div key={i} style={{ position: 'relative' }}>
                  <img src={p.dataUrl} alt="attached" style={{ width: 84, height: 84, objectFit: 'cover', borderRadius: 9, border: '1px solid #e6eae6' }} />
                  <span
                    onClick={() => setPhotos((prev) => prev.filter((_, j) => j !== i))}
                    style={{ position: 'absolute', top: -7, right: -7, width: 22, height: 22, borderRadius: 11, background: '#1a2420', color: '#fff', fontSize: 12, fontWeight: 700, display: 'flex', alignItems: 'center', justifyContent: 'center', cursor: 'pointer' }}
                  >✕</span>
                </div>
              ))}
            </div>
          )}
          <button
            type="submit" disabled={busy || preview}
            title={preview ? 'Disabled in admin preview' : undefined}
            style={{ ...btnPrimary, marginTop: 14, padding: '12px 22px', opacity: preview ? 0.55 : 1 }}
          >{busy ? 'Sending…' : kind === 'junk_removal' ? 'Send junk pickup request' : 'Send request'}</button>
        </form>
      )}

      {(data.requests || []).length > 0 && (
        <div style={card}>
          <div style={{ fontWeight: 700, fontSize: 13.5, marginBottom: 8 }}>Recent requests</div>
          {data.requests.map((r) => (
            <div key={r.id} style={{ display: 'flex', gap: 10, alignItems: 'center', padding: '8px 0', borderTop: '1px solid #f0f2ef', fontSize: 12.5 }}>
              <span style={{ fontWeight: 600 }}>{kindLabel(r.kind)}</span>
              <span style={{ color: '#9aa69e', flex: 1, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{r.message || ''}</span>
              {(r.photos || []).length > 0 && <a href={r.photos[0]} target="_blank" rel="noreferrer" style={{ fontSize: 11.5, color: GREEN, fontWeight: 600, textDecoration: 'none' }}>📷 {(r.photos || []).length}</a>}
              <span style={{ color: '#9aa69e' }}>{fmtD(r.created_at)}</span>
              <span style={r.status === 'done' ? chip('#e7f1eb', GREEN) : chip('#f0f2ef', '#7c8a82')}>{r.status.toUpperCase()}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}
