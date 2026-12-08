// Run Merchant (Run Payments) — customer-facing payments for staff/crm.
//
// Replaces the old `stripe` edge function (Connect onboarding + Checkout pay
// links). Run Merchant has no hosted checkout, so invoice "pay links" now
// point at the in-portal Runner.js pay screen (see the portal function's
// pay_invoice flow). Merchant credentials are entered once in Settings (no
// hosted onboarding).
//
// Actions (POST JSON { action, ... }):
//   status                          → { connected, mid, env }
//   save_credentials {mid, public_key, refresh_token, env, webhook_secret?}
//                                   → stores merchant creds in app_settings
//   log_pay_event {invoice_id, method, stage, error}
//                                   → anon-ok, best-effort activity_log row for
//                                     pay-form failures that happen BEFORE any
//                                     charge attempt (Runner.js form failed to
//                                     load, or tokenization rejected the bank /
//                                     card details). Without this those
//                                     failures are invisible server-side.
//   payment_url {invoice_id, origin}→ mints/stores the portal pay link for an
//                                     invoice, returns { url }; marks the
//                                     invoice 'sent' the first time.
//   charge_invoice {invoice_id, account_token, expiration, cvn, name?, address?, account_zip?, save_card?, tip_amount?, payment_kind?}
//                                   → runs a one-time charge via /charge; on
//                                     approval stores run_trans_id and marks the
//                                     invoice paid. Optionally vaults the card.
//                                     tip_amount (dollars, customer-chosen from
//                                     the portal pay screens) is added on top of
//                                     invoices.total and persisted as
//                                     invoices.tip_amount when the charge lands.
//                                     payment_kind:'ach' charges a Runner.js-
//                                     tokenized BANK account instead of a card:
//                                     no expiry/CVN/ZIP, no surcharge, and the
//                                     invoice is stamped payment_method 'ach'.
//                                     ACH declines caused by Run not having
//                                     enabled the WEB entry class on the ACH MID
//                                     ("doc type web not allowed", code 99) are
//                                     QUEUED: the account_token is parked in
//                                     ach_pending_charges and the caller gets
//                                     {queued:true} so the pay screen can
//                                     promise an auto-charge when Run enables
//                                     WEB. Raw bank numbers never reach us.
//   list_pending_ach {}             → staff: queued bank payments w/ invoice
//                                     number, customer, current total, attempts
//   run_pending_ach {}              → staff: charge every queued bank payment
//                                     one at a time (fresh totals); approved →
//                                     invoice paid; still-WEB-blocked → rows
//                                     stay pending and the run stops early.
//   email_invoice {invoice_id, origin}
//                                   → emails the customer an HTML invoice (line
//                                     items, totals, terms) with a Pay Now button
//                                     via SendGrid; mints the pay link if needed
//                                     and marks the invoice 'sent'.
//
// Auth: verify_jwt OFF — the charge action is invoked from the public portal
// pay screen (anon key + invoice context), mirroring the portal function.
// Staff-only actions (save_credentials) require the service key or a staff JWT.
//
// Secrets: none beyond the auto-injected SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY.
// Run Merchant tokens live in app_settings (set via save_credentials).

import "jsr:@supabase/functions-js/edge-runtime.d.ts"

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
}
const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!
const PORTAL_ORIGIN = Deno.env.get("PORTAL_ORIGIN") || "https://valet-waste-crm.vercel.app"

const restHeaders = {
  apikey: SERVICE_KEY,
  Authorization: `Bearer ${SERVICE_KEY}`,
  "Content-Type": "application/json",
}
async function sbGet(path: string) {
  const r = await fetch(`${SUPABASE_URL}/rest/v1/${path}`, { headers: restHeaders })
  if (!r.ok) throw new Error(`GET ${path}: ${r.status} ${await r.text()}`)
  return await r.json()
}
// Global kill switch for a notification type (Notifications tab, mig 0065).
// Reads the app_settings.notification_toggles JSONB map; a missing key = ON.
async function notifEnabled(key: string): Promise<boolean> {
  try {
    const rows = await sbGet(`app_settings?id=eq.1&select=notification_toggles`)
    const t = (Array.isArray(rows) && rows[0]?.notification_toggles) || {}
    return t[key] !== false
  } catch (_e) { return true }
}
async function sbPatch(path: string, body: unknown) {
  await fetch(`${SUPABASE_URL}/rest/v1/${path}`, { method: "PATCH", headers: restHeaders, body: JSON.stringify(body) })
}
async function sbPost(path: string, body: unknown) {
  const r = await fetch(`${SUPABASE_URL}/rest/v1/${path}`, {
    method: "POST",
    headers: { ...restHeaders, Prefer: "return=representation" },
    body: JSON.stringify(body),
  })
  return r
}
// Permanent history line for a declined charge. The decline_* columns on the
// invoice are cleared the moment it gets paid — this activity_log row is the
// record that it was ever declined, and why. Best-effort: never block the
// charge flow on logging.
async function logDecline(invoiceId: string, invoiceNumber: string | null, summary: string, code: string | null) {
  try {
    await sbPost("activity_log", {
      type: "card_declined",
      actor: "System",
      summary: `Card declined on ${invoiceNumber || "invoice"} — ${summary}`,
      entity_type: "invoice",
      entity_id: invoiceId,
      meta: code ? { code } : null,
    })
  } catch (_e) { /* logging is best-effort */ }
}
const enc = encodeURIComponent

// Best-effort email receipt for the Communications page (mig 0066) — records
// every send attempt (success and failure) without ever blocking the send.
async function logEmail(row: Record<string, unknown>) {
  try {
    await fetch(`${SUPABASE_URL}/rest/v1/email_messages`, {
      method: "POST",
      headers: restHeaders,
      body: JSON.stringify(row),
    })
  } catch (_e) { /* receipts never block a send */ }
}

// ---- crypto helpers ----------------------------------------------------------
async function sha256(s: string): Promise<string> {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s))
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("")
}

// ---- reveal allowlist + email ------------------------------------------------
// Who may request a reveal code. Enforced server-side only — never ship to client.
const REVEAL_ALLOWLIST = ["david@allsynccrm.com", "francesca@runpayments.io"]
async function sendRevealEmail(to: string, code: string) {
  const key = Deno.env.get("SENDGRID_API_KEY")
  if (!key) throw new Error("SENDGRID_API_KEY is not configured.")
  const from = Deno.env.get("SENDGRID_FROM") || "valetwastefl@allsynccrm.com"
  const r = await fetch("https://api.sendgrid.com/v3/mail/send", {
    method: "POST",
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      personalizations: [{ to: [{ email: to }] }],
      from: { email: from, name: "Valet Waste CRM" },
      subject: "Your Run Merchant key reveal code",
      content: [{ type: "text/html", value: `<p>Someone requested to view the Run Merchant credentials in Valet Waste Settings.</p><p>Your code is: <b style="font-size:20px;letter-spacing:2px">${code}</b></p><p>It expires in 15 minutes. If you didn't request this, you can ignore this email.</p>` }],
    }),
  })
  if (!r.ok) {
    const msg = `SendGrid ${r.status}: ${await r.text()}`
    await logEmail({ to_email: to, from_email: from, subject: "Your Run Merchant key reveal code", body_html: "Run Merchant reveal code (redacted)", status: "failed", error: msg.slice(0, 500), purpose: "staff_alert", related_type: "settings" })
    throw new Error(msg)
  }
  await logEmail({ to_email: to, from_email: from, subject: "Your Run Merchant key reveal code", body_html: "Run Merchant reveal code (redacted)", status: "sent", purpose: "staff_alert", related_type: "settings" })
}

// Mask a secret for display: show first 4 + last 4, hide the middle.
function mask(s: string | null | undefined): string | null {
  if (!s) return null
  if (s.length <= 8) return "•".repeat(s.length)
  return `${s.slice(0, 4)}${"•".repeat(Math.max(4, s.length - 8))}${s.slice(-4)}`
}

// ---- Run Merchant API helpers ------------------------------------------------
// Base host flips between UAT and production by merchant env. api_key (1h TTL)
// is minted from the long-lived refresh_token; we cache it in app_settings and
// only refresh within 5 minutes of expiry.
const RUN_HOSTS = {
  uat: "https://javelin-staging.runpayments.io",
  production: "https://javelin.runpayments.io",
}
type RunSettings = {
  run_mid?: string | null
  run_public_key?: string | null
  run_refresh_token?: string | null
  run_api_key?: string | null
  run_api_key_expires_at?: string | null
  run_env?: string | null
  // ACH rail: run_ach_mid is the charge target for payment_kind 'ach'.
  // run_ach_public_key lives here too but is served by the portal fn for
  // Runner.js rendering. The ISV api/refresh tokens turned out NOT to work on
  // the merchant refresh endpoint — charging reuses the merchant token above.
  run_ach_mid?: string | null
  run_ach_public_key?: string | null
  run_ach_refresh_token?: string | null
  run_ach_api_key?: string | null
  run_ach_api_key_expires_at?: string | null
  run_ach_refresh_token_expires_at?: string | null
}
async function getSettings(): Promise<RunSettings & { id: number }> {
  const rows = await sbGet(`app_settings?id=eq.1&select=*`)
  return rows[0] || {}
}

// ---- Run Reporting API (read-only transactions + funding/deposits) ----------
// Separate OAuth client from the Payments API — generated in the Run Merchant
// portal under Settings → Reporting API, stored as env secrets. Tokens live
// 1h; cache in memory (per isolate) and refresh 5 min before expiry.
const REPORTING_HOST = "https://apps.runpayments.io/ords/sprint"
let reportingToken: { token: string; exp: number } | null = null
async function getReportingToken(): Promise<string> {
  const cid = Deno.env.get("RUN_REPORTING_CLIENT_ID")
  const sec = Deno.env.get("RUN_REPORTING_CLIENT_SECRET")
  if (!cid || !sec) throw new Error("Run Reporting API is not configured (missing RUN_REPORTING_CLIENT_ID / RUN_REPORTING_CLIENT_SECRET secrets).")
  if (reportingToken && Date.now() < reportingToken.exp) return reportingToken.token
  const r = await fetch(`${REPORTING_HOST}/oauth/token`, {
    method: "POST",
    headers: { Authorization: `Basic ${btoa(`${cid}:${sec}`)}`, "Content-Type": "application/x-www-form-urlencoded" },
    body: "grant_type=client_credentials",
  })
  const d = await r.json().catch(() => ({}))
  if (!r.ok || !d.access_token) throw new Error(`Run Reporting auth failed: ${d.error_description || d.error || r.status}`)
  reportingToken = { token: d.access_token, exp: Date.now() + (Number(d.expires_in) || 3600) * 1000 - 5 * 60000 }
  return reportingToken.token
}

function runHost(env?: string | null) {
  return RUN_HOSTS[(env === "uat" ? "uat" : "production") as keyof typeof RUN_HOSTS]
}

// Mint a fresh api_key from the stored api_key + refresh_token pair. Run's
// docs say the refresh uses BOTH credentials but are ambiguous about which
// goes in the Authorization header vs the body — so try the primary shape
// first and the swapped shape on failure. Without a stored api_key (legacy
// state) fall back to refresh-token-only, which Run may reject.
async function runKeyRefresh(env: string, apiKey: string | null, refreshToken: string) {
  const attempts = apiKey
    ? [{ bearer: apiKey, token: refreshToken }, { bearer: refreshToken, token: apiKey }]
    : [{ bearer: refreshToken, token: refreshToken }]
  let last: { status: number; body: Record<string, unknown> } = { status: 0, body: {} }
  for (const a of attempts) {
    const r = await fetch(`${runHost(env)}/api/v1/api_keys/refresh`, {
      method: "POST",
      headers: { Authorization: `Bearer ${a.bearer}`, "Content-Type": "application/json" },
      body: JSON.stringify({ token: a.token }),
    })
    const d = await r.json().catch(() => ({}))
    if (r.ok) return d
    last = { status: r.status, body: d }
  }
  const hint = apiKey ? "" : " — the API Key may be missing: paste it from the Run portal in Settings → Payments."
  throw new Error((last.body?.message as string) || (last.body?.error as string) || `Run Merchant key refresh failed: ${last.status}${hint}`)
}

// Return a live bearer token, refreshing first if the cached api_key is near
// expiry. Mutates app_settings with the new key on refresh. This merchant
// token is authorized for EVERY MID under the ISV — verified 2026-11-30 by
// probing /api/v1/charge with the ACH MID (empty body → "Missing required
// fields", i.e. past authorization). So ACH charges reuse it and only swap
// the MID; no separate ISV token flow exists on the merchant refresh
// endpoint (ISV api/refresh keys get "Key not found"/"Access denied" there).
async function getAccessToken(s: RunSettings): Promise<{ token: string; mid: string; env: string }> {
  const mid = s.run_mid || ""
  const env = s.run_env === "uat" ? "uat" : "production"
  if (!mid || !s.run_refresh_token) throw new Error("Run Merchant isn't configured — add your credentials in Settings.")
  const exp = s.run_api_key_expires_at ? new Date(s.run_api_key_expires_at).getTime() : 0
  const fiveMin = 5 * 60 * 1000
  if (s.run_api_key && exp - Date.now() > fiveMin) {
    return { token: s.run_api_key, mid, env }
  }
  const d = await runKeyRefresh(env, s.run_api_key || null, s.run_refresh_token)
  await persistRunTokens(d)
  return { token: d.api_key, mid, env }
}

// A Run refresh consumes the stored refresh token — if this write silently
// failed the successor would be lost forever and every fn would 401. Back it
// up to run_webhook_events (service-role only) on failure so it can be
// recovered.
async function persistRunTokens(d: Record<string, unknown>) {
  const body = {
    run_api_key: d.api_key,
    run_refresh_token: d.refresh_token,
    run_api_key_expires_at: new Date(Number(d.api_key_expires_at) * 1000).toISOString(),
    run_refresh_token_expires_at: new Date(Number(d.refresh_token_expires_at) * 1000).toISOString(),
  }
  const r = await fetch(`${SUPABASE_URL}/rest/v1/app_settings?id=eq.1`, { method: "PATCH", headers: restHeaders, body: JSON.stringify(body) })
  if (!r.ok) {
    console.error("Run token persist failed", r.status, await r.text())
    try {
      await sbPost("run_webhook_events", { event_type: "debug.token_persist_failed", payload: d, webhook_id: `debug-${crypto.randomUUID()}` })
    } catch (_e) { console.error("Run token persist backup also failed", _e) }
  }
}

interface ChargeBody {
  mid: string
  amount: number // cents
  account_token?: string
  expiration?: string
  vault_id?: number
  vault_holder_id?: string
  capture?: string // 'Y' | 'N'
  vault?: string // 'Y' | 'N'
  cof?: string // 'C' | 'M'
  cof_sched?: string // 'Y' | 'N'
  cof_perm?: string
  name?: string
  email?: string
  address1?: string
  city?: string
  region?: string
  country?: string
  account_zip?: string
  cvn?: string
  currency?: string
  invoice_id?: string
  order_id?: string
  [k: string]: unknown
}
async function runCharge(env: string, token: string, body: ChargeBody) {
  const r = await fetch(`${runHost(env)}/api/v1/charge`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  })
  const d = await r.json().catch(() => ({}))
  if (!r.ok) throw new Error(d?.message || d?.resp_text || `Run Merchant charge failed: ${r.status}`)
  return d
}

// Void or refund a settled transaction. Omitting `amount` voids the whole
// ticket; passing it (cents) requests a partial refund. Same endpoint for
// both — the gateway decides void vs refund by settlement state.
// https://docs.runpayments.io/reference/payments-api/void-or-refund-transaction
async function runVoidOrRefund(env: string, token: string, body: { trans_id: string; mid: string; user_identifier?: string; amount?: number }) {
  const r = await fetch(`${runHost(env)}/api/v1/void-or-refund`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  })
  const d = await r.json().catch(() => ({}))
  if (!r.ok) throw new Error(d?.message || d?.error_description || d?.resp_text || `Run void/refund failed: ${r.status}`)
  return d
}

// Vault a tokenized card without charging ($0 auth). Used when the customer
// checks "save for autopay" during a one-time invoice payment.
async function runVaultCreate(env: string, token: string, body: Record<string, unknown>) {
  const r = await fetch(`${runHost(env)}/api/v1/vault_payment_accounts`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  })
  const d = await r.json().catch(() => ({}))
  if (!r.ok) throw new Error(d?.message || `Run Merchant vault create failed: ${r.status}`)
  return d
}

// ---- decline explanations -------------------------------------------------------
// Run/TSYS response codes we can name confidently — from TSYS/Genesis docs and
// codes observed on our own account (595 = the Oct surcharge/ZIP case). Codes
// not in the map fall back to the raw "text (code NNN)" so we never invent a
// meaning.
const DECLINE_CODES: Record<string, string> = {
  "500": "Decline — the bank declined without giving a specific reason",
  "505": "Insufficient funds",
  "510": "CVN mismatch — the card security code we have is wrong",
  "541": "Expired card",
  "591": "Issuer unavailable — worth one retry later",
  "595": "Surcharge not supported — usually the billing ZIP on file is missing or wrong",
}

// What staff can tell a customer when the bank gives no detail (code 500).
// Only the cardholder hears the real reason from the bank.
const GENERIC_DECLINE_REASONS =
  "Likely causes: a bank fraud/risk block (common on first card-on-file charges), the card restricted for online or recurring payments, the card not activated or the account closed, the billing ZIP on file with us not matching the bank's, a daily or per-transaction limit, or the bank returning insufficient funds generically. " +
  "The customer should call the number on the back of the card — the bank only tells the cardholder the specific reason. Don't keep retrying; repeated attempts can trigger more fraud blocks."

function explainDecline(res: Record<string, unknown>): { summary: string, note: string } {
  const code = res.response_code != null ? String(res.response_code) : ""
  const text = String(res.resp_text || "Declined")
  const known = code ? DECLINE_CODES[code] : undefined
  const summary = known ? `${DECLINE_CODES[code]} (code ${code})` : `${text}${code ? ` (code ${code})` : ""}`
  const note = code === "500" || (!known && !code) ? `${summary}. ${GENERIC_DECLINE_REASONS}` : `${summary}.`
  return { summary, note }
}

// Run hasn't enabled the WEB entry class on the ACH MID (pending on their
// side since 2026-11-30): every ACH charge declines "doc type web not allowed"
// (code 99) no matter whose bank account it is. Detect that specific decline so
// the pay screens can offer "queue my bank payment" instead of a dead end.
// Run hasn't enabled the requested ACH entry class on the MID — the gateway
// answers "doc type ppd not allowed" / "doc type ccd not allowed" etc. with
// response code 99. (WEB was the original blocker; any entry class can be
// blocked per-MID the same way.)
function isAchEntryBlocked(res: Record<string, unknown>): boolean {
  return /doc type \w+ not allowed/i.test(String(res.resp_text || "")) || String(res.response_code ?? "") === "99"
}

// ---- invoice email (SendGrid) -------------------------------------------------
// Plain-text fallback for the invoice email (same content as the HTML below).
// ---- branded document template (owner ask 2026-12-02) -------------------------
// Invoice + receipt emails share one shell modeled on the owner's receipt
// mock-up: logo + wordmark left, green doc-type band (INVOICE / RECEIPT +
// doc number) right, light-green accent stripe, dark footer bar with
// phone / website / email. Colors sampled from the mock-up artwork.
const BRAND = { green: "#009A51", lightGreen: "#7EC84D", ink: "#1D2120", navy: "#232B3A", muted: "#5d6b63", line: "#e3e9e4", zebra: "#f4f7f4" }
const escHtml = (t: unknown) => String(t ?? "").replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" } as Record<string, string>)[ch])
const usd = (v: unknown) => "$" + Number(v || 0).toFixed(2)
const mmddyyyy = (ts: unknown) => {
  if (!ts) return ""
  const d = new Date(String(ts).length === 10 ? String(ts) + "T12:00:00" : String(ts))
  return isNaN(d.getTime()) ? String(ts).slice(0, 10) : `${String(d.getMonth() + 1).padStart(2, "0")}/${String(d.getDate()).padStart(2, "0")}/${d.getFullYear()}`
}

function docShell(s: Record<string, unknown>, kind: "INVOICE" | "RECEIPT", docNumber: string, bodyHtml: string) {
  const logo = String(s.logo_url || "")
  const wordmark = String(s.company_name || "Valet Waste FL").toUpperCase()
  const phone = escHtml(s.company_phone || "")
  const site = escHtml(String(s.company_website || "").replace(/^https?:\/\//, ""))
  const email = escHtml(s.company_email || "")
  const footerBits = [phone && `📞 ${phone}`, site && `🌐 ${site}`, email && `✉️ ${email}`].filter(Boolean)
  return `<!DOCTYPE html><html><body style="margin:0;padding:24px 10px;background:#eef1ee;font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif">
  <div style="max-width:600px;margin:0 auto;background:#ffffff;border:1px solid #dfe5df;border-radius:6px;overflow:hidden">
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0">
      <tr>
        <td style="padding:20px 8px 18px 24px;vertical-align:middle">
          ${logo ? `<img src="${escHtml(logo)}" alt="${wordmark}" style="width:148px;max-width:148px;height:auto;display:block" />` : `<div style="font-size:22px;font-weight:800;color:${BRAND.green}">${escHtml(wordmark)}</div>`}
          <div style="font-size:14px;font-weight:800;color:${BRAND.navy};letter-spacing:.09em;margin-top:8px">${escHtml(wordmark)}</div>
        </td>
        <td style="background:${BRAND.green};color:#ffffff;text-align:right;padding:0 22px;vertical-align:middle;width:230px">
          <!-- Geometric corner per the mock-up: dark shard top-right, light-
               green diagonal stripe along the bottom edge. Border-triangle
               technique (no positioning) so it degrades gracefully in clients
               that can't do absolutely-positioned shapes. -->
          <div style="font-size:0;line-height:0;text-align:right;margin:0 -22px 0 0">
            <div style="display:inline-block;width:0;height:0;border-top:22px solid ${BRAND.ink};border-left:84px solid transparent"></div>
          </div>
          <div style="font-size:27px;font-weight:800;letter-spacing:.05em;line-height:1;padding-top:8px">${kind}</div>
          <div style="font-size:13px;font-weight:700;margin-top:7px">${escHtml(docNumber)}</div>
          <div style="font-size:0;line-height:0;text-align:right;margin:16px -22px 0 -22px">
            <div style="display:inline-block;width:0;height:0;border-bottom:24px solid ${BRAND.lightGreen};border-left:226px solid transparent"></div>
          </div>
        </td>
      </tr>
    </table>
    <div style="height:6px;background:${BRAND.lightGreen};font-size:0;line-height:0">&#8202;</div>
    ${bodyHtml}
    <div style="background:${BRAND.ink};color:#ffffff;padding:14px 22px;font-size:13px;text-align:center">
      ${footerBits.join("&nbsp;&nbsp;·&nbsp;&nbsp;")}
    </div>
  </div>
</body></html>`
}

// Line-items table in the mock-up's style: green column band, zebra rows,
// Description | Qty | Price | Amount. Per-line visit notes and proof-of-service
// photos ride inside the Description cell (invoice only — pass empty maps for
// receipts).
function lineItemsTable(items: Array<Record<string, unknown>>, photosByStop: Map<string, string[]> = new Map(), notesByStop: Map<string, string> = new Map()) {
  const thumbs = (it: Record<string, unknown>) => {
    const urls = it.stop_id ? photosByStop.get(String(it.stop_id)) || [] : []
    if (!urls.length) return ""
    return `<div style="margin-top:8px">${urls.map((u) => `<a href="${u}" target="_blank"><img src="${u}" alt="Service photo" style="width:92px;height:92px;object-fit:cover;border-radius:8px;border:1px solid ${BRAND.line};margin:0 6px 6px 0;display:inline-block;vertical-align:top" /></a>`).join("")}<div style="clear:both"></div></div>`
  }
  const visitNote = (it: Record<string, unknown>) => {
    const note = it.stop_id ? notesByStop.get(String(it.stop_id)) : ""
    return note ? `<div style="margin-top:4px;font-size:12.5px;color:#7c8a82;font-style:italic">📝 ${escHtml(note)}</div>` : ""
  }
  const rows = items
    .map((it, idx) => `<tr style="background:${idx % 2 ? BRAND.zebra : "#ffffff"}">
      <td style="padding:10px 12px;border-bottom:1px solid ${BRAND.line};font-size:13.5px;color:#1a2420">${it.title ? `<div style="font-weight:700">${escHtml(it.title)}</div>` : ""}${escHtml(it.description || (it.title ? "" : "Service"))}${visitNote(it)}${thumbs(it)}</td>
      <td style="padding:10px 12px;border-bottom:1px solid ${BRAND.line};font-size:13.5px;color:${BRAND.muted};text-align:center;white-space:nowrap">${escHtml(it.quantity)}</td>
      <td style="padding:10px 12px;border-bottom:1px solid ${BRAND.line};font-size:13.5px;color:${BRAND.muted};text-align:right;white-space:nowrap">${usd(it.unit_price)}</td>
      <td style="padding:10px 12px;border-bottom:1px solid ${BRAND.line};font-size:13.5px;color:#1a2420;text-align:right;white-space:nowrap">${usd(it.amount)}</td>
    </tr>`)
    .join("")
  return `<table style="width:100%;border-collapse:collapse">
    <tr style="background:${BRAND.green}">
      <th style="padding:10px 12px;text-align:left;font-size:13px;color:#ffffff;font-weight:800">Description</th>
      <th style="padding:10px 12px;text-align:center;font-size:13px;color:#ffffff;font-weight:800">Qty</th>
      <th style="padding:10px 12px;text-align:right;font-size:13px;color:#ffffff;font-weight:800">Price</th>
      <th style="padding:10px 12px;text-align:right;font-size:13px;color:#ffffff;font-weight:800">Amount</th>
    </tr>
    ${rows}
  </table>`
}

// Assign (or reuse) the RCT-XXXXX receipt number. Best-effort: a receipt
// number is nice-to-have on the email, never worth failing a charge over.
async function assignReceiptNumber(invId: string, current?: string | null): Promise<string> {
  if (current) return String(current)
  try {
    const r = await sbPost("rpc/next_receipt_number", {})
    const num = await r.json()
    const clean = String(num || "").replace(/"/g, "")
    if (!/^RCT-\d+$/.test(clean)) return ""
    await sbPatch(`invoices?id=eq.${enc(invId)}`, { receipt_number: clean })
    return clean
  } catch (_e) { return "" }
}

// Receipt body — mirrors the owner's mock-up: INVOICE TO block + payment
// method left, Date + big AMOUNT PAID right, line table, totals with the
// green total box, thank-you line.
function receiptEmailHtml(c: Record<string, unknown>, s: Record<string, unknown>, inv: Record<string, unknown>, items: Array<Record<string, unknown>>, opts: { receiptNumber: string, charged: number, fee: number, methodLabel: string, transId: string }) {
  const meta = `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:0 0 18px">
    <tr>
      <td style="vertical-align:top;padding-right:14px">
        <div style="font-size:11px;color:${BRAND.muted};font-weight:800;letter-spacing:.07em">INVOICE&nbsp;TO :</div>
        <div style="font-size:16px;font-weight:800;color:${BRAND.navy};margin-top:6px">${escHtml(inv.bill_to_name || c.name || "Customer")}</div>
        ${c.email ? `<div style="font-size:12.5px;color:${BRAND.muted};margin-top:3px">${escHtml(c.email)}</div>` : ""}
        ${c.phone ? `<div style="font-size:12.5px;color:${BRAND.muted};margin-top:3px">${escHtml(c.phone)}</div>` : ""}
        <div style="font-size:13px;color:#1a2420;margin-top:16px">Payment Method</div>
        <div style="font-size:13px;font-weight:700;color:${BRAND.navy};font-style:italic;margin-top:2px">${escHtml(opts.methodLabel)}</div>
      </td>
      <td style="vertical-align:top;text-align:right;white-space:nowrap">
        <div style="font-size:13px;color:#1a2420">Date&nbsp;:&nbsp;<b>${mmddyyyy(inv.run_paid_at || inv.paid_at || new Date().toISOString())}</b></div>
        <div style="font-size:13px;font-weight:800;letter-spacing:.05em;margin-top:16px">AMOUNT&nbsp;PAID</div>
        <div style="font-size:26px;font-weight:800;color:#1a2420;margin-top:4px">USD:&nbsp;${usd(opts.charged)}</div>
      </td>
    </tr>
  </table>`
  const totals = `<table style="width:100%;border-collapse:collapse;margin-top:6px">
    <tr><td style="padding:6px 12px;font-size:13.5px;color:${BRAND.muted};text-align:right">Sub-total :</td><td style="padding:6px 12px;font-size:13.5px;color:#1a2420;text-align:right;white-space:nowrap;width:130px">${usd(inv.subtotal)}</td></tr>
    ${opts.fee > 0 ? `<tr><td style="padding:6px 12px;font-size:13.5px;color:${BRAND.muted};text-align:right">Credit card fee</td><td style="padding:6px 12px;font-size:13.5px;color:#1a2420;text-align:right;white-space:nowrap">${usd(opts.fee)}</td></tr>` : ""}
    <tr><td></td><td style="padding:10px 12px;text-align:right"><span style="display:inline-block;background:${BRAND.green};color:#ffffff;font-size:16px;font-weight:800;padding:10px 22px;border-radius:3px">${usd(opts.charged)}</span></td></tr>
  </table>`
  return docShell(s, "RECEIPT", opts.receiptNumber || String(inv.receipt_number || ""), `
  <div style="padding:22px 24px 26px">
    <div style="font-size:12.5px;color:#1a2420;margin-bottom:10px">Invoice <b>${escHtml(inv.number)}</b></div>
    ${meta}
    ${lineItemsTable(items)}
    ${totals}
    ${opts.transId ? `<div style="margin-top:12px;font-size:11.5px;color:#7c8a82">Transaction ${escHtml(opts.transId)}</div>` : ""}
    <p style="margin:18px 0 0;font-size:13px;color:${BRAND.muted}">Thank you for your business! Your full service history is available anytime in your client portal.</p>
  </div>`)
}

function invoiceEmailText(c: Record<string, unknown>, s: Record<string, unknown>, inv: Record<string, unknown>, items: Array<Record<string, unknown>>, url: string) {
  const company = s.company_name || "Valet Waste FL"
  const money = (v: unknown) => "$" + Number(v || 0).toFixed(2)
  const lines = items.map((it) => `  ${it.title ? it.title + ": " : ""}${it.description || "Service"} x${it.quantity} — ${money(it.amount)}`)
  return [
    `Hi ${c.name || "there"},`,
    ``,
    `Invoice ${inv.number} from ${company} is ready.`,
    inv.bill_to_name ? `Billed to: ${inv.bill_to_name}${inv.bill_to_email ? ` (${inv.bill_to_email})` : ""}` : "",
    ...lines,
    `Subtotal: ${money(inv.subtotal)}`,
    Number(inv.discount) ? `Discount: -${money(inv.discount)}` : "",
    `Total due${inv.due_date ? ` by ${String(inv.due_date).slice(0, 10)}` : ""}: ${money(inv.total)}`,
    ``,
    `Pay online: ${url}`,
    inv.notes ? `\nNotes: ${inv.notes}` : "",
    s.invoice_terms ? `\n${s.invoice_terms}` : "",
    ``,
    `Thank you!`,
    [s.company_name, s.company_phone, s.company_email].filter(Boolean).join(" · "),
  ].filter((l) => l !== "").join("\n")
}

// Service photos for an invoice, keyed by the stop each line item bills —
// rendered at SEND time, so photos added before the email goes out are
// included automatically. Returns Map<stop_id, urls[]>.
async function invoiceStopPhotos(invoiceId: string) {
  const items = await sbGet(`invoice_line_items?invoice_id=eq.${invoiceId}&select=stop_id`)
  const stopIds = [...new Set(items.map((i: any) => i.stop_id).filter(Boolean))]
  if (!stopIds.length) return new Map<string, string[]>()
  const idList = stopIds.map((id: string) => enc(String(id))).join(",")
  const photos = await sbGet(`stop_photos?stop_id=in.(${idList})&select=stop_id,path&order=created_at.asc`)
  const byStop = new Map<string, string[]>()
  for (const p of photos) {
    const url = `${SUPABASE_URL}/storage/v1/object/public/stop-photos/${enc(String(p.path))}`
    if (!byStop.has(p.stop_id)) byStop.set(p.stop_id, [])
    byStop.get(p.stop_id)!.push(url)
  }
  return byStop
}

// Driver's visit note for each stop a line item bills (route_stops.checkin_note)
// — same render-time join as the photos, so a note edited after the invoice was
// drafted still shows when the email goes out. Returns Map<stop_id, note>.
async function invoiceStopNotes(invoiceId: string) {
  const items = await sbGet(`invoice_line_items?invoice_id=eq.${invoiceId}&select=stop_id`)
  const stopIds = [...new Set(items.map((i: any) => i.stop_id).filter(Boolean))]
  if (!stopIds.length) return new Map<string, string>()
  const idList = stopIds.map((id: string) => enc(String(id))).join(",")
  const stops = await sbGet(`route_stops?id=in.(${idList})&select=id,checkin_note`)
  const byStop = new Map<string, string>()
  for (const s of stops) {
    const note = String(s.checkin_note || "").trim()
    if (note) byStop.set(s.id, note)
  }
  return byStop
}

function invoiceEmailHtml(c: Record<string, unknown>, s: Record<string, unknown>, inv: Record<string, unknown>, items: Array<Record<string, unknown>>, url: string, photosByStop: Map<string, string[]> = new Map(), attachedPhotos: Array<{ url: string, taken_on?: string | null, note?: string | null, isImage?: boolean, name?: string }> = [], notesByStop: Map<string, string> = new Map()) {
  // Bill-to override (e.g. a property manager's end client, for insurance):
  // rendered ONLY when set. The greeting still uses the real customer (the
  // email recipient).
  const billTo = [inv.bill_to_name, inv.bill_to_email, inv.bill_to_phone].some((v) => String(v || "").trim())
    ? `<div>
        ${inv.bill_to_name ? `<div style="font-size:15px;font-weight:800;color:${BRAND.navy}">${escHtml(inv.bill_to_name)}</div>` : ""}
        ${inv.bill_to_email ? `<div style="font-size:12.5px;color:${BRAND.muted};margin-top:3px">${escHtml(inv.bill_to_email)}</div>` : ""}
        ${inv.bill_to_phone ? `<div style="font-size:12.5px;color:${BRAND.muted};margin-top:3px">${escHtml(inv.bill_to_phone)}</div>` : ""}
      </div>`
    : ""
  const attached = attachedPhotos.length ? (() => {
    const imgs = attachedPhotos.filter((p) => p.isImage !== false)
    const files = attachedPhotos.filter((p) => p.isImage === false)
    return `${imgs.length ? `<div style="margin:22px 0 0;border-top:1px solid ${BRAND.line};padding-top:18px">
      <div style="font-size:12px;color:#7c8a82;text-transform:uppercase;letter-spacing:.04em;margin-bottom:12px">Service photos</div>
      <div style="display:grid;grid-template-columns:repeat(2,1fr);gap:8px">
        ${imgs.map((p) => `<div>
          <a href="${p.url}" target="_blank"><img src="${p.url}" alt="Service photo" style="width:100%;border-radius:8px;border:1px solid ${BRAND.line};display:block" /></a>
          ${(p.taken_on || p.note) ? `<div style="font-size:11px;color:#9aa69e;margin-top:4px">${escHtml([p.taken_on, p.note].filter(Boolean).join(" — "))}</div>` : ""}
        </div>`).join("")}
      </div>
    </div>` : ""}${files.length ? `<div style="margin:22px 0 0;border-top:1px solid ${BRAND.line};padding-top:18px">
      <div style="font-size:12px;color:#7c8a82;text-transform:uppercase;letter-spacing:.04em;margin-bottom:12px">Attachments</div>
      ${files.map((p) => `<div style="margin:0 0 8px"><a href="${p.url}" target="_blank" style="display:block;border:1px solid ${BRAND.line};border-radius:9px;padding:11px 14px;text-decoration:none;color:#1a2420;font-size:14px;font-weight:600">📎 ${escHtml(p.name || "Attachment")}</a>${p.note ? `<div style="font-size:11px;color:#9aa69e;margin-top:3px">${escHtml(p.note)}</div>` : ""}</div>`).join("")}
    </div>` : ""}`
  })() : ""
  const body = `<div style="padding:22px 24px 26px">
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:0 0 18px">
      <tr>
        <td style="vertical-align:top;padding-right:14px">
          <div style="font-size:11px;color:${BRAND.muted};font-weight:800;letter-spacing:.07em">INVOICE&nbsp;TO :</div>
          <div style="margin-top:6px">${billTo || `<div style="font-size:15px;font-weight:800;color:${BRAND.navy}">${escHtml(c.name || "Customer")}</div>${c.email ? `<div style="font-size:12.5px;color:${BRAND.muted};margin-top:3px">${escHtml(c.email)}</div>` : ""}`}</div>
        </td>
        <td style="vertical-align:top;text-align:right;white-space:nowrap">
          <div style="font-size:13px;color:#1a2420">Date&nbsp;:&nbsp;<b>${mmddyyyy(inv.issue_date || inv.due_date)}</b></div>
          ${inv.due_date ? `<div style="font-size:12px;color:${BRAND.muted};margin-top:4px">Due&nbsp;:&nbsp;${mmddyyyy(inv.due_date)}</div>` : ""}
          <div style="font-size:13px;font-weight:800;letter-spacing:.05em;margin-top:14px">AMOUNT&nbsp;DUE</div>
          <div style="font-size:26px;font-weight:800;color:#1a2420;margin-top:4px">USD:&nbsp;${usd(inv.total)}</div>
        </td>
      </tr>
    </table>
    ${lineItemsTable(items, photosByStop, notesByStop)}
    <table style="width:100%;border-collapse:collapse;margin-top:6px">
      <tr><td style="padding:6px 12px;font-size:13.5px;color:${BRAND.muted};text-align:right">Sub-total :</td><td style="padding:6px 12px;font-size:13.5px;color:#1a2420;text-align:right;white-space:nowrap;width:130px">${usd(inv.subtotal)}</td></tr>
      ${Number(inv.discount) ? `<tr><td style="padding:6px 12px;font-size:13.5px;color:${BRAND.muted};text-align:right">Discount</td><td style="padding:6px 12px;font-size:13.5px;color:#1a2420;text-align:right;white-space:nowrap">-${usd(inv.discount)}</td></tr>` : ""}
      <tr><td></td><td style="padding:10px 12px;text-align:right"><span style="display:inline-block;background:${BRAND.green};color:#ffffff;font-size:16px;font-weight:800;padding:10px 22px;border-radius:3px">${usd(inv.total)}</span></td></tr>
    </table>
    <div style="text-align:center;margin:24px 0 6px">
      <a href="${url}" style="display:inline-block;background:${BRAND.green};color:#ffffff;text-decoration:none;font-size:15px;font-weight:800;padding:13px 38px;border-radius:4px;letter-spacing:.03em">Pay Now</a>
      <div style="font-size:12px;color:#7c8a82;margin-top:10px;word-break:break-all">Or paste this link: ${url}</div>
    </div>
    ${attached}
    ${inv.notes ? `<p style="margin:18px 0 0;font-size:13px;color:${BRAND.muted}"><b>Notes:</b> ${escHtml(inv.notes)}</p>` : ""}
    ${s.invoice_terms ? `<p style="margin:14px 0 0;font-size:12px;color:#7c8a82;border-top:1px solid ${BRAND.line};padding-top:14px">${escHtml(s.invoice_terms)}</p>` : ""}
  </div>`
  return docShell(s, "INVOICE", String(inv.number || ""), body)
}
async function sendInvoiceEmail(to: string, subject: string, html: string, text: string, fromName: string, meta: Record<string, unknown> = {}) {
  const key = Deno.env.get("SENDGRID_API_KEY")
  if (!key) throw new Error("SENDGRID_API_KEY is not configured.")
  const from = Deno.env.get("SENDGRID_FROM") || "valetwastefl@allsynccrm.com"
  const r = await fetch("https://api.sendgrid.com/v3/mail/send", {
    method: "POST",
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      personalizations: [{ to: [{ email: to }] }],
      from: { email: from, name: fromName },
      subject,
      // Deliverability: keep the Pay Now href pointing straight at the portal.
      // SendGrid's default click tracking would rewrite it to a sendgrid.net
      // URL while the email displays the real portal link — that
      // visible/actual URL mismatch is a classic spam/phishing flag.
      tracking_settings: { click_tracking: { enable: false }, open_tracking: { enable: false } },
      content: [
        { type: "text/plain", value: text },
        { type: "text/html", value: html },
      ],
    }),
  })
  if (!r.ok) {
    const msg = `SendGrid ${r.status}: ${await r.text()}`
    await logEmail({ to_email: to, from_email: from, subject, body_text: text, body_html: html, status: "failed", error: msg.slice(0, 500), purpose: "invoice", ...meta })
    throw new Error(msg)
  }
  await logEmail({ to_email: to, from_email: from, subject, body_text: text, body_html: html, status: "sent", purpose: "invoice", ...meta })
}

// ---- staff auth for save_credentials -----------------------------------------
async function isStaff(req: Request): Promise<boolean> {
  return (await staffProfile(req)).staff
}

// Same auth path as isStaff, but also returns the caller's display name —
// used for the `user_identifier` on refunds (their audit trail) and activity
// actor attribution.
async function staffProfile(req: Request): Promise<{ staff: boolean; name: string | null; uid: string | null }> {
  const t = (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "")
  if (!t) return { staff: false, name: null, uid: null }
  if (t === SERVICE_KEY) return { staff: true, name: "System", uid: null }
  const ures = await fetch(`${SUPABASE_URL}/auth/v1/user`, { headers: { apikey: SERVICE_KEY, Authorization: `Bearer ${t}` } })
  if (!ures.ok) return { staff: false, name: null, uid: null }
  const uid = (await ures.json())?.id
  if (!uid) return { staff: false, name: null, uid: null }
  const prof = await sbGet(`profiles?id=eq.${uid}&select=role,full_name,email`)
  const p = prof?.[0] || {}
  return { staff: ["admin", "staff"].includes(p.role), name: p.full_name || p.email || null, uid }
}

// ---- shared invoice-send helpers ----------------------------------------------
// Mint (or reuse) the portal pay link for an invoice and mark it sent. Shared
// by the email_invoice action, the billing run's SMS path, and the data layer.
async function mintPayLink(inv: Record<string, unknown>, cust: Record<string, unknown>, origin?: string): Promise<string> {
  if (!cust?.portal_slug) throw new Error("This customer has no portal — add a portal slug first.")
  const base = String(origin || PORTAL_ORIGIN).replace(/\/$/, "")
  let url = inv.payment_url as string | null
  if (!url) {
    url = `${base}/?portal=${enc(String(cust.portal_slug))}&pay_invoice=${enc(String(inv.id))}`
    const patch: Record<string, unknown> = { payment_url: url }
    if (inv.status === "draft") {
      patch.status = "sent"
      patch.sent_at = new Date().toISOString()
    }
    await sbPatch(`invoices?id=eq.${inv.id}`, patch)
  }
  return url
}

// The full HTML invoice email (line items, photos, Pay Now) used by both the
// email_invoice action and the billing run. Throws with a readable message.
async function emailInvoiceInternal(invoiceId: string, origin?: string): Promise<{ ok: boolean, url?: string, to?: string, error?: string, status?: number }> {
  const inv = (await sbGet(
    `invoices?id=eq.${enc(invoiceId)}&select=id,number,customer_id,status,payment_url,subtotal,discount,total,due_date,issue_date,notes,bill_to_name,bill_to_email,bill_to_phone`,
  ))[0]
  if (!inv) return { ok: false, error: "Invoice not found.", status: 404 }
  if (inv.status === "void") return { ok: false, error: "This invoice is void.", status: 400 }
  if (inv.status === "paid") return { ok: false, error: "This invoice is already paid.", status: 400 }
  if (!await notifEnabled("client_invoice_email")) return { ok: false, error: "Invoice emails are turned off in the Notifications tab.", status: 400 }
  const cust = (await sbGet(`customers?id=eq.${inv.customer_id}&select=name,email,portal_slug`))[0]
  if (!cust?.email) return { ok: false, error: "This customer has no email on file.", status: 400 }

  const url = await mintPayLink(inv, cust, origin)

  const items = await sbGet(`invoice_line_items?invoice_id=eq.${inv.id}&select=title,description,quantity,unit_price,amount,stop_id&order=position`)
  const photosByStop = await invoiceStopPhotos(String(inv.id))
  const notesByStop = await invoiceStopNotes(String(inv.id)).catch(() => new Map<string, string>())
  // Manually attached photos (admin "Add photos"): ones tied to a line's
  // stop merge into that line's thumbnails; the rest render in the
  // trailing "Service photos" grid.
  const lineStopIds = new Set(items.filter((i: any) => i.stop_id).map((i: any) => String(i.stop_id)))
  const attachedPhotos: Array<{ url: string, taken_on?: string | null, note?: string | null, isImage: boolean, name: string }> = []
  try {
    const invPhotos = await sbGet(`invoice_photos?invoice_id=eq.${enc(String(inv.id))}&select=stop_id,path,taken_on,note&order=created_at.asc`)
    for (const p of invPhotos || []) {
      const purl = `${SUPABASE_URL}/storage/v1/object/public/stop-photos/${enc(String(p.path))}`
      if (p.stop_id && lineStopIds.has(String(p.stop_id))) {
        if (!photosByStop.has(String(p.stop_id))) photosByStop.set(String(p.stop_id), [])
        photosByStop.get(String(p.stop_id))!.push(purl)
      } else {
        // Invoice-level attach (incl. one-time invoices with no stop):
        // images ride the photo grid; other files render as download links.
        const isImage = /\.(jpe?g|png|gif|webp)$/i.test(String(p.path || ""))
        attachedPhotos.push({ url: purl, taken_on: p.taken_on, note: p.note, isImage, name: p.note || String(p.path || "attachment").split("/").pop() })
      }
    }
  } catch (_e) { /* attachments never block the email */ }
  const s: any = await getSettings()
  const company = s.company_name || "Valet Waste FL"
  const money = (v: unknown) => "$" + Number(v || 0).toFixed(2)
  const subject = `${company} — Invoice ${inv.number} (${money(inv.total)})`
  await sendInvoiceEmail(
    cust.email,
    subject,
    invoiceEmailHtml(cust, s, inv, items, url, photosByStop, attachedPhotos, notesByStop),
    invoiceEmailText(cust, s, inv, items, url),
    company,
    { customer_id: inv.customer_id, related_type: "invoice", related_id: String(inv.number || inv.id) },
  )
  return { ok: true, url, to: cust.email }
}

// Post-charge receipt — sent on EVERY payment path (billing-run card charges,
// customer pay-link payments by card or bank, and queued ACH retries), so the
// customer always gets a branded "your payment was received" email. Best-effort:
// a failed receipt never fails the charge. Numbered RCT-XXXXX (migration 0083).
async function sendReceiptEmail(
  cust: Record<string, unknown>,
  inv: Record<string, unknown>,
  items: Array<Record<string, unknown>>,
  opts: { charged: number, fee: number, methodLabel: string, transId: string },
) {
  try {
    const key = Deno.env.get("SENDGRID_API_KEY")
    if (!key || !cust?.email) return
    const from = Deno.env.get("SENDGRID_FROM") || "valetwastefl@allsynccrm.com"
    const s: any = await getSettings()
    const company = s.company_name || "Valet Waste FL"
    const receiptNumber = await assignReceiptNumber(String(inv.id), inv.receipt_number)
    if (receiptNumber) inv.receipt_number = receiptNumber
    const charged = Math.round(opts.charged * 100) / 100
    const subject = `${company} — Payment receipt${receiptNumber ? ` ${receiptNumber}` : ""} for invoice ${inv.number}`
    const text = [
      `Hi ${cust.name || "there"},`,
      ``,
      `This confirms your payment of USD $${charged.toFixed(2)} for invoice ${inv.number} was received (${opts.methodLabel}).`,
      opts.fee > 0 ? `That includes a $${opts.fee.toFixed(2)} card processing surcharge.` : "",
      receiptNumber ? `Receipt ${receiptNumber}` : "",
      `Service period and line items are available anytime in your portal.`,
      ``,
      `Thank you!`,
      [s.company_name, s.company_phone, s.company_email].filter(Boolean).join(" · "),
    ].filter((l) => l !== "").join("\n")
    const html = receiptEmailHtml(cust, s, inv, items, { receiptNumber, charged, fee: opts.fee, methodLabel: opts.methodLabel, transId: opts.transId })
    const r = await fetch("https://api.sendgrid.com/v3/mail/send", {
      method: "POST",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        personalizations: [{ to: [{ email: cust.email }] }],
        from: { email: from, name: company },
        subject,
        tracking_settings: { click_tracking: { enable: false }, open_tracking: { enable: false } },
        content: [{ type: "text/plain", value: text }, { type: "text/html", value: html }],
      }),
    })
    await logEmail({
      to_email: cust.email, from_email: from, subject, body_text: text, body_html: html,
      status: r.ok ? "sent" : "failed",
      ...(r.ok ? {} : { error: `SendGrid ${r.status}: ${(await r.text()).slice(0, 500)}` }),
      purpose: "receipt", related_type: "invoice", related_id: String(inv.number || inv.id), customer_id: inv.customer_id,
    })
  } catch (e) {
    console.error("receipt email failed", e)
  }
}

// ---- HTTP entry --------------------------------------------------------------
Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS })
  const json = (b: unknown, status = 200) =>
    new Response(JSON.stringify(b), { status, headers: { ...CORS, "Content-Type": "application/json" } })

  try {
    const body = await req.json()
    const { action } = body

    if (action === "status") {
      const s = await getSettings()
      // Return masked secrets for display — never plaintext here. Plaintext is
      // only returned by reveal_verify after a code is confirmed.
      return json({
        connected: !!(s.run_mid && s.run_public_key && s.run_refresh_token),
        ready: !!(s.run_mid && s.run_public_key && s.run_refresh_token),
        env: s.run_env || "production",
        mid: s.run_mid || null,
        fields: {
          mid: s.run_mid ? { set: true, masked: mask(s.run_mid) } : { set: false },
          public_key: s.run_public_key ? { set: true, masked: mask(s.run_public_key) } : { set: false },
          api_key: s.run_api_key ? { set: true, masked: mask(s.run_api_key) } : { set: false },
          refresh_token: s.run_refresh_token ? { set: true, masked: mask(s.run_refresh_token) } : { set: false },
          webhook_secret: s.run_webhook_secret ? { set: true, masked: mask(s.run_webhook_secret) } : { set: false },
        },
        refresh_token_expires_at: s.run_refresh_token_expires_at || null,
        // ClientLoop (second processor) merchant-application state — the
        // apply wizard's persisted session/status. No secrets; the wizard
        // data lives in ClientLoop's hosted flow.
        clientloop: (s as Record<string, unknown>).clientloop && typeof (s as Record<string, unknown>).clientloop === "object"
          ? (s as Record<string, unknown>).clientloop
          : {},
        // Runner.js config for the staff "Take payment" form. The public key is
        // client-side by design (it's served to every portal pay page).
        runner: s.run_mid && s.run_public_key
          ? { public_key: s.run_public_key, mid: s.run_mid, env: s.run_env || "production" }
          : null,
      })
    }

    if (action === "fee_report") {
      // Read-only: report recent settled transactions (fees, rates) plus what
      // the gateway actually surcharged on our paid invoices. Used to answer
      // "what are our Run Merchant fees — % or flat?" Same exposure level as
      // `status` (no secrets, read-only).
      const s = await getSettings()
      const { token, mid, env } = await getAccessToken(s)
      let gateway: Record<string, unknown> = {}
      try {
        const r = await fetch(
          `https://apps.runpayments.io/ords/sprint/api/3p/v1/transactions?mid=${enc(mid)}&limit=50`,
          { headers: { Authorization: `Bearer ${token}` } },
        )
        if (r.ok) {
          const d = await r.json()
          const items = (d.items || []).map((t: Record<string, unknown>) => ({
            trans_date: t.trans_date,
            amount: t.amount,
            interchange_rate: t.interchange_rate,
            interchange_per_item: t.interchange_per_item,
            card_number: t.card_number,
            result: t.result,
            trans_id: t.trans_id,
          }))
          gateway = { ok: true, items }
        } else {
          gateway = { ok: false, status: r.status, body: (await r.text()).slice(0, 500) }
        }
      } catch (e) {
        gateway = { ok: false, error: e instanceof Error ? e.message : String(e) }
      }
      // Our own records: what the gateway added as surcharge on paid invoices.
      const paid = await sbGet(
        `invoices?status=eq.paid&total=gt.0&select=number,total,surcharge_amount,payment_method,paid_at&order=paid_at.desc&limit=50`,
      ).catch(() => [])
      const surcharges = paid
        .filter((i: Record<string, unknown>) => Number(i.surcharge_amount) > 0)
        .map((i: Record<string, unknown>) => ({
          number: i.number,
          total: i.total,
          surcharge_amount: i.surcharge_amount,
          surcharge_pct: Math.round((Number(i.surcharge_amount) / Number(i.total)) * 10000) / 100,
          method: i.payment_method,
        }))
      return json({ mid, env, gateway, surcharges })
    }

    // Read-only Reporting API data for the CRM Payments tab: `transactions`
    // (every card run through Run, with our invoice #/customer joined on when
    // the order_id is one of our invoice UUIDs) and `deposits` (the funding
    // batches that hit the bank). Date-range filtered here — the Reporting API
    // only supports exact-match `q` filters, but our volume is a few hundred
    // rows so pulling the full set and filtering server-side is cheap.
    if (action === "reporting") {
      if (!(await isStaff(req))) return json({ error: "Staff only." }, 403)
      const kind = body.kind === "deposits" ? "deposits" : "transactions"
      const dateRe = /^\d{4}-\d{2}-\d{2}$/
      const from = typeof body.from === "string" && dateRe.test(body.from) ? body.from : null
      const to = typeof body.to === "string" && dateRe.test(body.to) ? body.to : null
      const token = await getReportingToken()
      const items: Array<Record<string, unknown>> = []
      let offset = 0
      for (;;) {
        const r = await fetch(`${REPORTING_HOST}/api/3p/v1/${kind}?limit=1000&offset=${offset}`, { headers: { Authorization: `Bearer ${token}` } })
        if (!r.ok) throw new Error(`Run Reporting ${kind}: ${r.status} ${(await r.text()).slice(0, 300)}`)
        const d = await r.json()
        const batch = Array.isArray(d.items) ? d.items : []
        items.push(...batch)
        if (!d.hasMore || !batch.length) break
        offset += batch.length
      }
      const dateOf = (row: Record<string, unknown>) => String((kind === "deposits" ? row.funding_date : row.trans_date) || "").slice(0, 10)
      const filtered = (from || to)
        ? items.filter((row) => { const d = dateOf(row); if (!d) return false; if (from && d < from) return false; if (to && d > to) return false; return true })
        : items
      // Join our invoice number + customer name onto transactions whose
      // order_id is one of our invoice UUIDs.
      let invById = new Map<string, { number: string; customer: string | null }>()
      if (kind === "transactions" && filtered.length) {
        const uuids = [...new Set(filtered.map((t) => String(t.order_id || "")).filter((v) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v)))]
        if (uuids.length) {
          const invs = await sbGet(`invoices?id=in.(${uuids.map(enc).join(",")})&select=id,number,customer_id`).catch(() => [])
          const custIds = [...new Set((invs || []).map((i: Record<string, unknown>) => i.customer_id).filter(Boolean))] as string[]
          const custs = custIds.length ? await sbGet(`customers?id=in.(${custIds.map(enc).join(",")})&select=id,name`).catch(() => []) : []
          const custName = new Map((custs || []).map((c: Record<string, unknown>) => [c.id as string, c.name as string]))
          invById = new Map((invs || []).map((i: Record<string, unknown>) => [i.id as string, { number: i.number as string, customer: (custName.get(i.customer_id as string) || null) as string | null }]))
        }
      }
      const out = filtered.map((t) => {
        const link = invById.get(String(t.order_id || ""))
        return { ...t, invoice_number: link?.number || null, customer_name: link?.customer || null }
      })
      const sum = (rows: Array<Record<string, unknown>>, k: string) => rows.reduce((s, t) => s + Number(t[k] || 0), 0)
      const summary = kind === "deposits"
        ? { count: out.length, funding_total: sum(out, "funding_amount"), net_sales_total: sum(out, "net_sales"), fees_total: sum(out, "fees") + sum(out, "service_charges") + sum(out, "interchange_fees") }
        : { count: out.length, approved_count: out.filter((t) => t.result === "A").length, approved_total: sum(out.filter((t) => t.result === "A"), "amount"), declined_count: out.filter((t) => t.result === "C").length, fees_total: sum(out, "fee_amount") }
      return json({ kind, from, to, items: out, summary })
    }

    if (action === "save_credentials") {
      if (!(await isStaff(req))) return json({ error: "Staff only." }, 403)
      const patch: Record<string, unknown> = {}
      if (typeof body.mid === "string" && body.mid.trim()) patch.run_mid = body.mid.trim()
      if (typeof body.public_key === "string" && body.public_key.trim()) patch.run_public_key = body.public_key.trim()
      if (typeof body.refresh_token === "string" && body.refresh_token.trim()) {
        patch.run_refresh_token = body.refresh_token.trim()
        // Force a fresh access-token mint on next API call (unless a new
        // api_key arrives in this same save, below).
        patch.run_api_key = null
        patch.run_api_key_expires_at = null
      }
      if (typeof body.api_key === "string" && body.api_key.trim()) {
        // The portal-issued api_key lives ~1h; assume it was just generated so
        // charges can use it immediately. If it's actually stale, the charge
        // 401s and the refresh path takes over.
        patch.run_api_key = body.api_key.trim()
        patch.run_api_key_expires_at = new Date(Date.now() + 30 * 60000).toISOString()
      }
      if (body.env === "uat" || body.env === "production") patch.run_env = body.env
      if (typeof body.webhook_secret === "string" && body.webhook_secret.trim()) patch.run_webhook_secret = body.webhook_secret.trim()
      if (!Object.keys(patch).length) return json({ error: "Nothing to save — enter at least one value." }, 400)
      await sbPatch(`app_settings?id=eq.1`, patch)
      return json({ ok: true })
    }

    // ClientLoop merchant-application state (second processor, apply wizard).
    // Read-merge-write against the clientloop JSONB blob; only whitelisted
    // keys persist — the wizard's event detail must not dump arbitrary keys
    // into settings. Staff-only; no secrets involved.
    if (action === "save_clientloop") {
      if (!(await isStaff(req))) return json({ error: "Staff only." }, 403)
      const incoming = body.clientloop
      if (!incoming || typeof incoming !== "object" || Array.isArray(incoming)) {
        return json({ error: "A clientloop object is required." }, 400)
      }
      const cur = (await getSettings() as Record<string, unknown>).clientloop
      const merged: Record<string, unknown> = (cur && typeof cur === "object" && !Array.isArray(cur)) ? { ...cur } : {}
      for (const k of ["apply_session_id", "application_id", "application_status", "applied_at", "env"]) {
        if ((incoming as Record<string, unknown>)[k] !== undefined) {
          merged[k] = (incoming as Record<string, unknown>)[k] === null ? null : String((incoming as Record<string, unknown>)[k])
        }
      }
      await sbPatch(`app_settings?id=eq.1`, { clientloop: merged })
      return json({ ok: true, clientloop: merged })
    }

    if (action === "reveal_request") {
      // Always return generic success so the allowlist isn't leaked. Only
      // allowlisted emails actually get a code emailed.
      const email = String(body.email || "").trim().toLowerCase()
      const generic = { ok: true, message: "If that email is approved, a 6-digit code is on its way." }
      if (!REVEAL_ALLOWLIST.includes(email)) return json(generic)
      // 6-digit code.
      const code = String(Math.floor(100000 + Math.random() * 900000))
      await sbPost("run_reveal_codes", {
        email,
        code_hash: await sha256(code),
        expires_at: new Date(Date.now() + 15 * 60000).toISOString(),
      })
      try { await sendRevealEmail(email, code) } catch (e) { return json({ error: "Could not send the code email: " + (e instanceof Error ? e.message : String(e)) }) }
      return json(generic)
    }

    if (action === "reveal_verify") {
      const email = String(body.email || "").trim().toLowerCase()
      const code = String(body.code || "").trim()
      if (!REVEAL_ALLOWLIST.includes(email) || !code) return json({ error: "Invalid code." }, 400)
      const hash = await sha256(code)
      const rows = await sbGet(`run_reveal_codes?email=eq.${enc(email)}&code_hash=eq.${hash}&order=created_at.desc&limit=1`)
      const r = rows[0]
      if (!r || r.used_at || new Date(r.expires_at).getTime() < Date.now()) {
        return json({ error: "That code is invalid or expired — request a new one." }, 400)
      }
      await sbPatch(`run_reveal_codes?id=eq.${r.id}`, { used_at: new Date().toISOString() })
      const s = await getSettings()
      return json({
        ok: true,
        mid: s.run_mid || null,
        public_key: s.run_public_key || null,
        api_key: s.run_api_key || null,
        refresh_token: s.run_refresh_token || null,
        webhook_secret: s.run_webhook_secret || null,
      })
    }

    if (action === "payment_url") {
      // Accept either invoice_id (UUID) or number (e.g. "INV-1202").
      if (!body.invoice_id && !body.number) return json({ error: "Missing invoice_id or number." }, 400)
      const inv = (await sbGet(
        body.invoice_id
          ? `invoices?id=eq.${enc(String(body.invoice_id))}&select=id,number,customer_id,status,payment_url`
          : `invoices?number=eq.${enc(String(body.number).trim())}&select=id,number,customer_id,status,payment_url&order=issue_date.desc&limit=1`,
      ))[0]
      if (!inv) return json({ error: "Invoice not found." }, 404)
      const cust = (await sbGet(`customers?id=eq.${inv.customer_id}&select=portal_slug`))[0]
      if (!cust?.portal_slug) return json({ error: "This customer has no portal — add a portal slug first." }, 400)
      // Reuse an existing link if we already minted one; otherwise build it.
      let url = inv.payment_url
      const origin = String(body.origin || PORTAL_ORIGIN).replace(/\/$/, "")
      if (!url) {
        url = `${origin}/?portal=${enc(cust.portal_slug)}&pay_invoice=${enc(String(inv.id))}`
        const patch: Record<string, unknown> = { payment_url: url }
        if (inv.status === "draft") {
          patch.status = "sent"
          patch.sent_at = new Date().toISOString()
        }
        await sbPatch(`invoices?id=eq.${inv.id}`, patch)
      }
      return json({ ok: true, url })
    }

    if (action === "email_invoice") {
      if (!body.invoice_id) return json({ error: "Missing invoice_id." }, 400)
      const r = await emailInvoiceInternal(String(body.invoice_id), body.origin)
      if (!r.ok) return json({ error: r.error }, r.status || 400)
      return json({ ok: true, url: r.url, to: r.to })
    }

    if (action === "invoice_viewed") {
      // Stamped by the customer-facing pay pages the first time an invoice's
      // pay link is opened. Anon-ok (the pay pages are public), write is
      // scoped to a single timestamp and refuses paid/void invoices.
      if (!body.invoice_id) return json({ error: "Missing invoice_id." }, 400)
      const inv = (await sbGet(`invoices?id=eq.${enc(String(body.invoice_id))}&select=id,status,viewed_at`))[0]
      if (inv && !inv.viewed_at && inv.status !== "void") {
        await sbPatch(`invoices?id=eq.${inv.id}`, { viewed_at: new Date().toISOString() })
      }
      return json({ ok: true })
    }

    if (action === "log_pay_event") {
      // Stamped by the public pay pages when the Runner.js form fails BEFORE a
      // charge is attempted (form never loaded, or tokenization rejected the
      // bank/card details). These failures otherwise leave no trace: the
      // customer sees an error and gives up, and nothing reaches Run or the
      // invoice. Anon-ok like invoice_viewed; write is one capped activity_log
      // row, best-effort.
      const invoiceId = String(body.invoice_id || "")
      const method = body.method === "ach" ? "ach" : "card"
      const stage = String(body.stage || "").slice(0, 40)
      const errText = String(body.error || "").slice(0, 500)
      if (invoiceId) {
        try {
          const inv = (await sbGet(`invoices?id=eq.${enc(invoiceId)}&select=id,number,status`))[0]
          const label = method === "ach" ? "Bank (ACH)" : "Card"
          await sbPost("activity_log", {
            type: "payment_failed",
            actor: "Customer (portal)",
            summary: `${label} pay form failed for ${inv?.number || "invoice"} (${stage}) — ${errText}`,
            entity_type: "invoice",
            entity_id: invoiceId,
            meta: { method, stage, error: errText },
          })
        } catch (_e) { /* logging is best-effort */ }
      }
      return json({ ok: true })
    }

    if (action === "billing_run") {
      // Staff batch run (Billing run tab): walk the given open invoices ONE AT
      // A TIME, server-side. Card on file + billing zip → charge it and email
      // a receipt; otherwise send the invoice (email, or SMS when there's no
      // email). Declines/failures are recorded and the run moves on — the
      // caller gets a per-invoice result list and a cursor for the next chunk
      // (edge functions have a wall-clock limit, so long runs page through).
      if (!(await isStaff(req))) return json({ error: "Staff only." }, 403)
      const ids = Array.isArray(body.invoice_ids) ? body.invoice_ids.map(String) : []
      if (!ids.length) return json({ error: "No invoices selected." }, 400)
      const cursor = Math.max(0, Number(body.cursor) || 0)
      const limit = Math.min(10, Math.max(1, Number(body.limit) || 6))
      const batch = ids.slice(cursor, cursor + limit)
      const results: Array<Record<string, unknown>> = []
      let settings: RunSettings | null = null

      for (const invId of batch) {
        const inv = (await sbGet(
          `invoices?id=eq.${enc(invId)}&select=id,number,customer_id,status,total,payment_url`,
        ))[0]
        if (!inv) { results.push({ invoice_id: invId, outcome: "skipped", detail: "Invoice no longer exists." }); continue }
        if (inv.needs_review) { results.push({ invoice_id: invId, number: inv.number, outcome: "skipped", detail: "Flagged incorrect — needs review, not charged or sent." }); continue }
        if (inv.status === "paid" || inv.status === "void") {
          results.push({ invoice_id: invId, number: inv.number, outcome: "skipped", detail: `Already ${inv.status}.` })
          continue
        }
        const cust = (await sbGet(
          `customers?id=eq.${inv.customer_id}&select=id,name,email,phone,contact_phone,portal_slug,run_vault_id,run_vault_holder_id,run_card_zip,run_card_brand,run_card_last4`,
        ))[0] || {}
        const row: Record<string, unknown> = { invoice_id: invId, number: inv.number, customer_name: cust.name || "", total: Number(inv.total || 0) }

        try {
          const cents = Math.round(Number(inv.total || 0) * 100)
          const brand = String(cust.run_card_brand || "").toLowerCase()
          // American Express prohibits surcharging (and debit can never be
          // surcharged) — a saved Amex on the surcharge-enabled MID declines
          // with "Surcharge Not Supported" every time. Don't waste the
          // attempt: send the invoice instead and flag the row.
          const hasCard = !!(cust.run_vault_id && cust.run_card_zip) && brand !== "amex"
          if (hasCard && cents >= 50) {
            // Card on file: mark sent (no invoice email — the customer gets a
            // receipt AFTER the charge), then charge, one at a time.
            if (inv.status === "draft") {
              await sbPatch(`invoices?id=eq.${inv.id}`, { status: "sent", sent_at: new Date().toISOString() })
            }
            settings = settings || await getSettings()
            const { token, mid, env } = await getAccessToken(settings)
            const res = await runCharge(env, token, {
              mid,
              amount: cents,
              vault_id: cust.run_vault_id,
              vault_holder_id: cust.run_vault_holder_id || undefined,
              account_zip: cust.run_card_zip,
              capture: "Y",
              currency: "USD",
              cof: "M", // merchant-initiated, card on file
              cof_sched: "N", // ad-hoc staff batch, not the scheduled monthly run
              invoice_id: String(inv.id),
              order_id: String(inv.id),
              name: cust.name || undefined,
              email: cust.email || undefined,
            })
            if (res.result === "A") {
              const fee = Number(res.fee_amount) || 0
              await sbPatch(`invoices?id=eq.${inv.id}`, {
                status: "paid",
                paid_at: new Date().toISOString(),
                run_paid_at: new Date().toISOString(),
                run_trans_id: String(res.trans_id),
                surcharge_amount: fee,
                payment_method: "card",
                decline_code: null,
                decline_note: null,
                declined_at: null,
              })
              const items = await sbGet(`invoice_line_items?invoice_id=eq.${enc(String(inv.id))}&select=title,description,quantity,unit_price,amount,stop_id&order=position`).catch(() => [])
              inv.subtotal = inv.subtotal ?? inv.total
              inv.run_paid_at = new Date().toISOString()
              const last4 = cust.run_card_last4 ? ` ••${cust.run_card_last4}` : ""
              const brandLabel = cust.run_card_brand ? String(cust.run_card_brand).toUpperCase() : "Card"
              await sendReceiptEmail(cust, inv, items || [], {
                charged: Number(inv.total || 0) + fee,
                fee,
                methodLabel: `${brandLabel}${last4} — Card on file`,
                transId: String(res.trans_id || ""),
              })
              Object.assign(row, { outcome: "charged", charged: Number(inv.total || 0), fee })
            } else {
              // Declined — invoice stays 'sent' for retry/manual follow-up.
              // Record the why on the invoice so it survives the board reload.
              const why = explainDecline(res)
              await sbPatch(`invoices?id=eq.${inv.id}`, {
                decline_code: res.response_code != null ? String(res.response_code) : null,
                decline_note: why.note,
                declined_at: new Date().toISOString(),
              })
              await logDecline(String(inv.id), inv.number || null, why.summary, res.response_code != null ? String(res.response_code) : null)
              Object.assign(row, { outcome: "failed", detail: why.summary })
            }
          } else {
            // No usable card on file: send the invoice (email, else SMS).
            if (!hasCard && cust.run_vault_id && !cust.run_card_zip) {
              // Vaulted card is missing its billing ZIP (surcharge-enabled MID
              // declines without it) — don't charge, send instead. The warn
              // flag drives the amber "needs ZIP" badge on the Billing run
              // board so a plain "sent" doesn't hide why it wasn't charged.
              row.detail = "Saved card missing billing ZIP"
              row.warn = "card_missing_zip"
            }
            if (!hasCard && cust.run_vault_id && cust.run_card_zip && brand === "amex") {
              row.detail = "Amex doesn't support surcharges — invoice sent instead of charging"
              row.warn = "card_amex_no_surcharge"
            }
            if (cust.email) {
              const r = await emailInvoiceInternal(String(inv.id), body.origin)
              if (r.ok) Object.assign(row, { outcome: "sent", channel: "email", to: r.to })
              else Object.assign(row, { outcome: "failed", detail: r.error })
            } else if (cust.contact_phone || cust.phone) {
              const s: any = settings || await getSettings()
              settings = s
              const url = await mintPayLink(inv, cust, body.origin)
              const tpl = s.sms_invoice_template || "Hi {customerName}, invoice {invoiceNumber} for {total} is ready. Pay here: {payLink} — {companyName}"
              const text = tpl
                .replaceAll("{customerName}", cust.name || "there")
                .replaceAll("{invoiceNumber}", String(inv.number || ""))
                .replaceAll("{total}", "$" + Number(inv.total || 0).toFixed(2))
                .replaceAll("{payLink}", url)
                .replaceAll("{companyName}", s.company_name || "Valet Waste FL")
              const sr = await fetch(`${SUPABASE_URL}/functions/v1/sms`, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ action: "send", to: cust.contact_phone || cust.phone, body: text, purpose: "invoice", sentBy: "Billing run" }),
              })
              const sd = await sr.json().catch(() => ({}))
              if (sd?.ok) Object.assign(row, { outcome: "sent", channel: "sms" })
              else Object.assign(row, { outcome: "failed", detail: sd?.message || sd?.error || "SMS failed" })
            } else {
              Object.assign(row, { outcome: "failed", detail: "No email or phone on file" })
            }
          }
        } catch (e) {
          Object.assign(row, { outcome: "failed", detail: e instanceof Error ? e.message : String(e) })
        }
        results.push(row)
      }

      const next = cursor + batch.length
      return json({ results, next_cursor: next, done: next >= ids.length, total: ids.length })
    }

    if (action === "schedule_send") {
      // Queue an invoice send (sms/email/both) for a future Eastern-time
      // moment. The automations-run fn delivers it every 5 minutes.
      if (!body.invoice_id) return json({ error: "Missing invoice_id." }, 400)
      const channel = String(body.channel || "")
      if (!["sms", "email", "both"].includes(channel)) return json({ error: "Pick SMS, email, or both." }, 400)
      const sendAt = new Date(String(body.send_at || ""))
      if (isNaN(sendAt.getTime())) return json({ error: "Pick a valid date and time." }, 400)
      if (sendAt.getTime() < Date.now() - 60_000) return json({ error: "That time is already in the past." }, 400)
      const inv = (await sbGet(`invoices?id=eq.${enc(String(body.invoice_id))}&select=id,number,status,customer_id`))[0]
      if (!inv) return json({ error: "Invoice not found." }, 404)
      if (inv.status === "paid" || inv.status === "void") return json({ error: `Invoice ${inv.number} is already ${inv.status === "paid" ? "paid" : "void"} — nothing to send.` }, 400)
      const cust = (await sbGet(`customers?id=eq.${inv.customer_id}&select=phone,contact_phone,email`))[0]
      if ((channel === "sms" || channel === "both") && !(cust?.contact_phone || cust?.phone)) return json({ error: "This customer has no phone number on file." }, 400)
      if ((channel === "email" || channel === "both") && !cust?.email) return json({ error: "This customer has no email on file." }, 400)
      const row = (await sbPost("invoice_scheduled_sends", { invoice_id: inv.id, channel, send_at: sendAt.toISOString() }))[0]
      return json({ ok: true, scheduled: row })
    }

    if (action === "scheduled_sends_list") {
      if (!body.invoice_id) return json({ error: "Missing invoice_id." }, 400)
      const rows = await sbGet(`invoice_scheduled_sends?invoice_id=eq.${enc(String(body.invoice_id))}&status=eq.pending&select=id,channel,send_at&order=send_at.asc`)
      return json({ ok: true, scheduled: rows })
    }

    if (action === "cancel_scheduled_send") {
      if (!body.id) return json({ error: "Missing id." }, 400)
      await sbPatch(`invoice_scheduled_sends?id=eq.${enc(String(body.id))}`, { status: "cancelled" })
      return json({ ok: true })
    }

    if (action === "charge_invoice") {
      if (!body.invoice_id) return json({ error: "Missing invoice_id." }, 400)
      const inv = (await sbGet(
        `invoices?id=eq.${enc(String(body.invoice_id))}&select=id,number,total,status,customer_id`,
      ))[0]
      if (!inv) return json({ error: "Invoice not found." }, 404)
      if (inv.status === "paid") return json({ error: "This invoice is already paid." }, 400)
      // Optional customer-chosen tip (dollars) from the portal pay screens.
      // Staff take-payment and autopay never send one — they charge the exact
      // invoice total.
      let tip = 0
      if (body.tip_amount !== undefined && body.tip_amount !== null && body.tip_amount !== "") {
        tip = Math.round(Number(body.tip_amount) * 100) / 100
        if (!isFinite(tip) || tip < 0) return json({ error: "Invalid tip amount." }, 400)
        if (tip > 1000) return json({ error: "Tip can't be more than $1,000." }, 400)
      }
      const cents = Math.round((Number(inv.total || 0) + tip) * 100)
      if (cents < 50) return json({ error: "Invoice total must be at least $0.50." }, 400)

      const settings = await getSettings()
      // ACH (bank account): the browser tokenized routing/account numbers with
      // Runner.js's bank form; we charge the account_token with ACH entry-class
      // fields (https://docs.runpayments.io/docs/guides/payments/ach-payments).
      // No surcharge, no expiry/CVN/ZIP, no card vaulting. The merchant bearer
      // token is authorized across all of our ISV's MIDs (probe-verified), so
      // ACH charges reuse it and only the MID changes.
      const isAch = body.payment_kind === "ach"
      const { token, mid: cardMid, env } = await getAccessToken(settings)
      const mid = isAch ? (settings.run_ach_mid || "") : cardMid
      if (isAch && !mid) return json({ error: "ACH payments aren't configured yet — please pay by card or contact us." }, 400)
      const cust = (await sbGet(`customers?id=eq.${inv.customer_id}&select=id,name,email,phone,run_vault_id,run_vault_holder_id,run_card_zip,run_card_brand`))[0] || {}

      const chargeBody: ChargeBody = {
        mid,
        amount: cents,
        capture: "Y",
        currency: "USD",
        invoice_id: String(inv.id),
        order_id: String(inv.id),
        name: body.name || cust.name || undefined,
        email: cust.email || undefined,
      }
      if (isAch) {
        if (!body.account_token) return json({ error: "Missing tokenized bank account." }, 400)
        // SEC code: these are contractual service payments, not one-off web
        // authorizations — Run (Bob, 2026-12-02): send PPD (personal account)
        // or CCD (business account), NOT WEB. The bank form's own account-type
        // field is checking/savings/ledger only, so the payer picks personal
        // vs business at checkout and we send the matching entry class.
        // ach_discretionary_data is required for WEB only — omitted for PPD/CCD.
        Object.assign(chargeBody, {
          account_token: String(body.account_token),
          com_ind: "E", // e-commerce (single letter — the gateway 400s on "ecomm")
          payment_description: `Invoice ${inv.number}`,
          entry_class: body.account_type === "business" ? "CCD" : "PPD",
          credit_or_debit: "debit",
        })
      } else {
        chargeBody.cof = "C"
        chargeBody.cof_sched = "N"
        // Surcharge is enabled on the MID (2026-10-01): the gateway REQUIRES the
        // cardholder's billing zip on every authorization — a charge without it
        // declines with "Surcharge Not Supported".
        const zip = String(body.account_zip || (body.address && body.address.account_zip) || "").trim()
        if (!/^\d{5}(-\d{4})?$/.test(zip) && !body.use_saved) {
          return json({ error: "Enter the card's 5-digit billing ZIP to complete the payment." }, 400)
        }
        if (body.use_saved) {
          // Staff "Take payment" with the customer's card on file (vaulted).
          if (!cust.run_vault_id) return json({ error: "No saved card on file for this customer." }, 400)
          if (!cust.run_card_zip) return json({ error: "This saved card has no billing ZIP on file — ask the client to re-save it from their portal, or charge a card entered manually." }, 400)
          if (String(cust.run_card_brand || "").toLowerCase() === "amex") {
            return json({ error: "This saved card is an American Express — Amex doesn't support the surcharge program on this account, so the charge would decline. Send the client the invoice to pay another way, or enter a different card." }, 400)
          }
          chargeBody.vault_id = cust.run_vault_id
          chargeBody.vault_holder_id = cust.run_vault_holder_id || undefined
          chargeBody.account_zip = cust.run_card_zip
          chargeBody.cof = "M" // merchant-initiated, card on file
        } else if (body.account_token && body.expiration) {
          chargeBody.account_token = String(body.account_token)
          chargeBody.expiration = String(body.expiration)
          if (body.cvn) chargeBody.cvn = String(body.cvn)
          if (body.address) Object.assign(chargeBody, body.address) // address1, city, region, country
          chargeBody.account_zip = zip
        } else {
          return json({ error: "Missing card details." }, 400)
        }
        // Save-for-autopay during payment: vault the card too.
        if (body.save_card) {
          chargeBody.vault = "Y"
          chargeBody.cof_perm = "Y"
        }
      }

      let res
      try {
        res = await runCharge(env, token, chargeBody)
      } catch (e) {
        // A stale cached api_key comes back as a 401 — force one refresh and
        // retry the charge before giving up.
        const msg = e instanceof Error ? e.message : String(e)
        if (/\b401\b/.test(msg)) {
          const fresh = await getAccessToken({ ...settings, run_api_key_expires_at: null })
          res = await runCharge(fresh.env, fresh.token, chargeBody)
        } else {
          throw e
        }
      }
      if (res.result !== "A") {
        // Persist the why on the invoice (survives reloads) and hand the
        // caller the explained summary for the modal.
        const why = explainDecline(res)
        await sbPatch(`invoices?id=eq.${inv.id}`, {
          decline_code: res.response_code != null ? String(res.response_code) : null,
          decline_note: why.note,
          declined_at: new Date().toISOString(),
        }).catch(() => { /* decline persistence is best-effort */ })
        await logDecline(String(inv.id), inv.number || null, why.summary, res.response_code != null ? String(res.response_code) : null)
        // ACH + entry class not enabled on Run's side yet → park the
        // tokenized bank account and let the pay screen promise an automatic
        // charge when Run flips the switch, instead of sending the client
        // back to re-enter details into a form that will fail again. This is
        // Run's single-transaction token — raw routing/account numbers never
        // reach us or this table.
        if (isAch && isAchEntryBlocked(res)) {
          try {
            const row = {
              account_token: String(body.account_token),
              amount: cents / 100,
              account_type: body.account_type === "business" ? "business" : "personal",
              last_error: why.summary,
              last_attempt_at: new Date().toISOString(),
            }
            const existing = await sbGet(`ach_pending_charges?invoice_id=eq.${enc(String(inv.id))}&status=eq.pending&select=id&limit=1`)
            if (existing?.length) await sbPatch(`ach_pending_charges?id=eq.${existing[0].id}`, row)
            else await sbPost("ach_pending_charges", { invoice_id: inv.id, ...row })
          } catch (_e) { /* queueing is best-effort — the decline still surfaces */ }
          return json({ ok: false, declined: true, queued: true, resp_text: why.summary, trans_id: res.trans_id || null })
        }
        return json({ ok: false, declined: true, result: res.result, resp_text: why.summary, trans_id: res.trans_id || null })
      }

      // The processor applies the surcharge on top of `amount` and reports it
      // back (dollars, string or number) — record it on the invoice. The
      // customer's card is charged amount + fee.
      const fee = Number(res.fee_amount) || 0
      const patch: Record<string, unknown> = {
        status: "paid",
        paid_at: new Date().toISOString(),
        run_paid_at: new Date().toISOString(),
        run_trans_id: String(res.trans_id),
        tip_amount: tip,
        surcharge_amount: fee,
        payment_method: isAch ? "ach" : "card",
        decline_code: null,
        decline_note: null,
        declined_at: null,
      }
      await sbPatch(`invoices?id=eq.${inv.id}`, patch)

      // Branded receipt (owner ask 2026-12-02): EVERY payment path emails one —
      // card-on-file batch, pay-link card, and ACH alike.
      try {
        const items = await sbGet(`invoice_line_items?invoice_id=eq.${enc(String(inv.id))}&select=title,description,quantity,unit_price,amount,stop_id&order=position`)
        inv.subtotal = inv.subtotal ?? inv.total
        inv.run_paid_at = new Date().toISOString()
        const methodLabel = isAch
          ? `Bank — ACH${body.account_type === "business" ? " (business)" : ""}`
          : (body.use_saved ? "Card on file" : "Card — Online")
        await sendReceiptEmail(cust, inv, items || [], {
          charged: Math.round((cents / 100 + fee) * 100) / 100,
          fee,
          methodLabel,
          transId: String(res.trans_id || ""),
        })
      } catch (_e) { /* receipt is best-effort — never block the payment */ }

      // Optional: store the card on file for autopay (cards only).
      let saved = false
      if (!isAch && body.save_card && (res.vault_id || res.vault_holder_id)) {
        await sbPatch(`customers?id=eq.${cust.id}`, {
          run_vault_id: res.vault_id ?? null,
          run_vault_holder_id: res.vault_holder_id ?? cust.run_vault_holder_id ?? null,
          run_card_brand: res.card_type || null,
          run_card_last4: String(res.card_number || "").slice(-4) || null,
          run_card_exp: String(body.expiration || "") || null,
          run_card_zip: String(chargeBody.account_zip || cust.run_card_zip || "") || null,
          autopay_consent: true,
          autopay_consented_at: new Date().toISOString(),
        })
        saved = true
      }

      return json({ ok: true, trans_id: res.trans_id, resp_text: res.resp_text, saved, charged: cents / 100, tip, fee_amount: res.fee_amount ?? null })
    }

    if (action === "list_pending_ach") {
      if (!(await isStaff(req))) return json({ error: "Staff only." }, 403)
      const rows = await sbGet(`ach_pending_charges?status=eq.pending&select=id,invoice_id,amount,attempts,last_error,created_at,last_attempt_at&order=created_at.asc&limit=100`)
      const invIds = [...new Set((rows || []).map((r: any) => r.invoice_id).filter(Boolean))]
      const invs = invIds.length
        ? await sbGet(`invoices?id=in.(${invIds.map((i: any) => enc(String(i))).join(",")})&select=id,number,status,total,customer_id`)
        : []
      const custIds = [...new Set(invs.map((i: any) => i.customer_id).filter(Boolean))]
      const custs = custIds.length
        ? await sbGet(`customers?id=in.(${custIds.map((c: any) => enc(String(c))).join(",")})&select=id,name`)
        : []
      const invMap = new Map(invs.map((i: any) => [i.id, i]))
      const custMap = new Map(custs.map((c: any) => [c.id, c]))
      const out = (rows || [])
        .map((r: any) => {
          const inv = invMap.get(r.invoice_id) || {}
          return {
            ...r,
            customer_id: inv.customer_id || null,
            number: inv.number || null,
            customer_name: custMap.get(inv.customer_id)?.name || null,
            invoice_status: inv.status || null,
            invoice_total: inv.total ?? null,
          }
        })
        .filter((r: any) => r.invoice_status !== "paid" && r.invoice_status !== "void")
      return json({ ok: true, rows: out })
    }

    if (action === "run_pending_ach") {
      if (!(await isStaff(req))) return json({ error: "Staff only." }, 403)
      const settings = await getSettings()
      const mid = settings.run_ach_mid || ""
      if (!mid) return json({ error: "ACH MID isn't configured." }, 400)
      const rows = await sbGet(`ach_pending_charges?status=eq.pending&select=id,invoice_id,account_token,account_type,attempts&order=created_at.asc&limit=25`)
      if (!rows?.length) return json({ ok: true, charged: 0, failed: 0, skipped: 0, still_blocked: false, results: [] })
      const { token, env } = await getAccessToken(settings)
      const results: any[] = []
      let charged = 0, failed = 0, skipped = 0, stillBlocked = false
      for (const row of rows) {
        // Fresh invoice state per row — the total can change while queued, and
        // the client may have paid another way in the meantime.
        const inv = (await sbGet(`invoices?id=eq.${enc(String(row.invoice_id))}&select=id,number,total,status,customer_id`))[0]
        if (!inv || inv.status === "void" || inv.status === "paid") {
          await sbPatch(`ach_pending_charges?id=eq.${row.id}`, { status: "superseded", last_attempt_at: new Date().toISOString() }).catch(() => {})
          skipped++
          results.push({ invoice_id: row.invoice_id, number: inv?.number || null, outcome: "skipped" })
          continue
        }
        const cents = Math.round(Number(inv.total || 0) * 100)
        if (cents < 50) {
          await sbPatch(`ach_pending_charges?id=eq.${row.id}`, { attempts: Number(row.attempts || 0) + 1, last_error: "Invoice total below the $0.50 minimum", last_attempt_at: new Date().toISOString() }).catch(() => {})
          failed++
          results.push({ invoice_id: row.invoice_id, number: inv.number, outcome: "failed", resp_text: "Invoice total below the $0.50 minimum" })
          continue
        }
        const chargeBody: ChargeBody = {
          mid,
          amount: cents,
          capture: "Y",
          currency: "USD",
          invoice_id: String(inv.id),
          order_id: String(inv.id),
          account_token: String(row.account_token),
          com_ind: "E",
          payment_description: `Invoice ${inv.number}`,
          entry_class: row.account_type === "business" ? "CCD" : "PPD",
          credit_or_debit: "debit",
        }
        let res
        try {
          res = await runCharge(env, token, chargeBody)
        } catch (e) {
          const msg = e instanceof Error ? e.message : String(e)
          if (/\b401\b/.test(msg)) {
            const fresh = await getAccessToken({ ...settings, run_api_key_expires_at: null })
            res = await runCharge(fresh.env, fresh.token, chargeBody)
          } else {
            throw e
          }
        }
        if (res.result === "A") {
          await sbPatch(`invoices?id=eq.${inv.id}`, {
            status: "paid",
            paid_at: new Date().toISOString(),
            run_paid_at: new Date().toISOString(),
            run_trans_id: String(res.trans_id),
            payment_method: "ach",
            decline_code: null,
            decline_note: null,
            declined_at: null,
          })
          await sbPatch(`ach_pending_charges?id=eq.${row.id}`, {
            status: "charged",
            attempts: Number(row.attempts || 0) + 1,
            trans_id: String(res.trans_id),
            last_error: null,
            last_attempt_at: new Date().toISOString(),
            charged_at: new Date().toISOString(),
          }).catch(() => {})
          // Branded receipt for the ACH retry — same email the other payment
          // paths get. Needs the customer row (email) + line items; both
          // best-effort.
          try {
            const cust = (await sbGet(`customers?id=eq.${inv.customer_id}&select=name,email,phone`))[0] || {}
            const items = await sbGet(`invoice_line_items?invoice_id=eq.${enc(String(inv.id))}&select=title,description,quantity,unit_price,amount,stop_id&order=position`)
            inv.subtotal = inv.subtotal ?? inv.total
            await sendReceiptEmail(cust, inv, items || [], {
              charged: Math.round((Number(inv.total || 0) + Number(res.fee_amount || 0)) * 100) / 100,
              fee: Number(res.fee_amount) || 0,
              methodLabel: `Bank — ACH${row.account_type === "business" ? " (business)" : ""}`,
              transId: String(res.trans_id || ""),
            })
          } catch (_e) { /* receipt is best-effort */ }
          charged++
          results.push({ invoice_id: inv.id, number: inv.number, outcome: "charged", trans_id: res.trans_id })
        } else {
          const why = explainDecline(res)
          await sbPatch(`invoices?id=eq.${inv.id}`, {
            decline_code: res.response_code != null ? String(res.response_code) : null,
            decline_note: why.note,
            declined_at: new Date().toISOString(),
          }).catch(() => { /* decline persistence is best-effort */ })
          await logDecline(String(inv.id), inv.number || null, why.summary, res.response_code != null ? String(res.response_code) : null)
          // Still the entry-class block? Stay pending so staff can re-run once
          // Run enables it — and stop the batch; every remaining row would
          // decline identically.
          const blocked = isAchEntryBlocked(res)
          await sbPatch(`ach_pending_charges?id=eq.${row.id}`, {
            attempts: Number(row.attempts || 0) + 1,
            last_error: why.summary,
            last_attempt_at: new Date().toISOString(),
          }).catch(() => {})
          failed++
          results.push({ invoice_id: inv.id, number: inv.number, outcome: "failed", resp_text: why.summary })
          if (blocked) { stillBlocked = true; break }
        }
      }
      return json({ ok: true, charged, failed, skipped, still_blocked: stillBlocked, results })
    }

    // Refund (or void, if not yet settled) a Run-settled invoice. Staff-only.
    // amount is optional dollars: omit → full void of the entire ticket;
    // provide → partial refund of that many cents. Audit lands on the invoice
    // (refund_* columns, mig 0087) + activity_log; the payments webhook texts
    // the team when Run emits the matching transaction.refund event.
    if (action === "refund_charge") {
      const caller = await staffProfile(req)
      if (!caller.staff) return json({ error: "Staff only." }, 403)
      const { invoice_id, amount, reason } = body
      if (!invoice_id) return json({ error: "Missing invoice_id." }, 400)
      const inv = (await sbGet(`invoices?id=eq.${enc(String(invoice_id))}&select=id,number,total,status,customer_id,run_trans_id,surcharge_amount,refund_cents`))[0]
      if (!inv) return json({ error: "Invoice not found." }, 400)
      if (!inv.run_trans_id) return json({ error: "No Run transaction on file for this invoice — it was likely paid another way (check/cash). Refund it outside the card system." }, 400)
      if (inv.status !== "paid") return json({ error: `Invoice is '${inv.status}' — only paid invoices can be refunded.` }, 400)
      const chargedCents = Math.round(Number(inv.total || 0) * 100) + Math.round(Number(inv.surcharge_amount || 0) * 100)
      const alreadyRefunded = Number(inv.refund_cents || 0)
      if (alreadyRefunded >= chargedCents) return json({ error: "This invoice has already been fully refunded." }, 400)

      let refundCents: number | null = null
      if (amount != null && String(amount).trim() !== "") {
        refundCents = Math.round(Number(amount) * 100)
        if (!isFinite(refundCents) || refundCents <= 0) return json({ error: "Refund amount must be more than $0." }, 400)
        if (refundCents > chargedCents - alreadyRefunded) {
          return json({ error: `Refund exceeds the remaining chargeable amount ($${((chargedCents - alreadyRefunded) / 100).toFixed(2)} incl. surcharge).` }, 400)
        }
      }

      const settings = await getSettings()
      const { token, mid, env } = await getAccessToken(settings)
      const voidBody: Record<string, unknown> = {
        trans_id: String(inv.run_trans_id),
        mid,
        user_identifier: caller.name || "Staff",
      }
      if (refundCents != null) voidBody.amount = refundCents

      let res
      try {
        res = await runVoidOrRefund(env, token, voidBody)
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e)
        if (/\b401\b/.test(msg)) {
          const fresh = await getAccessToken({ ...settings, run_api_key_expires_at: null })
          res = await runVoidOrRefund(fresh.env, fresh.token, voidBody)
        } else {
          throw e
        }
      }

      if (res.result !== "A") {
        const summary = res.resp_text || res.message || `Run declined the refund (code ${res.resp_code ?? "?"})`
        try {
          await sbPost("activity_log", {
            type: "refund_declined",
            actor: caller.name || "Staff",
            summary: `Refund declined on ${inv.number || "invoice"} — ${summary}`,
            entity_type: "invoice",
            entity_id: inv.id,
            meta: { trans_id: inv.run_trans_id, resp_code: res.resp_code ?? null },
          })
        } catch (_e) { /* logging is best-effort */ }
        return json({ ok: false, declined: true, resp_text: summary })
      }

      const appliedCents = refundCents ?? (Number(res.amount) || chargedCents)
      const newTotalRefunded = alreadyRefunded + appliedCents
      const isFull = newTotalRefunded >= chargedCents
      await sbPatch(`invoices?id=eq.${inv.id}`, {
        refund_cents: newTotalRefunded,
        refund_reason: (reason || "").trim() || null,
        refund_at: new Date().toISOString(),
        refund_by: caller.name || "Staff",
        refund_trans_id: String(res.trans_id || inv.run_trans_id),
      })
      try {
        await sbPost("activity_log", {
          type: "refund_issued",
          actor: caller.name || "Staff",
          summary: `${isFull ? "Full refund" : "Partial refund"} of $${(appliedCents / 100).toFixed(2)} on ${inv.number || "invoice"}${reason ? ` — ${String(reason).slice(0, 140)}` : ""}`,
          entity_type: "invoice",
          entity_id: inv.id,
          meta: { trans_id: res.trans_id || inv.run_trans_id, cents: appliedCents, full: isFull },
        })
      } catch (_e) { /* logging is best-effort */ }
      return json({ ok: true, refunded_cents: appliedCents, full: isFull, resp_text: res.resp_text || null })
    }

    return json({ error: "Unknown action." }, 400)
  } catch (e) {
    return json({ error: e instanceof Error ? e.message : String(e) }, 500)
  }
})
