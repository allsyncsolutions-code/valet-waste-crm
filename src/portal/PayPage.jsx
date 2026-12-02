// Standalone invoice pay page — what an emailed/texted "pay link" opens.
// No portal tabs, no email sign-in: the slug + invoice id in the URL fetch
// exactly one invoice (portal fn `pay_info`) and render a Runner.js card
// form. The charge goes through the `payments` fn's charge_invoice, same as
// the in-portal Pay screen. A quiet link at the bottom leads to the full
// client portal for people who want the whole hub.
import { useEffect, useRef, useState } from 'react'
import { supabase } from '../lib/supabaseClient.js'
import { loadRunner, tokenizeCard, tokenizeError, initRunnerForm, ACH_ENABLED } from '../lib/runnerJs.js'
import { markInvoiceViewed } from '../lib/paymentsData.js'
import { RichText } from '../components/RichText.jsx'
import { TipPicker } from '../components/TipPicker.jsx'
import { printInvoiceDoc } from '../lib/printInvoice.js'

const GREEN = '#1f7a4d'
const money = (v) => `$${Number(v || 0).toFixed(2)}`
const fmtD = (ts) => { try { return new Date(ts + (String(ts).length === 10 ? 'T12:00:00' : '')).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' }) } catch { return ts } }

const card = { background: '#fff', border: '1px solid #e6eae6', borderRadius: 14, padding: '16px 18px' }
const btnPrimary = { background: GREEN, color: '#fff', border: 'none', borderRadius: 9, padding: '12px 22px', fontSize: 14, fontWeight: 700, cursor: 'pointer' }

async function portalApi(body) {
  const { data, error } = await supabase.functions.invoke('portal', { body })
  if (error) {
    let msg = error.message || String(error)
    try { const j = await error.context?.json?.(); if (j?.error) msg = j.error } catch (e) { /* keep msg */ }
    throw new Error(msg)
  }
  if (data?.error) throw new Error(data.error)
  return data
}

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

export default function PayPage({ slug, invoiceId }) {
  const [info, setInfo] = useState(null)
  const [loadErr, setLoadErr] = useState('')
  const [err, setErr] = useState('')
  const [busy, setBusy] = useState(false)
  const [paid, setPaid] = useState(null) // { saved } after a successful charge
  const [queued, setQueued] = useState(null) // invoice number when the bank payment is parked for later
  const [method, setMethod] = useState('card') // 'card' | 'ach' (bank account)
  const [runnerReady, setRunnerReady] = useState(false)
  const [saveCard, setSaveCard] = useState(false)
  const [tip, setTip] = useState(0) // dollars, customer-chosen; charged on top of inv.total
  const [zip, setZip] = useState('') // card's billing zip — required (surcharge-enabled MID)
  const [achType, setAchType] = useState('personal') // 'personal' (PPD) | 'business' (CCD) — payer picks; we can't detect it from bank numbers
  const [formKey, setFormKey] = useState(0) // bump = remount the Runner form
  const runnerRef = useRef(null)
  const formRef = useRef(null)

  useEffect(() => {
    portalApi({ action: 'pay_info', slug, invoice_id: invoiceId })
      .then((info) => {
        setInfo(info)
        // First-open tracking for the staff Billing run tab — best-effort,
        // never blocks the pay page.
        if (info?.invoice?.id) markInvoiceViewed(info.invoice.id).catch(() => {})
      })
      .catch((e) => setLoadErr(e.message || String(e)))
  }, [slug, invoiceId])

  const inv = info?.invoice
  const payment = info?.payment || {}
  const payable = inv && inv.status !== 'paid' && inv.status !== 'void' && payment.available

  useEffect(() => {
    if (!payable || !formRef.current) return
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
        element: '#run-standalone-form',
        publicKey: pk,
        mid,
        env: payment.env === 'uat' ? 'staging' : 'production',
        method,
      })
      setRunnerReady(true)
    }).catch((e) => {
      const m = e.message || String(e)
      reportPayFailure(info?.invoice?.id, method, 'form_load', m)
      setErr(m)
    })
    return () => { cancelled = true; runnerRef.current = null }
  }, [payable, payment.publicKey, payment.mid, payment.env, payment.ach?.publicKey, payment.ach?.mid, formKey, method])

  // Runner's card fields are SINGLE-USE: after any tokenize() the iframe masks
  // and consumes what was typed, so a second attempt reads back all-empty
  // while the form still LOOKS filled. There's no reset() API — the only
  // reliable recovery is remounting the container (formKey bump) so a fresh
  // Runner form is injected.
  function resetCardForm() {
    runnerRef.current = null
    setRunnerReady(false)
    setFormKey((k) => k + 1)
  }

  async function pay() {
    if (!runnerRef.current || !inv) return
    const isAch = method === 'ach'
    if (!isAch && !/^\d{5}(-\d{4})?$/.test(zip.trim())) { setErr('Please enter the 5-digit billing ZIP for your card.'); return }
    setBusy(true)
    setErr('')
    try {
      const t = await tokenizeCard(runnerRef.current)
      const tokErr = tokenizeError(t)
      if (tokErr) {
        console.warn('[pay] tokenize error:', tokErr)
        reportPayFailure(inv?.id, method, 'tokenize', tokErr)
        throw new Error(`The ${isAch ? 'bank account' : 'card'} details couldn't be verified: ${tokErr}. Please re-check and try again.`)
      }
      if (!t || (!t.account_token && !t.token)) {
        console.warn('[pay] empty tokenize response:', t)
        reportPayFailure(inv?.id, method, 'tokenize_empty', JSON.stringify(t))
        throw new Error(isAch
          ? "We couldn't read the bank account details. Please re-enter them and try again."
          : "We couldn't read the card details. Please re-enter your card information and try again.")
      }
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
        setQueued(inv.number)
      } else if (res && res.ok) {
        setPaid({ saved: !!res.saved, charged: Number(res.charged ?? (Number(inv.total || 0) + Number(tip || 0))), fee: Number(res.fee_amount) || 0 })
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

  const shell = (inner) => (
    <div style={{ minHeight: '100vh', background: '#f2f5f1', fontFamily: 'system-ui, -apple-system, sans-serif', color: '#1a2420' }}>
      <div style={{ maxWidth: 480, margin: '0 auto', padding: '28px 14px 60px' }}>
        {inner}
        <div style={{ textAlign: 'center', marginTop: 22 }}>
          <a href={`/?portal=${encodeURIComponent(slug)}`} style={{ color: '#7c8a82', fontSize: 12.5, textDecoration: 'none' }}>
            View your full account (pickups, photos, invoices) →
          </a>
        </div>
      </div>
    </div>
  )

  if (loadErr) return shell(<div style={{ ...card, textAlign: 'center', color: '#c0492f', fontSize: 13.5 }}>{loadErr}</div>)
  if (!info) return shell(<div style={{ ...card, textAlign: 'center', color: '#9aa69e' }}>Loading…</div>)

  if (inv.status === 'void') {
    return shell(<div style={{ ...card, textAlign: 'center', color: '#9aa69e', fontSize: 13.5 }}>Invoice {inv.number} was voided — there's nothing to pay.</div>)
  }

  if (queued) {
    return shell(
      <div className="print-hide" style={{ ...card, textAlign: 'center', padding: '22px 20px' }}>
        <div style={{ fontSize: 30 }}>🏦</div>
        <div style={{ fontSize: 17, fontWeight: 800, color: GREEN, marginTop: 6 }}>Bank payment received for invoice {queued}</div>
        <div style={{ fontSize: 13.5, color: '#5d6b63', marginTop: 8, lineHeight: 1.55 }}>
          Your bank details are saved securely and the invoice will be charged automatically as soon as bank payments reopen. There will be a short delay: your payment should be processed tomorrow, and we'll email your receipt once it clears. No need to re-enter anything.
        </div>
      </div>,
    )
  }

  const isPaid = !!(paid || inv.status === 'paid')

  // ⬇ Download PDF — prints just the invoice document (the browser's dialog
  // has "Save as PDF"), so customers can keep a copy for records/insurance.
  const pdfBtn = (
    <div className="print-hide" style={{ display: 'flex', justifyContent: 'flex-end' }}>
      <button onClick={() => printInvoiceDoc(inv.number)} style={{ background: '#fff', border: `1px solid #cfe0d5`, color: GREEN, borderRadius: 9, padding: '8px 14px', fontSize: 12.5, fontWeight: 700, cursor: 'pointer' }}>⬇ Download PDF</button>
    </div>
  )

  // The invoice document — the ONE thing that prints (⬇ Download PDF). Kept
  // visible when the invoice is already paid so customers can download a copy
  // for their records / insurance.
  const docCard = (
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
        {(inv.notes || info.terms) && (
          <div style={{ margin: '0 18px', padding: '0 0 14px', borderTop: '1px solid #f0f2ef' }}>
            {inv.notes && (
              <>
                <div style={{ fontSize: 9.5, letterSpacing: '.1em', color: '#9aa69e', margin: '12px 0 4px', fontWeight: 600 }}>NOTES</div>
                <RichText text={inv.notes} style={{ fontSize: 12, color: '#5d6b63' }} />
              </>
            )}
            {info.terms && (
              <>
                <div style={{ fontSize: 9.5, letterSpacing: '.1em', color: '#9aa69e', margin: '12px 0 4px', fontWeight: 600 }}>TERMS &amp; CONDITIONS</div>
                <RichText text={info.terms} style={{ fontSize: 11, color: '#7c8a82' }} />
              </>
            )}
          </div>
        )}
      </div>
  )

  if (isPaid) {
    const charged = paid ? (paid.charged ?? Number(inv.total || 0)) : Number(inv.total || 0) + Number(inv.tip_amount || 0)
    return shell(
      <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
        <div className="print-hide" style={{ ...card, textAlign: 'center', padding: '22px 20px' }}>
          <div style={{ fontSize: 34 }}>✓</div>
          <div style={{ fontSize: 17, fontWeight: 800, color: GREEN, marginTop: 6 }}>Invoice {inv.number} is paid</div>
          <div style={{ fontSize: 13.5, color: '#5d6b63', marginTop: 8 }}>
            {paid ? <>Thank you! We've received your payment of <b>{money(charged)}</b>{Number(tip) > 0 ? ` (including a ${money(tip)} tip — thank you!)` : ''}.{paid.saved ? ' Your card is saved for autopay.' : ''}{paid.fee > 0 ? <div style={{ fontSize: 12, color: '#7c8a82', marginTop: 6 }}>Includes a {money(paid.fee)} credit card surcharge.</div> : ''}</> : 'This invoice has already been paid — nothing else to do.'}
          </div>
        </div>
        {pdfBtn}
        {docCard}
      </div>,
    )
  }

  return shell(
    <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
      {err && <div style={{ background: '#fbeae6', color: '#c0492f', borderRadius: 9, padding: '9px 12px', fontSize: 13 }}>{err}</div>}

      {pdfBtn}
      {docCard}

      {/* card form */}
      {!payment.available ? (
        <div style={{ ...card, background: '#faf3e2', border: '1px solid #ecd9a8', color: '#8a6414', fontSize: 13 }}>
          Online payment isn't available right now — please contact us to pay this invoice.
        </div>
      ) : (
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
          {/* Runner.js owns everything inside #run-standalone-form — React must
              never render children there, or Runner's iframe injection breaks
              React's reconciler (removeChild NotFoundError → blank page). The
              loading hint lives OUTSIDE the container as a sibling. Runner
              renders CARD fields for the card key/MID and BANK fields for the
              ACH key/MID; the container remounts per method via the key. */}
          <div ref={formRef}>
            <div key={`${formKey}-${method}`} id="run-standalone-form" style={{ minHeight: 64, marginBottom: 4 }} />
          </div>
          {!runnerReady && (method !== 'ach' ? !!payment.publicKey : !!payment.ach?.available) && (
            <div style={{ color: '#9aa69e', fontSize: 12.5, padding: '0 2px 8px' }}>{method === 'ach' ? 'Loading secure bank form…' : 'Loading secure card form…'}</div>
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
              <label style={{ display: 'flex', gap: 10, alignItems: 'flex-start', fontSize: 13, color: '#3c4a42', lineHeight: 1.5, cursor: 'pointer', marginTop: 8 }}>
                <input type="checkbox" checked={saveCard} onChange={(e) => setSaveCard(e.target.checked)} style={{ marginTop: 3, width: 16, height: 16, accentColor: GREEN }} />
                <span>Save this card for autopay (charged automatically at the start of each month for open invoices).</span>
              </label>
              <TipPicker total={inv.total} tip={tip} setTip={setTip} green={GREEN} />
            </>
          )}
          {(() => {
            if (method === 'ach') {
              if (!payment.ach?.available) return null
              return (
                <>
                  <button
                    disabled={busy || !runnerReady}
                    onClick={pay}
                    style={{ ...btnPrimary, marginTop: 14, width: '100%', opacity: (busy || !runnerReady) ? 0.55 : 1 }}
                  >{busy ? 'Processing…' : `Pay ${money(inv.total)}`}</button>
                  <div style={{ fontSize: 11.5, color: '#9aa69e', marginTop: 8, textAlign: 'center' }}>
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
                  disabled={busy || !runnerReady}
                  onClick={pay}
                  style={{ ...btnPrimary, marginTop: 14, width: '100%', opacity: (busy || !runnerReady) ? 0.55 : 1 }}
                >{busy ? 'Processing…' : `Pay ${money(payTotal)}`}</button>
                <div style={{ fontSize: 11.5, color: '#9aa69e', marginTop: 8, textAlign: 'center' }}>
                  Includes a {money(payTotal - payBase)} credit card surcharge (3%) — debit cards aren't surcharged and pay {money(payBase)}.
                </div>
              </>
            )
          })()}
          <div style={{ fontSize: 11.5, color: '#9aa69e', marginTop: 10, textAlign: 'center' }}>
            {method === 'ach'
              ? 'Bank details are entered in a secure Run Payments form — we never see or store your account number.'
              : 'Card details are entered in a secure Run Payments form — we never see or store your card number.'}
          </div>
        </div>
      )}
    </div>,
  )
}
