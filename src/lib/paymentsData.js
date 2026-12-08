// Run Merchant (Run Payments) data layer — replaces stripeData.js for the
// customer-facing payment flow. All calls go through the `payments` edge
// function so Run Merchant credentials stay server-side.
import { supabase } from './supabaseClient.js'

async function call(body) {
  const { data, error } = await supabase.functions.invoke('payments', { body })
  if (error) {
    // Edge functions answer 4xx/500 with a JSON { error: "…" } body. supabase-js
    // surfaces every non-2xx as the generic "Edge function returned a non-2xx
    // status code" — dig the real message out of the response so staff see WHAT
    // failed (e.g. "This saved card has no billing ZIP on file…").
    let msg = error.message || String(error)
    try {
      const j = await error.context?.json?.()
      if (j && j.error) msg = j.error
    } catch (_e) { /* keep msg */ }
    throw new Error(msg)
  }
  if (data && data.error) throw new Error(data.error)
  return data
}

// Merchant connection status for the Settings card.
export const paymentsStatus = () => call({ action: 'status' })

// Store merchant credentials (staff-only on the backend). Partial saves are
// fine — only fields with a non-empty value are written.
export const savePaymentsCredentials = (p) => call({ action: 'save_credentials', ...p })

// Request a 6-digit reveal code emailed to an allowlisted address.
export const revealRequest = (email) => call({ action: 'reveal_request', email })

// Verify the code; on success returns the plaintext credentials (one-shot).
export const revealVerify = (email, code) => call({ action: 'reveal_verify', email, code })

// Mint/store the portal pay link for an invoice (marks it 'sent' first time).
export const invoicePaymentUrl = (invoiceId) =>
  call({ action: 'payment_url', invoice_id: invoiceId, origin: window.location.origin })

// Email the customer a full HTML invoice with a Pay Now button (SendGrid,
// server-side). Mints the pay link if needed and marks the invoice 'sent'.
export const emailInvoice = (invoiceId) =>
  call({ action: 'email_invoice', invoice_id: invoiceId, origin: window.location.origin })

// Schedule an invoice send (sms/email/both) for a future Eastern-time
// moment; the automations runner delivers it within ~5 minutes of sendAt.
export const scheduleInvoiceSend = (invoiceId, channel, sendAtIso) =>
  call({ action: 'schedule_send', invoice_id: invoiceId, channel, send_at: sendAtIso })

export const listScheduledSends = (invoiceId) =>
  call({ action: 'scheduled_sends_list', invoice_id: invoiceId })

export const cancelScheduledSend = (id) =>
  call({ action: 'cancel_scheduled_send', id })

// Run a one-time charge against a tokenized card (from Runner.js). Pass
// zip — the card's billing ZIP, required now that surcharge is enabled on
// the MID (missing zip = "Surcharge Not Supported" decline). Optionally
// vault the card for autopay (save_card). Pass useSaved:true to charge the
// customer's card on file (vault) instead of a freshly tokenized card — used
// by the staff "Take payment" modal (the stored zip is sent server-side).
export const chargeInvoice = (p) =>
  call({ action: 'charge_invoice', invoice_id: p.invoiceId, account_token: p.accountToken, expiration: p.expiration, cvn: p.cvn, name: p.name, account_zip: p.zip, address: p.address, save_card: !!p.saveCard, use_saved: !!p.useSaved })

// ---- Refunds ----------------------------------------------------------------
// Void/refund a Run-settled invoice. Omit amount for a full void of the whole
// ticket (incl. surcharge); pass amount (dollars) for a partial refund. Staff-
// only server-side; audit columns land on the invoice + activity feed, and the
// payments webhook texts the team when Run confirms the refund.
export const refundCharge = (invoiceId, { amount, reason } = {}) =>
  call({ action: 'refund_charge', invoice_id: invoiceId, amount: amount ?? null, reason: reason || '' })

// ---- Billing run (batch) ------------------------------------------------------
// Staff-only batch run over a list of open invoice ids, processed ONE AT A TIME
// server-side. Card on file → charge + receipt email; otherwise → send the
// invoice (email, or SMS when no email). Chunked: each call processes a slice
// and returns next_cursor until done. Throws on hard errors; per-invoice
// failures come back in results.
export const runBilling = (invoiceIds, cursor = 0) =>
  call({ action: 'billing_run', invoice_ids: invoiceIds, cursor, limit: 6, origin: window.location.origin })

// ---- Queued ACH (bank) payments ------------------------------------------------
// While Run has the WEB entry class disabled on the ACH MID, ACH charges that
// hit "doc type web not allowed" are parked server-side (Run token only — raw
// bank numbers never touch us). Staff list them on the Billing run board and
// run the batch once Run flips the switch; each row charges one at a time with
// a fresh invoice total. Rows whose invoice got paid another way are
// auto-marked superseded during the run.
export const listPendingAch = () => call({ action: 'list_pending_ach' }).then((r) => r.rows || [])
export const runPendingAch = () => call({ action: 'run_pending_ach' })

// Stamp invoices.viewed_at (first open of the pay link). Anon-ok, fire-and-
// forget — the pay pages call this and ignore failures.
export const markInvoiceViewed = (invoiceId) =>
  call({ action: 'invoice_viewed', invoice_id: invoiceId })

// ---- Reporting API (Payments tab) ---------------------------------------------
// Read-only Run Reporting data: kind 'transactions' (every card run, joined to
// our invoice #/customer when the order_id matches) or 'deposits' (bank
// funding batches). from/to are YYYY-MM-DD (inclusive); omit both for all time.
export const runReporting = (kind, from, to) =>
  call({ action: 'reporting', kind, from: from || null, to: to || null })

// ---- ClientLoop (second processor) -------------------------------------------
// Merchant-application state, read from the `status` payload's `clientloop`
// blob and written here (staff-only server-side, read-merge-write).
export const saveClientloopState = (patch) => call({ action: 'save_clientloop', clientloop: patch })
