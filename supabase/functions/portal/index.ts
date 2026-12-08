// Customer portal API v2 (public — no staff JWT except admin_data).
//
// Actions (POST JSON { action, ... }):
//   request_link {slug, email}   → magic link email for one known client slug
//   login_email {email}          → email-only login: finds every client with
//                                  that email and sends one email with a login
//                                  button per account (no slug needed)
//   redeem {slug, code}          → one-time code → 30-day portal session token
//   data {token}                 → portal payload: properties, pickups+photos,
//                                  ALL photos (driver service photos with date/
//                                  address/note + staff address-file photos),
//                                  invoices, quotes, requests, saved-card
//                                  status, balance due, notification prefs
//   register_push {token, push_token, platform}
//                                  → app client login/open registers this
//                                  device's Expo push token for the customer
//   unregister_push {token, push_token} → client sign-out drops the device token
//   set_notify_prefs {token, sms?, push?, email?}
//   add_contact {token, kind, value, notify?, label?} → client-managed extra
//                                  phone/email contact point (deduped; re-add
//                                  updates the notify flag)
//   set_contact_notify {token, contact_id, notify} → per-contact toggle
//   remove_contact {token, contact_id} → delete an extra contact point
//                                  → client-managed notification channels;
//                                  re-enabling texts clears the master opt-out
//   setup_session {token, origin, consent} → returns Runner.js config
//                                  (publicKey, mid, env) so the portal can
//                                  render the inline card form; consent required
//   save_card {token, account_token, expiration, cvn?, zip, consent}
//                                  → $0 auth + vault the tokenized card; store
//                                  vault_id + display metadata; Randy texts admins
//   update_card_zip {token, zip} → store the billing ZIP for an already-saved
//                                  card (surcharge-era requirement; no Run call —
//                                  the zip is sent at charge time)
//   remove_card {token}          → delete vault payment account + clear autopay
//   quote_respond {token, quote_id, response, note} → approve/decline a quote,
//                                  Randy texts admins
//   estimate_info {slug, quote_id} → one estimate + company info for the
//                                  standalone accept page (bearer = slug+id)
//   estimate_respond {slug, quote_id, response, note} → accept/decline from
//                                  the standalone page; Randy texts admins
//   estimate_url {quote_id}       → staff: the accept-page link
//   email_estimate {quote_id}     → staff: full-document email with an Accept
//                                  button (SendGrid, receipt in email_messages)
//   request_service {token, kind, property_ids, message, photos} → log request
//                                  (photos: up to 4 image data URLs, resized
//                                  client-side; stored in stop-photos under
//                                  requests/<date>/ and shown in staff triage);
//                                  staff
//                                  get instant email + app push (see
//                                  alertNewPortalRequest) and Randy texts admins
//   admin_data {customer_id}     → staff-JWT-authorized copy of `data` for the
//                                  CRM's Client Portal preview tab
//   admin_invite {customer_id}   → staff-JWT-authorized: email the client their
//                                  7-day portal invite (save-a-card / 5th-week-
//                                  free pitch); also texts when a phone exists
//   signup_config {slug?}        → PUBLIC (no auth): Runner.js public key/mid/env
//                                  + company name/logo so the marketing-site
//                                  signup page can render + brand itself. Also
//                                  returns the web_forms row for the slug
//                                  (intro / line items / pricing / terms),
//                                  or form:null when it's missing or inactive
//   public_signup {…, slug?}     → PUBLIC (no auth): full web signup — creates
//                                  the customer + property (flagged needs_review
//                                  so it lands in the Dashboard "awaiting
//                                  placement" queue), optionally vaults a card
//                                  ($0 auth, 5th-week-free pitch), texts admins.
//                                  Honeypot field `company` must be empty.
//   public_bulk_signup {…}       → PUBLIC (no auth): property-manager bulk
//                                  intake (?signup=bulk). One contact + billing
//                                  address, an array of service-address rows
//                                  (parsed from the CSV template on the client),
//                                  one optional card on file covering the batch.
//                                  Validates every row, skips in-file and
//                                  existing-property duplicates (norm_address),
//                                  creates ONE customer + one needs_review
//                                  property per accepted row, texts admins a
//                                  count summary. Service area is guessed from
//                                  city (same map as SignupPage); staff confirm
//                                  area/days/route at placement. Honeypot field
//                                  `website` must be empty.
//
// Secrets: SENDGRID_API_KEY (required), SENDGRID_FROM. Run Merchant credentials
// live in app_settings (set via the `payments` function's save_credentials).
// Deploy with --no-verify-jwt.

import "jsr:@supabase/functions-js/edge-runtime.d.ts"

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
}
const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!
const PORTAL_ORIGIN = Deno.env.get("PORTAL_ORIGIN") || "https://valet-waste-crm.vercel.app"
const SENDGRID_FROM = Deno.env.get("SENDGRID_FROM") || "valetwastefl@allsynccrm.com"

const restHeaders = {
  apikey: SERVICE_KEY,
  Authorization: `Bearer ${SERVICE_KEY}`,
  "Content-Type": "application/json",
}

// Best-effort email receipt for the Communications page (mig 0066).
async function logEmail(row: Record<string, unknown>) {
  try {
    await fetch(`${SUPABASE_URL}/rest/v1/email_messages`, { method: "POST", headers: restHeaders, body: JSON.stringify(row) })
  } catch (_e) { /* receipts never block a send */ }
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
async function sbPost(path: string, body: unknown) {
  const r = await fetch(`${SUPABASE_URL}/rest/v1/${path}`, {
    method: "POST",
    headers: { ...restHeaders, Prefer: "return=representation" },
    body: JSON.stringify(body),
  })
  if (!r.ok) throw new Error(`POST ${path}: ${r.status} ${await r.text()}`)
  return await r.json()
}
async function sbPatch(path: string, body: unknown) {
  const r = await fetch(`${SUPABASE_URL}/rest/v1/${path}`, { method: "PATCH", headers: restHeaders, body: JSON.stringify(body) })
  if (!r.ok) console.error(`PATCH ${path}: ${r.status} ${await r.text()}`)
}
async function sbDelete(path: string) {
  const r = await fetch(`${SUPABASE_URL}/rest/v1/${path}`, { method: "DELETE", headers: restHeaders })
  if (!r.ok) console.error(`DELETE ${path}: ${r.status} ${await r.text()}`)
}
async function sbUpsert(path: string, body: unknown, onConflict: string) {
  const r = await fetch(`${SUPABASE_URL}/rest/v1/${path}?on_conflict=${onConflict}`, {
    method: "POST",
    headers: { ...restHeaders, Prefer: "resolution=merge-duplicates" },
    body: JSON.stringify(body),
  })
  if (!r.ok) throw new Error(`UPSERT ${path}: ${r.status} ${await r.text()}`)
}

const enc = encodeURIComponent
const publicUrl = (bucket: string, path: string) => `${SUPABASE_URL}/storage/v1/object/public/${bucket}/${path}`

// Client-attached request photos arrive as data URLs; park the decoded bytes
// in the public stop-photos bucket (same one driver check-in photos use).
// Encode path SEGMENTS only — encoding the slashes themselves (%2F) breaks
// the storage object route.
async function storageUpload(path: string, bytes: Uint8Array, contentType: string) {
  const safePath = path.split("/").map(enc).join("/")
  const r = await fetch(`${SUPABASE_URL}/storage/v1/object/stop-photos/${safePath}`, {
    method: "POST",
    headers: { apikey: SERVICE_KEY, Authorization: `Bearer ${SERVICE_KEY}`, "Content-Type": contentType, "x-upsert": "true" },
    body: bytes,
  })
  if (!r.ok) throw new Error(`storage upload ${path}: ${r.status} ${await r.text()}`)
}

// Accepts up to 4 image data URLs (the portal resizes to ~1280px JPEG before
// sending), uploads each, returns the storage paths. Bad entries are skipped,
// not fatal — the request itself must still go through.
async function saveRequestPhotos(input: unknown): Promise<{ paths: string[]; errors: string[] }> {
  const paths: string[] = []
  const errors: string[] = []
  if (!Array.isArray(input)) return { paths, errors }
  for (const raw of input.slice(0, 4)) {
    const m = /^data:image\/(jpeg|png|webp);base64,([A-Za-z0-9+/=]+)$/.exec(String(raw || ""))
    if (!m) { errors.push("unrecognized entry skipped"); continue }
    if (m[2].length > 4_000_000) { errors.push("image too large, skipped"); continue }
    const bytes = Uint8Array.from(atob(m[2]), (c) => c.charCodeAt(0))
    const ext = m[1] === "png" ? "png" : m[1] === "webp" ? "webp" : "jpg"
    const path = `requests/${new Date().toISOString().slice(0, 10)}/${crypto.randomUUID()}.${ext}`
    try {
      await storageUpload(path, bytes, `image/${m[1]}`)
      paths.push(path)
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      console.error("request photo upload failed", msg)
      errors.push(msg)
    }
  }
  return { paths, errors }
}

function randomToken(bytes = 32): string {
  const a = new Uint8Array(bytes)
  crypto.getRandomValues(a)
  return [...a].map((b) => b.toString(16).padStart(2, "0")).join("")
}
async function sha256(s: string): Promise<string> {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s))
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("")
}

// ---- Run Merchant (Run Payments) --------------------------------------------
// Replaces Stripe for saved-card / autopay. The api_key (1h TTL) is minted from
// the long-lived refresh_token; cached in app_settings and refreshed near expiry.
const RUN_HOSTS = {
  uat: "https://javelin-staging.runpayments.io",
  production: "https://javelin.runpayments.io",
}
function runHost(env?: string | null) {
  return RUN_HOSTS[(env === "uat" ? "uat" : "production") as keyof typeof RUN_HOSTS]
}

function escapeHtml(s: string): string {
  return String(s || "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c] as string))
}

type RunSettings = {
  run_mid?: string | null
  run_public_key?: string | null
  run_refresh_token?: string | null
  run_api_key?: string | null
  run_api_key_expires_at?: string | null
  run_env?: string | null
  run_ach_mid?: string | null
  run_ach_public_key?: string | null
}
async function getSettings() {
  return (await sbGet(`app_settings?id=eq.1&select=company_name,logo_url,company_phone,company_email,company_address,invoice_terms,run_mid,run_public_key,run_refresh_token,run_api_key,run_api_key_expires_at,run_env,run_ach_mid,run_ach_public_key`))[0] || {}
}

async function runAccessToken(s: RunSettings): Promise<{ token: string; mid: string; env: string }> {
  const mid = s.run_mid || ""
  const env = s.run_env === "uat" ? "uat" : "production"
  if (!mid || !s.run_refresh_token) throw new Error("Payments aren't configured yet — please contact us.")
  const exp = s.run_api_key_expires_at ? new Date(s.run_api_key_expires_at).getTime() : 0
  if (s.run_api_key && exp - Date.now() > 5 * 60 * 1000) return { token: s.run_api_key, mid, env }
  // Refresh uses BOTH the api_key and refresh_token (docs are ambiguous about
  // which goes in the header vs body — try both shapes, PLUS the
  // refresh-token-only shape: a stored api_key can be dead/purged at Run
  // (seen 2026-08-26: expired key returns "Key not found"), and without the
  // third shape that dead key would block a still-valid refresh token.
  const rt = s.run_refresh_token
  const attempts = s.run_api_key
    ? [{ bearer: s.run_api_key, token: rt }, { bearer: rt, token: s.run_api_key }]
    : []
  attempts.push({ bearer: rt, token: rt })
  let d: Record<string, unknown> = {}
  let ok = false
  let status = 0
  for (const a of attempts) {
    const r = await fetch(`${runHost(env)}/api/v1/api_keys/refresh`, {
      method: "POST",
      headers: { Authorization: `Bearer ${a.bearer}`, "Content-Type": "application/json" },
      body: JSON.stringify({ token: a.token }),
    })
    d = await r.json().catch(() => ({}))
    if (r.ok) { ok = true; break }
    status = r.status
  }
  if (!ok) {
    // Yell at the admins instead of letting customers see raw 401s — dead
    // credentials need a new key minted in Run Merchant → Developer API.
    alertAdminsRunCredsDead(status, d).catch(() => {})
    throw new Error((d?.message as string) || (d?.error as string) || `Run Merchant key refresh failed: ${status}`)
  }
  await persistRunTokens(d)
  return { token: d.api_key as string, mid, env }
}

// Email admins when Run credentials are rejected (SendGrid, project secret).
// One email per outage, not per attempt: app_settings.run_creds_alerted_at.
async function alertAdminsRunCredsDead(status: number, d: Record<string, unknown>) {
  try {
    const s = (await sbGet(`app_settings?id=eq.1&select=run_creds_alerted_at`))[0] || {}
    const last = s.run_creds_alerted_at ? new Date(s.run_creds_alerted_at).getTime() : 0
    if (Date.now() - last < 6 * 3600000) return // already alerted in the last 6h
    await sbPatch(`app_settings?id=eq.1`, { run_creds_alerted_at: new Date().toISOString() })
    const key = Deno.env.get("SENDGRID_API_KEY")
    if (!key) return
    const from = Deno.env.get("SENDGRID_FROM") || "valetwastefl@allsynccrm.com"
    const staff = await sbGet(`profiles?select=email,role&email=not.is.null`)
    const body =
      `Run Payments credentials were rejected (${status} ${JSON.stringify(d).slice(0, 200)}) — ` +
      `card saves and autopay charges are FAILING until this is fixed.\n\n` +
      `Fix: Run Merchant dashboard → Settings → Developer API → Create a new key, then paste it ` +
      `into CRM Settings → Payments. (Sent automatically; repeats at most every 6 hours.)`
    for (const p of staff.filter((x: any) => ["admin", "staff"].includes(x.role || ""))) {
      const rr = await fetch("https://api.sendgrid.com/v3/mail/send", {
        method: "POST",
        headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          personalizations: [{ to: [{ email: p.email }] }],
          from: { email: from, name: "Valet Waste" },
          subject: "ACTION NEEDED: Run Payments credentials rejected — card saves failing",
          content: [{ type: "text/plain", value: body }],
        }),
      }).catch(() => null)
      await logEmail({
        to_email: p.email, from_email: from, subject: "ACTION NEEDED: Run Payments credentials rejected — card saves failing",
        body_text: body, purpose: "staff_alert", related_type: "payments_config",
        status: rr && rr.ok ? "sent" : "failed",
        error: rr && rr.ok ? null : "send failed or SendGrid unreachable",
      })
    }
  } catch (_e) { /* alerting never breaks payments */ }
}

// A Run refresh consumes the stored refresh token — if this write silently
// failed the successor would be lost forever and every fn would 401. Back it
// up to run_webhook_events (service-role only) on failure so it can be recovered.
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

async function runApi(env: string, token: string, path: string, opts: { method?: string; body?: Record<string, unknown> } = {}) {
  const r = await fetch(`${runHost(env)}/api/v1/${path}`, {
    method: opts.method || "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  })
  const d = await r.json().catch(() => ({}))
  if (!r.ok) throw new Error(d?.message || d?.resp_text || `Run Merchant ${r.status}`)
  return d
}

// ---- SMS to admins (Trashy Randy) -------------------------------------------
async function textAdmins(body: string) {
  let sent = 0
  try {
    const staff = await sbGet(`profiles?select=full_name,phone,role&phone=not.is.null&role=eq.admin`)
    for (const s of staff) {
      try {
        const r = await fetch(`${SUPABASE_URL}/functions/v1/sms`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: "send", to: s.phone, body, purpose: "portal", sentBy: "Trashy Randy" }),
        })
        const d = await r.json().catch(() => ({}))
        if (d?.ok) sent++
      } catch (_e) { /* keep going */ }
    }
  } catch (_e) { /* SMS is best-effort */ }
  return sent
}

// ---- Staff alerts for new portal requests (email + app push) -----------------
// Texting is paused (RingCentral, 2026-08-26), so new-request alerts go out
// as email + Expo push the moment a client submits. Config (recipients,
// channels, on/off) lives on the automations row 'new_request_alerts' — that
// status is the kill switch for this instant path too.
const REQUEST_ALERT_EMAILS_DEFAULT = ["david@allsynccrm.com", "valetwastefl@gmail.com"]

function requestAlertConfig(autoRow: any) {
  const c = autoRow?.config || {}
  const emails = Array.isArray(c.emails) ? c.emails.map((e: unknown) => String(e).trim()).filter(Boolean) : []
  return {
    emails: emails.length ? emails : REQUEST_ALERT_EMAILS_DEFAULT,
    email: c.email !== false,
    push: c.push !== false,
  }
}

async function sendStaffAlertEmail(to: string, subject: string, text: string) {
  const key = Deno.env.get("SENDGRID_API_KEY")
  if (!key) throw new Error("SENDGRID_API_KEY is not configured.")
  const r = await fetch("https://api.sendgrid.com/v3/mail/send", {
    method: "POST",
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      personalizations: [{ to: [{ email: to }] }],
      from: { email: SENDGRID_FROM, name: "Trashy Randy" },
      subject,
      content: [{ type: "text/plain", value: text }],
    }),
  })
  const base = { to_email: to, from_email: SENDGRID_FROM, subject, body_text: text, purpose: "staff_alert", sent_by: "Trashy Randy" }
  if (!r.ok) {
    const msg = `SendGrid ${r.status}: ${await r.text()}`
    await logEmail({ ...base, status: "failed", error: msg.slice(0, 500) })
    throw new Error(msg)
  }
  await logEmail({ ...base, status: "sent" })
}

async function pushStaffDevices(title: string, body: string): Promise<number> {
  const tokens = await sbGet(`push_tokens?profile_id=not.is.null&select=token&limit=50`)
  let sent = 0
  for (const t of tokens) {
    try {
      const r = await fetch("https://exp.host/--/api/v2/push/send", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ to: t.token, title, body, sound: "default" }),
      })
      const d = await r.json().catch(() => ({} as any))
      const rec: any = Array.isArray(d?.data) ? d?.data?.[0] : d?.data // single-message pushes return an object, not an array
      if (r.ok && rec?.status === "ok") sent++
    } catch (_e) { /* best effort per device */ }
  }
  return sent
}

// Sends email + push for a freshly inserted portal_requests row and stamps
// notified_at when anything got out. Best-effort: if every channel fails the
// row stays un-notified and the */5 new_request_alerts automation retries.
async function alertNewPortalRequest(reqId: string, customerName: string, kindLabel: string, addrTxt: string, message: string) {
  try {
    const autoRow = (await sbGet(`automations?kind=eq.new_request_alerts&select=status,config`).catch(() => []))[0]
    if (autoRow && autoRow.status !== "enabled") return // kill switch — poll handles nothing either (it checks the same status)
    const cfg = requestAlertConfig(autoRow)

    const whenEt = new Date().toLocaleString("en-US", { timeZone: "America/New_York", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })
    const subject = `📥 New portal request — ${customerName} (${kindLabel})`
    const text = [
      `${customerName} just submitted a new request in their client portal.`,
      ``,
      `Type: ${kindLabel}`,
      addrTxt ? `Property: ${addrTxt.replace(/^ @ /, "")}` : null,
      `When: ${whenEt} (Eastern)`,
      message ? `Message: "${message}"` : `Message: (none — just the request)`,
      ``,
      `It's waiting in the CRM under Clients → ${customerName} → Activity.`,
    ].filter((l) => l !== null).join("\n")

    let sent = 0
    if (cfg.email) {
      for (const to of cfg.emails) {
        try { await sendStaffAlertEmail(to, subject, text); sent++ } catch (_e) { /* best effort per address */ }
      }
    }
    if (cfg.push) {
      try { sent += await pushStaffDevices(`📥 New portal request`, `${customerName} — ${kindLabel}${addrTxt}`) } catch (_e) { /* no tokens / Expo down */ }
    }
    if (sent > 0) await sbPatch(`portal_requests?id=eq.${reqId}`, { notified_at: new Date().toISOString() })
  } catch (_e) {
    // Never fail the customer's submission because staff alerting broke.
  }
}

// Human-readable one-block summary of a new_property request's `details` —
// used for the `message` column fallback, texts, and alert emails.
const DAY_SHORT: Record<string, string> = {
  monday: "Mon", tuesday: "Tue", wednesday: "Wed", thursday: "Thu",
  friday: "Fri", saturday: "Sat", sunday: "Sun",
}
const FREQ_LABEL: Record<string, string> = {
  weekly: "Weekly", biweekly: "Every 2 weeks", monthly: "Monthly",
  "1st_3rd": "1st & 3rd week", "2nd_4th": "2nd & 4th week",
}
function newPropertySummary(d: Record<string, unknown>): string {
  const days = Array.isArray(d.days) ? (d.days as string[]).map((x) => DAY_SHORT[x] || x).join(" & ") : ""
  const freq = FREQ_LABEL[String(d.frequency)] || String(d.frequency || "weekly")
  const notes = d.notes ? `\nNotes: ${d.notes}` : ""
  return `New address: ${d.address}\nService: ${days} (${freq.toLowerCase()})${notes}`
}
// junk_removal (2026-11-21) — same role as newPropertySummary for the
// structured junk-pickup order.
const JUNK_TIMING_LABEL: Record<string, string> = {
  asap: "ASAP", few_days: "within a few days", this_week: "this week", date: "on a chosen date",
}
function junkSummary(d: Record<string, unknown>): string {
  const items = Array.isArray(d.items) ? (d.items as string[]).join(", ") : ""
  const when = d.timing === "date" && d.date ? `on ${d.date}` : (JUNK_TIMING_LABEL[String(d.timing)] || String(d.timing || ""))
  const access = d.access ? `\nAccess: ${d.access}` : ""
  const notes = d.notes ? `\nDetails: ${d.notes}` : ""
  return `JUNK PICKUP — ${items || "items to confirm"}${when ? ` — needed ${when}` : ""}${access}${notes}`
}

// ---- SendGrid ----------------------------------------------------------------
async function sendEmail(to: string, subject: string, html: string, companyName: string) {
  const key = Deno.env.get("SENDGRID_API_KEY")
  if (!key) throw new Error("SENDGRID_API_KEY is not configured.")
  const r = await fetch("https://api.sendgrid.com/v3/mail/send", {
    method: "POST",
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      personalizations: [{ to: [{ email: to }] }],
      from: { email: SENDGRID_FROM, name: companyName },
      subject,
      content: [{ type: "text/html", value: html }],
    }),
  })
  if (!r.ok) throw new Error(`SendGrid ${r.status}: ${await r.text()}`)
}

function magicHtml(customerName: string, links: Array<{ name: string; link: string }>, companyName: string) {
  const buttons = links
    .map(
      (l) => `<p style="margin:14px 0">${links.length > 1 ? `<span style="color:#555;font-size:13px">${l.name}</span><br>` : ""}<a href="${l.link}" style="display:inline-block;background:#1f7a4d;color:#fff;padding:11px 22px;border-radius:8px;text-decoration:none;font-weight:600">Open my portal</a></p>
<p style="color:#777;font-size:12px;word-break:break-all">${l.link}</p>`,
    )
    .join("")
  return `<p>Hi ${customerName || "there"},</p>
<p>Click below to open your ${companyName} customer portal. ${links.length > 1 ? "You have more than one account with us — each button opens that account's portal. Links work" : "This link works"} once and expire${links.length > 1 ? "" : "s"} in 15 minutes.</p>
${buttons}
<p style="color:#777;font-size:13px">Didn't request this? You can ignore this email.</p>`
}

function codeHtml(customerName: string, code: string, companyName: string) {
  return `<p>Hi ${customerName || "there"},</p>
<p>Here's your ${companyName} portal login code:</p>
<p style="font-size:34px;font-weight:800;letter-spacing:8px;margin:20px 0">${code}</p>
<p style="color:#777;font-size:13px">It works once and expires in 10 minutes. Didn't request this? You can ignore this email.</p>`
}

async function createMagicLink(customerId: string, slug: string): Promise<string> {
  const codeRaw = randomToken(24)
  await sbPost("portal_magic_links", {
    customer_id: customerId,
    code_hash: await sha256(codeRaw),
    expires_at: new Date(Date.now() + 15 * 60000).toISOString(),
  })
  return `${PORTAL_ORIGIN}/?portal=${enc(slug)}&code=${codeRaw}`
}

// ---- session helper ----------------------------------------------------------
const CUST_COLS =
  "id,name,email,phone,portal_slug,autopay_consent,autopay_consented_at,run_vault_id,run_vault_holder_id,run_card_brand,run_card_last4,run_card_zip,notify_on_service,notify_sms,notify_push,notify_email"

async function customerFromToken(token: string): Promise<any | null> {
  if (!token) return null
  const hash = await sha256(token)
  const rows = await sbGet(`portal_sessions?token_hash=eq.${hash}&select=id,customer_id,expires_at`)
  const s = rows[0]
  if (!s || new Date(s.expires_at).getTime() < Date.now()) return null
  sbPatch(`portal_sessions?id=eq.${s.id}`, { last_seen_at: new Date().toISOString() }).catch(() => {})
  const cust = await sbGet(`customers?id=eq.${s.customer_id}&select=${CUST_COLS}`)
  return cust[0] || null
}

// Staff-JWT check for admin_data (mirrors automations-run).
async function staffFromAuthHeader(req: Request): Promise<boolean> {
  const token = (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "")
  if (!token) return false
  if (token === SERVICE_KEY) return true
  const ures = await fetch(`${SUPABASE_URL}/auth/v1/user`, {
    headers: { apikey: SERVICE_KEY, Authorization: `Bearer ${token}` },
  })
  if (!ures.ok) return false
  const uid = (await ures.json())?.id
  if (!uid) return false
  const prof = await sbGet(`profiles?id=eq.${uid}&select=role`)
  return ["admin", "staff"].includes(prof?.[0]?.role)
}

// ---- portal data payload -------------------------------------------------------
async function portalData(cust: any) {
  const props = await sbGet(
    `properties?customer_id=eq.${cust.id}&select=id,name,address,service,pickup_days,pickup_frequency,created_at&order=address.asc&limit=200`,
  )
  const propIds = props.map((p: any) => p.id)
  const propById: Record<string, any> = {}
  for (const p of props) propById[p.id] = p

  let pickups: any[] = []
  let excess: any[] = []
  const photosByStop: Record<string, any[]> = {}
  if (propIds.length) {
    const since = new Date(Date.now() - 90 * 86400000).toISOString().slice(0, 10)
    const stops = await sbGet(
      `route_stops?property_id=in.(${propIds.join(",")})&check_in=not.is.null&select=id,property_id,check_in,check_out,excess_flagged,excess_note,excess_status,excess_amount,routes!inner(service_date)&routes.service_date=gte.${since}&order=check_in.desc&limit=300`,
    )
    const stopIds = stops.map((s: any) => s.id)
    if (stopIds.length) {
      for (let i = 0; i < stopIds.length; i += 80) {
        const chunk = stopIds.slice(i, i + 80)
        const ph = await sbGet(`stop_photos?stop_id=in.(${chunk.join(",")})&select=stop_id,path,created_at&order=created_at.asc`)
        for (const p of ph) {
          photosByStop[p.stop_id] ||= []
          photosByStop[p.stop_id].push({ url: publicUrl("stop-photos", p.path), at: p.created_at })
        }
      }
    }
    pickups = stops.map((s: any) => ({
      date: s.routes?.service_date,
      address: propById[s.property_id]?.address || "",
      checked_in: s.check_in,
      checked_out: s.check_out,
      photos: photosByStop[s.id] || [],
      excess: s.excess_flagged
        ? {
            note: s.excess_note || null,
            status: s.excess_status || "pending",
            amount: s.excess_status === "approved" ? s.excess_amount : null,
          }
        : null,
    }))
    excess = pickups.filter((p: any) => p.excess && p.excess.status !== "dismissed")
  }

  let propertyPhotos: any[] = []
  if (propIds.length) {
    const pp = await sbGet(
      `property_photos?property_id=in.(${propIds.join(",")})&select=property_id,path,image_url,note,taken_on,created_at&order=taken_on.desc.nullslast&limit=200`,
    )
    propertyPhotos = pp.map((p: any) => ({
      address: propById[p.property_id]?.address || "",
      url: p.image_url || (p.path ? publicUrl("property-photos", p.path) : null),
      note: p.note || null,
      date: p.taken_on || p.created_at,
    }))
  }

  // Photos tab: EVERYTHING with details — driver service photos (stop_photos,
  // all time, not just the Pickups tab's 90-day window) merged with the staff
  // "address file" photos above. Invoice-attached photos deliberately stay on
  // the invoice/pay pages (most borrow a stop_photo path and would double-show).
  let servicePhotos: any[] = []
  if (propIds.length) {
    try {
      const stops = await sbGet(
        `route_stops?property_id=in.(${propIds.join(",")})&check_in=not.is.null&select=id,property_id,service,checkin_note,routes!inner(service_date),stop_photos(path,created_at)&order=check_in.desc&limit=400`,
      )
      for (const s of stops) {
        for (const p of s.stop_photos || []) {
          servicePhotos.push({
            date: s.routes?.service_date || p.created_at,
            address: propById[s.property_id]?.address || "",
            service: s.service || propById[s.property_id]?.service || "",
            note: s.checkin_note || null,
            url: publicUrl("stop-photos", p.path),
          })
        }
      }
    } catch (_e) { /* photos never break the portal payload */ }
  }
  const photos = [...servicePhotos, ...propertyPhotos]
    .filter((p: any) => !!p.url)
    .sort((a: any, b: any) => String(b.date || "").localeCompare(String(a.date || "")))

  const invoices = await sbGet(
    `invoices?customer_id=eq.${cust.id}&status=neq.draft&needs_review=eq.false&select=id,number,status,total,tip_amount,due_date,issue_date,payment_url,run_trans_id&order=issue_date.desc&limit=36`,
  )
  const balanceDue = invoices
    .filter((i: any) => i.status === "sent")
    .reduce((s: number, i: any) => s + Number(i.total || 0), 0)

  // Open credits (mig 0079) — issued when staff flag a mistaken line on a paid
  // invoice and mark it as credit. Shown on the portal and auto-applied to the
  // customer's next invoice.
  const credits = await sbGet(
    `credits?customer_id=eq.${cust.id}&status=eq.open&select=amount,reason,created_at`,
  )
  // Extra contact points (mig 0088) — the client manages these themselves:
  // secondary phones/emails that also receive service notifications.
  const contacts = await sbGet(
    `customer_contacts?customer_id=eq.${cust.id}&select=id,kind,value,notify,label,created_at&order=created_at.asc`,
  )
  const creditBalance = (credits as any[]).reduce(
    (s: number, c: any) => s + Number(c.amount || 0), 0,
  )

  const quotes = await sbGet(
    `quotes?customer_id=eq.${cust.id}&status=in.(sent,approved,declined)&select=id,number,title,notes,line_items,subtotal,total,status,sent_at,responded_at,response_note,created_at&order=created_at.desc&limit=24`,
  )

  const requests = await sbGet(
    `portal_requests?customer_id=eq.${cust.id}&select=id,kind,message,status,created_at,photos&order=created_at.desc&limit=10`,
  )

  const settings = await getSettings()

  return {
    company: {
      name: settings.company_name || "Valet Waste FL",
      logo_url: settings.logo_url || null,
      phone: settings.company_phone || null,
      email: settings.company_email || null,
      address: settings.company_address || null,
      terms: settings.invoice_terms || null,
    },
    customer: { name: cust.name, email: cust.email },
    contacts: (contacts as any[]).map((c) => ({ id: c.id, kind: c.kind, value: c.value, notify: c.notify !== false, label: c.label || null })),
    slug: cust.portal_slug,
    properties: props.map((p: any) => ({
      id: p.id, name: p.name, address: p.address, service: p.service,
      pickup_days: p.pickup_days, pickup_frequency: p.pickup_frequency,
      // 30-day "New" tag on the Home property list (mig 0060) — same window
      // as the Routes NEW badge in the CRM.
      created_at: p.created_at,
    })),
    pickups,
    excess,
    property_photos: propertyPhotos,
    photos,
    notify_prefs: {
      sms: cust.notify_sms !== false,
      push: cust.notify_push !== false,
      email: cust.notify_email !== false,
      // Master opt-out from the email-footer unsubscribe — silences service
      // notifications on every channel until re-enabled in this portal.
      opted_out: cust.notify_on_service === false,
    },
    invoices,
    balance_due: balanceDue,
    credit_balance: creditBalance,
    quotes,
    requests: (requests as any[]).map((r) => ({
      ...r,
      photos: (Array.isArray(r.photos) ? r.photos : []).map((p: string) => publicUrl("stop-photos", p)),
    })),
    payment: {
      available: !!(settings.run_mid && settings.run_public_key),
      publicKey: settings.run_public_key || null,
      mid: settings.run_mid || null,
      env: settings.run_env || "production",
      saved: !!cust.run_vault_id,
      brand: cust.run_card_brand || null,
      last4: cust.run_card_last4 || null,
      zip: cust.run_card_zip || null,
      consent: !!cust.autopay_consent,
    },
  }
}

// ---- Web forms (staff-managed public signup pages, mig 0061) --------------------
// Only presentation-safe fields leave these helpers — the public page renders
// exactly what sanitizeFormConfig returns, never the raw config jsonb.
type SignupForm = {
  slug: string
  name: string
  active: boolean
  intro: string | null
  line_items: { description: string; price: number | null }[]
  total_label: string | null
  terms: string | null
  pricing: { one_pickup: number | null; two_pickup: number | null; on_demand_note: string | null }
}
function numOrNull(v: unknown): number | null {
  return typeof v === "number" && isFinite(v) && v >= 0 ? Math.round(v * 100) / 100 : null
}
function sanitizeFormConfig(row: any): SignupForm {
  const c = row?.config && typeof row.config === "object" ? row.config : {}
  const p = c.pricing && typeof c.pricing === "object" ? c.pricing : {}
  const lineItems = (Array.isArray(c.line_items) ? c.line_items : [])
    .slice(0, 10)
    .map((li: any) => ({
      description: String(li?.description ?? "").trim().slice(0, 140),
      price: numOrNull(li?.price),
    }))
    .filter((li: { description: string }) => li.description)
  return {
    slug: String(row.slug),
    name: String(row.name || "Sign up").slice(0, 120),
    active: !!row.active,
    intro: String(c.intro || "").trim().slice(0, 400) || null,
    line_items: lineItems,
    total_label: String(c.total_label || "").trim().slice(0, 40) || null,
    terms: String(c.terms || "").trim().slice(0, 2000) || null,
    pricing: {
      one_pickup: numOrNull(p.one_pickup),
      two_pickup: numOrNull(p.two_pickup),
      on_demand_note: String(p.on_demand_note || "").trim().slice(0, 300) || null,
    },
  }
}
async function loadSignupForm(slug: string): Promise<SignupForm | null> {
  const rows = await sbGet(`web_forms?slug=eq.${enc(slug)}&select=slug,name,active,config&limit=1`)
  return rows[0] ? sanitizeFormConfig(rows[0]) : null
}

// ---- Bulk signup helpers (?signup=bulk) ---------------------------------------
// TS mirror of src/lib/duplicateCheck.js normAddress — itself a mirror of the
// DB's norm_address() (migration 0033). The SQL function is the source of
// truth; keep all three in sync. Used to match uploaded rows against
// properties.norm_address so a re-uploaded list skips what already exists.
const NORM_PHRASES: [RegExp, string][] = [
  [/united states of america|united states|usa|us\b/g, " "],
  [/new hampshire/g, "nh"], [/new jersey/g, "nj"], [/new mexico/g, "nm"],
  [/new york/g, "ny"], [/north carolina/g, "nc"], [/north dakota/g, "nd"],
  [/rhode island/g, "ri"], [/south carolina/g, "sc"], [/south dakota/g, "sd"],
  [/west virginia/g, "wv"],
]
const NORM_WORDS: Record<string, string> = {
  street: "st", saint: "st", avenue: "ave", drive: "dr", road: "rd",
  boulevard: "blvd", lane: "ln", court: "ct", circle: "cir", highway: "hwy",
  place: "pl", terrace: "ter", parkway: "pkwy",
  north: "n", south: "s", east: "e", west: "w", apartment: "apt",
  alabama: "al", alaska: "ak", arizona: "az", arkansas: "ar", california: "ca",
  colorado: "co", connecticut: "ct", delaware: "de", florida: "fl",
  georgia: "ga", hawaii: "hi", idaho: "id", illinois: "il", indiana: "in",
  iowa: "ia", kansas: "ks", kentucky: "ky", louisiana: "la", maine: "me",
  maryland: "md", massachusetts: "ma", michigan: "mi", minnesota: "mn",
  mississippi: "ms", missouri: "mo", montana: "mt", nebraska: "ne",
  nevada: "nv", ohio: "oh", oklahoma: "ok", oregon: "or",
  pennsylvania: "pa", tennessee: "tn", texas: "tx", utah: "ut",
  vermont: "vt", virginia: "va", washington: "wa", wisconsin: "wi",
  wyoming: "wy",
}
function normAddress(a: string): string {
  let t = String(a || "").toLowerCase()
  for (const [re, to] of NORM_PHRASES) t = t.replace(re, to)
  t = t.replace(/[.,#]/g, " ")
  t = t.split(" ").map((w) => NORM_WORDS[w] || w).filter(Boolean).join(" ")
  return t.replace(/\s+/g, " ").trim()
}

// City → service area, same mapping as SignupPage's guessArea (owner rule,
// 2026-09-30). Bulk rows don't pick days; this pre-fills the area hint staff
// confirm at placement.
const BULK_AREA_LABELS: Record<string, string> = {
  duval: "Duval County",
  st_johns: "St. Johns County",
  palm_coast: "Palm Coast",
  flagler: "Flagler County",
}
function guessAreaKey(city: string): string | null {
  const c = String(city || "").toLowerCase()
  if (!c.trim()) return null
  if (c.includes("jacksonville") || c.includes("atlantic beach") || c.includes("neptune beach") || c.includes("orange park")) return "duval"
  if (c.includes("palm coast")) return "palm_coast"
  if (["st. augustine", "st augustine", "saint augustine", "ponte vedra", "st. johns", "st johns", "elkton", "hastings", "fruit cove", "world golf"].some((k) => c.includes(k))) return "st_johns"
  if (c.includes("flagler") || c.includes("bunnell") || c.includes("beverly beach") || c.includes("marineland")) return "flagler"
  return null
}

// ---- HTTP entry -----------------------------------------------------------------
Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS })
  const json = (b: unknown, status = 200) =>
    new Response(JSON.stringify(b), { status, headers: { ...CORS, "Content-Type": "application/json" } })

  try {
    const body = await req.json()
    const { action, slug, email, code, token } = body

    if (action === "request_link") {
      if (!slug || !email) return json({ error: "Missing slug or email." }, 400)
      const generic = { ok: true, message: "If that email matches this account, a login link is on its way." }
      const cs = await sbGet(`customers?portal_slug=eq.${enc(String(slug))}&select=id,name,email,portal_slug`)
      const cust = cs[0]
      if (!cust?.email || cust.email.trim().toLowerCase() !== String(email).trim().toLowerCase()) return json(generic)
      const link = await createMagicLink(cust.id, cust.portal_slug)
      const settings = await getSettings()
      const company = settings.company_name || "Valet Waste FL"
      await sendEmail(cust.email, `Your ${company} portal login link`, magicHtml(cust.name, [{ name: cust.name, link }], company), company)
      return json(generic)
    }

    if (action === "login_email") {
      // Email-only client login from the app's login screen — no slug needed.
      if (!email) return json({ error: "Enter your email." }, 400)
      const generic = { ok: true, message: "If that email is on file, a login link is on its way." }
      const clean = String(email).trim().toLowerCase()
      // ilike with no wildcards = case-insensitive exact match
      const cs = await sbGet(`customers?select=id,name,email,portal_slug&email=ilike.${enc(clean)}&limit=10`)
      const matches = cs.filter((c: any) => c.portal_slug)
      if (!matches.length) return json(generic)
      const links: Array<{ name: string; link: string }> = []
      for (const c of matches.slice(0, 5)) links.push({ name: c.name, link: await createMagicLink(c.id, c.portal_slug) })
      const settings = await getSettings()
      const company = settings.company_name || "Valet Waste FL"
      await sendEmail(clean, `Your ${company} portal login link`, magicHtml(matches[0].name, links, company), company)
      return json(generic)
    }

    if (action === "request_code") {
      // App login screen (native, since 2026-07-27): email → 6-digit code, no
      // magic link. One code is written for EVERY customer record matching the
      // email — property managers hold several, and redeem_code returns an
      // account picker. The app ALWAYS sent request_code/redeem_code; these
      // handlers are the missing other half (before this, app login fell
      // through to "Unknown action.").
      if (!email) return json({ error: "Enter your email." }, 400)
      const generic = { ok: true, message: "If that email is on file, a login code is on its way." }
      const clean = String(email).trim().toLowerCase()
      const cs = await sbGet(`customers?select=id,name,email,portal_slug&email=ilike.${enc(clean)}&limit=10`)
      const matches = cs.filter((c: any) => c.portal_slug)
      if (!matches.length) return json(generic)
      // Throttle like staff-reset: at most 5 codes per hour. Each request
      // writes one row per matched customer, so scale the cap to match.
      const hourAgo = new Date(Date.now() - 3600000).toISOString()
      const ids = matches.map((c: any) => c.id).join(",")
      const recent = await sbGet(`portal_magic_links?customer_id=in.(${ids})&created_at=gte.${hourAgo}&select=id`)
      if ((recent || []).length >= 5 * matches.length) return json(generic)
      const code = String(100000 + Math.floor(Math.random() * 900000))
      const expires = new Date(Date.now() + 10 * 60000).toISOString()
      for (const c of matches.slice(0, 5)) {
        await sbPost("portal_magic_links", { customer_id: c.id, code_hash: await sha256(code), expires_at: expires })
      }
      const settings = await getSettings()
      const company = settings.company_name || "Valet Waste FL"
      await sendEmail(clean, `Your ${company} portal login code`, codeHtml(matches[0].name, code, company), company)
      return json(generic)
    }

    if (action === "redeem_code") {
      if (!email || !code) return json({ error: "Enter the 6-digit code we emailed you." }, 400)
      const clean = String(email).trim().toLowerCase()
      const hash = await sha256(String(code).trim())
      const cs = await sbGet(`customers?select=id,name,portal_slug&email=ilike.${enc(clean)}&limit=10`)
      const matches = cs.filter((c: any) => c.portal_slug)
      const expired = { error: "That code has expired or was already used — request a new one." }
      if (!matches.length) return json(expired, 401)
      const ids = matches.map((c: any) => c.id).join(",")
      const rows = await sbGet(`portal_magic_links?customer_id=in.(${ids})&code_hash=eq.${hash}&select=id,customer_id,expires_at,used_at`)
      const live = rows.filter((r: any) => !r.used_at && new Date(r.expires_at).getTime() > Date.now())
      const accounts: Array<{ name: string, slug: string, token: string }> = []
      for (const c of matches) {
        const row = live.find((r: any) => r.customer_id === c.id)
        if (!row) continue
        await sbPatch(`portal_magic_links?id=eq.${row.id}`, { used_at: new Date().toISOString() })
        const sessionToken = randomToken(32)
        await sbPost("portal_sessions", {
          customer_id: c.id,
          token_hash: await sha256(sessionToken),
          expires_at: new Date(Date.now() + 30 * 86400000).toISOString(),
        })
        accounts.push({ name: c.name, slug: c.portal_slug, token: sessionToken })
      }
      if (!accounts.length) return json(expired, 401)
      return json({ ok: true, accounts })
    }

    if (action === "redeem") {
      if (!slug || !code) return json({ error: "Missing code." }, 400)
      const cs = await sbGet(`customers?portal_slug=eq.${enc(String(slug))}&select=id,name`)
      const cust = cs[0]
      if (!cust) return json({ error: "This portal link isn't valid." }, 404)
      const hash = await sha256(String(code))
      const links = await sbGet(`portal_magic_links?customer_id=eq.${cust.id}&code_hash=eq.${hash}&select=id,expires_at,used_at`)
      const l = links[0]
      if (!l || l.used_at || new Date(l.expires_at).getTime() < Date.now()) {
        return json({ error: "That login link has expired or was already used — request a new one." }, 401)
      }
      await sbPatch(`portal_magic_links?id=eq.${l.id}`, { used_at: new Date().toISOString() })
      const sessionToken = randomToken(32)
      await sbPost("portal_sessions", {
        customer_id: cust.id,
        token_hash: await sha256(sessionToken),
        expires_at: new Date(Date.now() + 30 * 86400000).toISOString(),
      })
      return json({ ok: true, token: sessionToken, name: cust.name })
    }

    if (action === "register_push") {
      // App client login/open: register this device's Expo push token against
      // the signed-in customer (portal-session auth; rows written with the
      // service key, so push_tokens.profile_id stays nullable-only for us).
      if (!token) return json({ error: "Not signed in." }, 401)
      const cust = await customerFromToken(String(token))
      if (!cust) return json({ error: "Session expired — sign in again." }, 401)
      const pushToken = String(body.push_token || "").trim()
      if (!pushToken.startsWith("ExpoPushToken[")) return json({ error: "Invalid push token." }, 400)
      await sbUpsert("push_tokens", {
        customer_id: cust.id,
        profile_id: null,
        token: pushToken,
        platform: String(body.platform || "unknown"),
        updated_at: new Date().toISOString(),
      }, "token")
      return json({ ok: true })
    }

    if (action === "unregister_push") {
      // Client sign-out: drop this device's token (other devices keep theirs).
      if (!token) return json({ ok: true })
      const cust = await customerFromToken(String(token))
      if (!cust) return json({ ok: true })
      const pushToken = String(body.push_token || "").trim()
      if (pushToken) await sbDelete(`push_tokens?customer_id=eq.${cust.id}&token=eq.${enc(pushToken)}`)
      return json({ ok: true })
    }

    if (action === "set_notify_prefs") {
      // Client-managed notification channels (🔔 card in the portal). Turning
      // texts back ON also clears the email-footer master opt-out and removes
      // the "No Service Notifications" tag, so footer opt-outs are reversible.
      if (!token) return json({ error: "Not signed in." }, 401)
      const cust = await customerFromToken(String(token))
      if (!cust) return json({ error: "Session expired — sign in again." }, 401)
      const patch: Record<string, unknown> = {}
      if (typeof body.sms === "boolean") patch.notify_sms = body.sms
      if (typeof body.push === "boolean") patch.notify_push = body.push
      if (typeof body.email === "boolean") patch.notify_email = body.email
      if (body.sms === true && cust.notify_on_service === false) {
        patch.notify_on_service = null
        try {
          const tag = (await sbGet(`tags?name=ilike.${enc("No Service Notifications")}&select=id&limit=1`))[0]
          if (tag) await sbDelete(`customer_tags?customer_id=eq.${cust.id}&tag_id=eq.${tag.id}`)
        } catch (_e) { /* tag cleanup is best-effort */ }
      }
      if (Object.keys(patch).length) await sbPatch(`customers?id=eq.${cust.id}`, patch)
      return json({ ok: true })
    }

    if (action === "add_contact") {
      // Client-managed extra contact point (mig 0088): a secondary phone or
      // email that should also receive service notifications. Deduped per
      // customer+kind+value — re-adding just updates the notify flag.
      if (!token) return json({ error: "Not signed in." }, 401)
      const cust = await customerFromToken(String(token))
      if (!cust) return json({ error: "Session expired — sign in again." }, 401)
      const kind = String(body.kind || "")
      const value = String(body.value || "").trim()
      if (!["phone", "email"].includes(kind)) return json({ error: "Contact must be a phone or an email." }, 400)
      if (kind === "phone" && value.replace(/\D/g, "").length < 10) return json({ error: "Enter a full phone number with area code." }, 400)
      if (kind === "email" && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)) return json({ error: "Enter a valid email address." }, 400)
      const dup = await sbGet(`customer_contacts?customer_id=eq.${cust.id}&kind=eq.${kind}&value=eq.${enc(value)}&select=id`)
      if (dup.length) {
        await sbPatch(`customer_contacts?id=eq.${dup[0].id}`, { notify: body.notify !== false })
        return json({ ok: true, id: dup[0].id, updated: true })
      }
      const row = await sbPost("customer_contacts", { customer_id: cust.id, kind, value, notify: body.notify !== false, label: body.label ? String(body.label).slice(0, 60) : null, source: "portal" })
      return json({ ok: true, id: row?.[0]?.id || null })
    }

    if (action === "set_contact_notify") {
      if (!token) return json({ error: "Not signed in." }, 401)
      const cust = await customerFromToken(String(token))
      if (!cust) return json({ error: "Session expired — sign in again." }, 401)
      const contactId = String(body.contact_id || "")
      if (!contactId) return json({ error: "Missing contact_id." }, 400)
      // Ownership check: the contact must belong to this customer.
      const row = (await sbGet(`customer_contacts?id=eq.${enc(contactId)}&customer_id=eq.${cust.id}&select=id`))[0]
      if (!row) return json({ error: "Contact not found." }, 404)
      await sbPatch(`customer_contacts?id=eq.${enc(contactId)}`, { notify: body.notify === true })
      return json({ ok: true })
    }

    if (action === "remove_contact") {
      if (!token) return json({ error: "Not signed in." }, 401)
      const cust = await customerFromToken(String(token))
      if (!cust) return json({ error: "Session expired — sign in again." }, 401)
      const contactId = String(body.contact_id || "")
      if (!contactId) return json({ error: "Missing contact_id." }, 400)
      await sbDelete(`customer_contacts?id=eq.${enc(contactId)}&customer_id=eq.${cust.id}`)
      return json({ ok: true })
    }

    if (action === "pay_info") {
      // Standalone pay page — no portal session required. The slug + invoice id
      // pair in the emailed/texted link acts as the bearer capability; we only
      // return this ONE invoice (plus Runner config), never the rest of the
      // portal payload. The charge itself goes through the `payments` fn.
      const invoiceId = String(body.invoice_id || "")
      if (!slug || !invoiceId) return json({ error: "Missing slug or invoice_id." }, 400)
      const cust = (await sbGet(`customers?portal_slug=eq.${enc(String(slug))}&select=id,name,email,phone`))[0]
      if (!cust) return json({ error: "This payment link isn't valid." }, 404)
      const inv = (await sbGet(
        `invoices?id=eq.${enc(invoiceId)}&customer_id=eq.${cust.id}&select=id,number,status,total,tip_amount,subtotal,discount,due_date,issue_date,notes,bill_to_name,bill_to_email,bill_to_phone,needs_review,invoice_line_items(title,description,quantity,unit_price,amount,position,stop_id)`,
      ))[0]
      if (!inv) return json({ error: "This payment link isn't valid." }, 404)
      if (inv.needs_review) return json({ error: "This invoice is being reviewed — no payment is due right now. We'll reach out shortly." }, 409)
      const settings = await getSettings()
      // Service photos keyed by stop, attached to the line item that bills
      // each stop (render-time — see payments fn). Photos never break the pay page.
      // The tech's visit note (route_stops.checkin_note) rides the same join.
      const photoByStop = new Map<string, string[]>()
      const noteByStop = new Map<string, string>()
      const lineStopIds = new Set<string>((inv.invoice_line_items || []).map((li: any) => li.stop_id).filter(Boolean))
      const attachedPhotos: Array<{ url: string, taken_on?: string | null, note?: string | null }> = []
      try {
        const stopIds = [...lineStopIds]
        if (stopIds.length) {
          const idList = stopIds.map((id: any) => enc(String(id))).join(",")
          const photos = await sbGet(`stop_photos?stop_id=in.(${idList})&select=stop_id,path&order=created_at.asc`)
          for (const p of photos) {
            const url = `${SUPABASE_URL}/storage/v1/object/public/stop-photos/${enc(String(p.path))}`
            if (!photoByStop.has(p.stop_id)) photoByStop.set(p.stop_id, [])
            photoByStop.get(p.stop_id)!.push(url)
          }
          const stops = await sbGet(`route_stops?id=in.(${idList})&select=id,checkin_note`)
          for (const st of stops) {
            const note = String(st.checkin_note || "").trim()
            if (note) noteByStop.set(st.id, note)
          }
        }
        // Manually attached photos (admin "Add photos"): merge into their
        // line's thumbnails, keep the rest for the trailing grid.
        const invPhotos = await sbGet(`invoice_photos?invoice_id=eq.${enc(invoiceId)}&select=stop_id,path,taken_on,note&order=created_at.asc`)
        for (const p of invPhotos || []) {
          const url = `${SUPABASE_URL}/storage/v1/object/public/stop-photos/${enc(String(p.path))}`
          if (p.stop_id && lineStopIds.has(String(p.stop_id))) {
            if (!photoByStop.has(String(p.stop_id))) photoByStop.set(String(p.stop_id), [])
            photoByStop.get(String(p.stop_id))!.push(url)
          } else {
            attachedPhotos.push({ url, taken_on: p.taken_on, note: p.note })
          }
        }
      } catch (_e) { /* photos never break the pay page */ }
      const items = (inv.invoice_line_items || [])
        .slice()
        .sort((a: any, b: any) => (a.position ?? 0) - (b.position ?? 0))
        .map((li: any) => ({
          title: li.title || "",
          description: li.description || "",
          quantity: Number(li.quantity || 0),
          unit_price: Number(li.unit_price || 0),
          amount: Number(li.amount || 0),
          photos: li.stop_id ? (photoByStop.get(li.stop_id) || []) : [],
          note: li.stop_id ? (noteByStop.get(li.stop_id) || null) : null,
        }))
      return json({
        ok: true,
        company: {
          name: settings.company_name || "Valet Waste FL",
          logo_url: settings.logo_url || null,
          phone: settings.company_phone || null,
          email: settings.company_email || null,
          address: settings.company_address || null,
        },
        terms: settings.invoice_terms || null,
        // Bill-to override wins when set (e.g. a property manager's end
        // client) — the pay page document shows it; payment itself still runs
        // against the assigned customer.
        customer_name: inv.bill_to_name || cust.name,
        customer_email: inv.bill_to_email || cust.email || null,
        customer_phone: inv.bill_to_phone || cust.phone || null,
        invoice: {
          id: inv.id, number: inv.number, status: inv.status,
          total: inv.total, tip_amount: Number(inv.tip_amount || 0), subtotal: inv.subtotal, discount: inv.discount,
          due_date: inv.due_date, issue_date: inv.issue_date, notes: inv.notes || null, items, attached_photos: attachedPhotos,
        },
        payment: {
          available: !!(settings.run_mid && settings.run_public_key),
          publicKey: settings.run_public_key || null,
          mid: settings.run_mid || null,
          env: settings.run_env || "production",
          // ACH rail: Runner.js needs the ACH MID + ISV public key to render
          // the bank-account form (the card key/MID renders a card form even
          // under the ACH tab). Set once Run activated ACH on 2026-11-30.
          ach: {
            available: !!(settings.run_ach_mid && settings.run_ach_public_key),
            publicKey: settings.run_ach_public_key || null,
            mid: settings.run_ach_mid || null,
          },
        },
      })
    }

    if (action === "admin_invite") {
      // CRM "✉ 5th-week-free invite" button (Clients detail). Mirrors the
      // dispatch-ai invite_portal tool: 7-day one-time link (invites live
      // longer than the 15-min email-login links) + the save-a-card pitch.
      if (!(await staffFromAuthHeader(req))) return json({ error: "Staff only." }, 403)
      if (!body.customer_id) return json({ error: "Missing customer_id." }, 400)
      const cust = (await sbGet(`customers?id=eq.${enc(String(body.customer_id))}&select=id,name,phone,email,portal_slug`))[0]
      if (!cust) return json({ error: "Client not found." }, 404)
      if (!cust.portal_slug) return json({ error: `${cust.name} has no portal slug — check the client record.` }, 400)
      if (!cust.email) return json({ error: `${cust.name} has no email on file — add one first.` }, 400)
      if (!await notifEnabled("client_portal_invite")) return json({ error: "Portal invites are turned off in the Notifications tab." }, 400)

      const codeRaw = randomToken(24)
      await sbPost("portal_magic_links", {
        customer_id: cust.id,
        code_hash: await sha256(codeRaw),
        expires_at: new Date(Date.now() + 7 * 24 * 3600 * 1000).toISOString(),
      })
      const link = `${PORTAL_ORIGIN}/?portal=${enc(cust.portal_slug)}&code=${codeRaw}`
      const settings = await getSettings()
      const company = settings.company_name || "Valet Waste FL"

      const html = `<p>Hi ${cust.name},</p>
<p>Your ${company} customer portal is ready — see invoices, request service, and save a card for easy autopay.</p>
<p><b>Bonus:</b> with a card on file, any month with a 5th pickup week, the 5th week is <b>FREE</b>.</p>
<p style="margin:14px 0"><a href="${link}" style="display:inline-block;background:#1f7a4d;color:#fff;padding:11px 22px;border-radius:8px;text-decoration:none;font-weight:600">Set up my portal</a></p>
<p style="color:#777;font-size:12px;word-break:break-all">${link}</p>
<p style="color:#777;font-size:13px">This link is yours and works once, within 7 days.</p>`
      await sendEmail(cust.email, `Your ${company} portal is ready — 5th pickup week free with autopay`, html, company)

      // Also text when there's a phone (best-effort, same as Randy's invite).
      let sms = false
      if (cust.phone) {
        try {
          const txt = `Hi ${cust.name}, it's ${company}! Your customer portal is ready — see invoices, request service, and save a card for easy autopay. Bonus: with a card on file, any month with a 5th pickup week, the 5th week is FREE. Set up here: ${link} (your link, good for 7 days)`
          const r = await fetch(`${SUPABASE_URL}/functions/v1/sms`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ action: "send", to: cust.phone, body: txt, customerId: cust.id, purpose: "manual", sentBy: "Trashy Randy" }),
          })
          sms = !!(await r.json().catch(() => ({})))?.ok
        } catch (_e) { /* email already sent */ }
      }
      return json({ ok: true, via: sms ? "email+sms" : "email", to: cust.email })
    }

    if (action === "data") {
      const cust = await customerFromToken(String(token || ""))
      if (!cust) return json({ error: "Session expired — sign in again." }, 401)
      return json({ ok: true, ...(await portalData(cust)) })
    }

    if (action === "admin_data") {
      // CRM preview: staff JWT in the Authorization header, customer_id in body.
      if (!(await staffFromAuthHeader(req))) return json({ error: "Staff only." }, 403)
      if (!body.customer_id) return json({ error: "Missing customer_id." }, 400)
      const cust = (await sbGet(`customers?id=eq.${enc(String(body.customer_id))}&select=${CUST_COLS}`))[0]
      if (!cust) return json({ error: "Client not found." }, 404)
      return json({ ok: true, preview: true, ...(await portalData(cust)) })
    }

    if (action === "setup_session") {
      // No hosted checkout with Run Merchant — return the Runner.js config so
      // the portal can render the inline card form. Consent is required and
      // recorded on save_card once tokenization succeeds.
      const cust = await customerFromToken(String(token || ""))
      if (!cust) return json({ error: "Session expired — sign in again." }, 401)
      if (!body.consent) return json({ error: "Please check the box agreeing to automatic monthly charges first." }, 400)
      const settings = await getSettings()
      if (!settings.run_mid || !settings.run_public_key) return json({ error: "Payments aren't set up yet — please contact us." }, 400)
      return json({
        ok: true,
        publicKey: settings.run_public_key,
        mid: settings.run_mid,
        env: settings.run_env || "production",
      })
    }

    if (action === "save_card") {
      // Runner.js has tokenized the card in the browser; we now vault it via a
      // $0 auth (capture:N, vault:Y). Stores the vault_id + display metadata.
      const cust = await customerFromToken(String(token || ""))
      if (!cust) return json({ error: "Session expired — sign in again." }, 401)
      if (!body.account_token || !body.expiration) return json({ error: "Missing tokenized card details." }, 400)
      // Surcharge is on the MID: the $0 verification auth needs the cardholder
      // zip or the gateway declines it.
      const cardZip = String(body.zip || "").trim()
      if (!/^\d{5}(-\d{4})?$/.test(cardZip)) return json({ error: "Enter the card's 5-digit billing ZIP." }, 400)
      const settings = await getSettings()
      if (!settings.run_mid) return json({ error: "Payments aren't set up yet — please contact us." }, 400)
      // NB: name this runToken — a bare `token` here shadows the session token
      // destructured above and TDZ-crashes every earlier `token` use in this block.
      const { token: runToken, mid, env } = await runAccessToken(settings)

      const alreadySaved = !!cust.run_vault_id
      const res = await runApi(env, runToken, "charge", {
        method: "POST",
        body: {
          mid,
          amount: "0.00",
          account_token: String(body.account_token),
          expiration: String(body.expiration),
          capture: "N",
          vault: "Y",
          cof: "C",
          cof_sched: "N",
          cof_perm: body.consent ? "Y" : "N",
          name: cust.name || undefined,
          email: cust.email || undefined,
          cvn: body.cvn ? String(body.cvn) : undefined,
          account_zip: cardZip,
          currency: "USD",
        },
      })
      if (res.result && res.result !== "A") {
        return json({ error: res.resp_text || "Your card couldn't be verified. Please try another card." })
      }
      // TEMP DIAGNOSTIC: capture Run's raw charge response if it lacks a
      // vault_id (mapping question) — see 0038 for the column-type bug this caught.
      console.log("RUN save_card response", JSON.stringify(res))
      if (!res.vault_id) {
        try {
          await sbPost("run_webhook_events", { event_type: "debug.save_card_response", payload: res, webhook_id: `debug-${crypto.randomUUID()}` })
        } catch (_e) { /* non-fatal */ }
      }
      const patchBody = {
        run_vault_id: res.vault_id ?? null,
        run_vault_holder_id: res.vault_holder_id ?? cust.run_vault_holder_id ?? null,
        run_card_brand: res.card_brand || res.card_type || null,
        run_card_last4: String(res.card_number || "").slice(-4) || null,
        run_card_exp: String(body.expiration) || null,
        run_card_zip: cardZip,
        autopay_consent: !!body.consent,
        autopay_consented_at: body.consent ? new Date().toISOString() : null,
      }
      const patchRes = await fetch(`${SUPABASE_URL}/rest/v1/customers?id=eq.${cust.id}`, {
        method: "PATCH", headers: restHeaders, body: JSON.stringify(patchBody),
      })
      if (!patchRes.ok) {
        const errText = await patchRes.text()
        console.error("RUN save_card customers PATCH failed", patchRes.status, errText)
        try {
          await sbPost("run_webhook_events", { event_type: "debug.save_card_patch_failed", payload: { status: patchRes.status, body: errText, customer_id: cust.id }, webhook_id: `debug-${crypto.randomUUID()}` })
        } catch (_e) { /* non-fatal */ }
      }
      if (!alreadySaved && body.consent) {
        const cardTxt = res.card_type ? `${String(res.card_type).toUpperCase()} ••${String(res.card_number || "").slice(-4)}` : "a card"
        await textAdmins(
          `💳 ${cust.name} saved their payment method (${cardTxt}) to be charged to invoices — they agreed to automatic charges at the start of each month. 5th-week-free applies. — Trashy Randy`,
        )
      }
      return json({ ok: true, brand: res.card_type || null, last4: String(res.card_number || "").slice(-4) || null })
    }

    if (action === "update_card_zip") {
      const cust = await customerFromToken(String(token || ""))
      if (!cust) return json({ error: "Session expired — sign in again." }, 401)
      const zip = String(body.zip || "").trim()
      if (!/^\d{5}(-\d{4})?$/.test(zip)) return json({ error: "Enter the card's 5-digit billing ZIP." }, 400)
      if (!cust.run_vault_id) return json({ error: "No saved card on file — save a card first." }, 400)
      await sbPatch(`customers?id=eq.${cust.id}`, { run_card_zip: zip })
      return json({ ok: true })
    }

    if (action === "remove_card") {
      const cust = await customerFromToken(String(token || ""))
      if (!cust) return json({ error: "Session expired — sign in again." }, 401)
      if (cust.run_vault_id) {
        const settings = await getSettings()
        try {
          const { token: runToken, env } = await runAccessToken(settings)
          await runApi(env, runToken, `vault_payment_accounts/${cust.run_vault_id}`, { method: "DELETE" })
        } catch (_e) { /* already gone */ }
      }
      await sbPatch(`customers?id=eq.${cust.id}`, {
        run_vault_id: null, run_vault_holder_id: null,
        run_card_brand: null, run_card_last4: null, run_card_exp: null, run_card_zip: null,
        autopay_consent: false,
      })
      await textAdmins(`💳 ${cust.name} removed their saved payment method — autopay is off for them now. — Trashy Randy`)
      return json({ ok: true })
    }

    // --- Estimates: quotes laid out like invoices, answered not paid ---------
    // Standalone accept page — mirrors pay_info: the slug + estimate id pair
    // in the texted/emailed link is the bearer capability; only this ONE
    // estimate (plus company masthead info) is ever returned.
    if (action === "estimate_info") {
      const quoteId = String(body.quote_id || "")
      if (!slug || !quoteId) return json({ error: "Missing slug or quote_id." }, 400)
      const cust = (await sbGet(`customers?portal_slug=eq.${enc(String(slug))}&select=id,name,email,phone,contact_phone,address`))[0]
      if (!cust) return json({ error: "This estimate link isn't valid." }, 404)
      const q = (await sbGet(`quotes?id=eq.${enc(quoteId)}&customer_id=eq.${cust.id}&select=*`))[0]
      if (!q) return json({ error: "This estimate link isn't valid." }, 404)
      const s = (await sbGet(`app_settings?id=eq.1&select=company_name,logo_url,company_phone,company_email,company_address,invoice_terms`))[0] || {}
      return json({
        ok: true,
        customer: { name: cust.name, email: cust.email, phone: cust.phone || cust.contact_phone, address: cust.address },
        estimate: {
          id: q.id, number: q.number, title: q.title, status: q.status,
          line_items: q.line_items || [], subtotal: Number(q.subtotal || 0), total: Number(q.total || 0),
          notes: q.notes, sent_at: q.sent_at, created_at: q.created_at,
          responded_at: q.responded_at, response_note: q.response_note,
        },
        company: {
          name: s.company_name || "Valet Waste FL", logo_url: s.logo_url || null,
          phone: s.company_phone || null, email: s.company_email || null, address: s.company_address || null,
        },
        terms: s.invoice_terms || null,
      })
    }

    // Public twin of quote_respond for the standalone accept page: slug +
    // estimate id instead of a portal session.
    if (action === "estimate_respond") {
      const quoteId = String(body.quote_id || "")
      const response = String(body.response || "")
      if (!slug || !quoteId || !["approved", "declined"].includes(response)) return json({ error: "Bad request." }, 400)
      const cust = (await sbGet(`customers?portal_slug=eq.${enc(String(slug))}&select=id,name`))[0]
      if (!cust) return json({ error: "This estimate link isn't valid." }, 404)
      const q = (await sbGet(`quotes?id=eq.${enc(quoteId)}&customer_id=eq.${cust.id}&select=id,number,title,total,status`))[0]
      if (!q) return json({ error: "This estimate link isn't valid." }, 404)
      if (q.status !== "sent") return json({ error: "This estimate can no longer be responded to." }, 400)
      await sbPatch(`quotes?id=eq.${q.id}`, {
        status: response,
        responded_at: new Date().toISOString(),
        response_note: body.note ? String(body.note).slice(0, 500) : null,
      })
      const m = `$${Number(q.total || 0).toFixed(2)}`
      await textAdmins(
        response === "approved"
          ? `✅ ${cust.name} APPROVED estimate ${q.number}${q.title ? ` (${q.title})` : ""} — ${m}.${body.note ? ` Note: "${String(body.note).slice(0, 160)}"` : ""} — Trashy Randy`
          : `❌ ${cust.name} declined estimate ${q.number}${q.title ? ` (${q.title})` : ""} — ${m}.${body.note ? ` Note: "${String(body.note).slice(0, 160)}"` : ""} — Trashy Randy`,
      )
      return json({ ok: true })
    }

    // Staff: the standalone accept-page link (for texting + copying).
    if (action === "estimate_url") {
      if (!(await staffFromAuthHeader(req))) return json({ error: "Staff only." }, 403)
      const q = (await sbGet(`quotes?id=eq.${enc(String(body.quote_id || ""))}&select=id,number,customer_id,status`))[0]
      if (!q) return json({ error: "Estimate not found." }, 404)
      const cust = (await sbGet(`customers?id=eq.${q.customer_id}&select=portal_slug`))[0]
      if (!cust?.portal_slug) return json({ error: "This customer has no portal — add a portal slug first." }, 400)
      const origin = String(body.origin || PORTAL_ORIGIN).replace(/\/$/, "")
      return json({ ok: true, url: `${origin}/?portal=${enc(cust.portal_slug)}&estimate=${enc(String(q.id))}` })
    }

    // Staff: email the full estimate document with an Accept button (mirrors
    // the payments fn's email_invoice: SendGrid + an email_messages receipt).
    if (action === "email_estimate") {
      if (!(await staffFromAuthHeader(req))) return json({ error: "Staff only." }, 403)
      const q = (await sbGet(`quotes?id=eq.${enc(String(body.quote_id || ""))}&select=*`))[0]
      if (!q) return json({ error: "Estimate not found." }, 404)
      if (q.status === "void") return json({ error: "This estimate is void." }, 400)
      if (q.status === "approved" || q.status === "declined") return json({ error: "This estimate was already answered — send a new one instead." }, 400)
      const cust = (await sbGet(`customers?id=eq.${q.customer_id}&select=name,email,portal_slug`))[0]
      if (!cust?.email) return json({ error: "This customer has no email on file." }, 400)
      if (!cust?.portal_slug) return json({ error: "This customer has no portal — add a portal slug first." }, 400)
      const s = (await sbGet(`app_settings?id=eq.1&select=company_name,logo_url,company_phone,company_email,company_address,invoice_terms`))[0] || {}
      const company = s.company_name || "Valet Waste FL"
      const money = (v: unknown) => "$" + Number(v || 0).toFixed(2)
      const origin = String(body.origin || PORTAL_ORIGIN).replace(/\/$/, "")
      const url = `${origin}/?portal=${enc(cust.portal_slug)}&estimate=${enc(String(q.id))}`
      if (q.status === "draft") {
        await sbPatch(`quotes?id=eq.${q.id}`, { status: "sent", sent_at: new Date().toISOString() })
      }
      const rows = (q.line_items || []).map((li: any) =>
        `<tr>` +
        `<td style="padding:8px 10px;border-bottom:1px solid #eee;font-size:13.5px">${li.title ? `<b>${escapeHtml(li.title)}</b><br>` : ""}${escapeHtml(li.description || "")}</td>` +
        `<td style="padding:8px 10px;border-bottom:1px solid #eee;text-align:center;font-size:13.5px;color:#555">${Number(li.quantity || 1)}</td>` +
        `<td style="padding:8px 10px;border-bottom:1px solid #eee;text-align:right;font-size:13.5px;color:#555">${money(li.unit_price)}</td>` +
        `<td style="padding:8px 10px;border-bottom:1px solid #eee;text-align:right;font-size:13.5px"><b>${money(li.amount ?? Number(li.quantity || 1) * Number(li.unit_price || 0))}</b></td>` +
        `</tr>`
      ).join("")
      const subject = `${company} — Estimate ${q.number} (${money(q.total)})`
      const html = `<div style="font-family:system-ui,-apple-system,sans-serif;max-width:560px;margin:0 auto;padding:20px 14px;color:#1a2420">` +
        `<div style="display:flex;justify-content:space-between;align-items:center;padding-bottom:12px">` +
        `<div style="font-weight:800;font-size:17px">${escapeHtml(company)}</div>` +
        `<div style="font-size:11.5px;color:#7c8a82;text-align:right;line-height:1.5">${escapeHtml(s.company_phone || "")}${s.company_email ? `<br>${escapeHtml(s.company_email)}` : ""}</div></div>` +
        `<div style="height:4px;background:linear-gradient(90deg,#1f7a4d,#2ea56b);border-radius:2px"></div>` +
        `<div style="padding:16px 2px 4px;display:flex;justify-content:space-between;gap:14px;flex-wrap:wrap">` +
        `<div><div style="font-size:19px;font-weight:800;letter-spacing:.04em">ESTIMATE</div>` +
        `<div style="font-size:12.5px;color:#5d6b63">${escapeHtml(q.number)}${q.title ? ` · ${escapeHtml(q.title)}` : ""}</div></div>` +
        `<div style="font-size:12px;color:#5d6b63;text-align:right"><b style="display:block;font-size:13.5px;color:#1a2420">${escapeHtml(cust.name)}</b>${escapeHtml(cust.email || "")}</div></div>` +
        `<table style="width:100%;border-collapse:collapse;margin-top:12px">` +
        `<tr style="background:#1f7a4d;color:#fff"><th style="padding:8px 10px;text-align:left;font-size:10.5px;letter-spacing:.06em">DESCRIPTION</th><th style="padding:8px 10px;font-size:10.5px">QTY</th><th style="padding:8px 10px;text-align:right;font-size:10.5px">PRICE</th><th style="padding:8px 10px;text-align:right;font-size:10.5px">AMOUNT</th></tr>` +
        rows +
        `</table>` +
        `<div style="text-align:right;padding:14px 2px;font-size:15px"><span style="color:#5d6b63;font-size:13px">Estimate total&nbsp;&nbsp;</span><b style="font-size:20px">${money(q.total)}</b></div>` +
        (q.notes ? `<div style="font-size:12.5px;color:#5d6b63;padding:4px 2px;white-space:pre-wrap">${escapeHtml(q.notes)}</div>` : "") +
        `<p style="text-align:center;margin:22px 0 8px"><a href="${url}" style="display:inline-block;background:#1f7a4d;color:#fff;padding:12px 30px;border-radius:9px;text-decoration:none;font-weight:700;font-size:15px">Review &amp; accept</a></p>` +
        `<p style="text-align:center;font-size:12px;color:#7c8a82;margin:0 0 6px">Accept or decline (with an optional note) — no payment needed.</p>` +
        (s.invoice_terms ? `<div style="font-size:11px;color:#9aa69e;margin-top:16px;border-top:1px solid #eee;padding-top:10px">${escapeHtml(s.invoice_terms)}</div>` : "") +
        `</div>`
      const text = `Estimate ${q.number} from ${company}: ${money(q.total)} total.\nReview, accept or decline: ${url}`
      const key = Deno.env.get("SENDGRID_API_KEY")
      if (!key) return json({ error: "SENDGRID_API_KEY is not configured." }, 500)
      const from = Deno.env.get("SENDGRID_FROM") || "valetwastefl@allsynccrm.com"
      const r = await fetch("https://api.sendgrid.com/v3/mail/send", {
        method: "POST",
        headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
        body: JSON.stringify({ personalizations: [{ to: [{ email: cust.email }] }], from: { email: from, name: company }, subject, content: [{ type: "text/html", value: html }] }),
      })
      const receipt = { to_email: cust.email, from_email: from, subject, body_text: text, body_html: html, purpose: "estimate", customer_id: q.customer_id, related_type: "estimate", related_id: String(q.number || q.id) }
      if (!r.ok) {
        const msg = `SendGrid ${r.status}: ${await r.text()}`
        await logEmail({ ...receipt, status: "failed", error: msg.slice(0, 500) })
        return json({ error: msg.slice(0, 200) }, 502)
      }
      await logEmail({ ...receipt, status: "sent" })
      return json({ ok: true, url, to: cust.email })
    }

    if (action === "quote_respond") {
      const cust = await customerFromToken(String(token || ""))
      if (!cust) return json({ error: "Session expired — sign in again." }, 401)
      const response = String(body.response || "")
      if (!body.quote_id || !["approved", "declined"].includes(response)) return json({ error: "Bad request." }, 400)
      const q = (await sbGet(`quotes?id=eq.${enc(String(body.quote_id))}&customer_id=eq.${cust.id}&select=id,number,title,total,status`))[0]
      if (!q) return json({ error: "Quote not found." }, 404)
      if (q.status !== "sent") return json({ error: "This quote can no longer be responded to." }, 400)
      await sbPatch(`quotes?id=eq.${q.id}`, {
        status: response,
        responded_at: new Date().toISOString(),
        response_note: body.note ? String(body.note).slice(0, 500) : null,
      })
      const money = `$${Number(q.total || 0).toFixed(2)}`
      await textAdmins(
        response === "approved"
          ? `✅ ${cust.name} APPROVED estimate ${q.number}${q.title ? ` (${q.title})` : ""} — ${money}.${body.note ? ` Note: "${String(body.note).slice(0, 160)}"` : ""} — Trashy Randy`
          : `❌ ${cust.name} declined estimate ${q.number}${q.title ? ` (${q.title})` : ""} — ${money}.${body.note ? ` Note: "${String(body.note).slice(0, 160)}"` : ""} — Trashy Randy`,
      )
      return json({ ok: true })
    }

    if (action === "request_service") {
      const cust = await customerFromToken(String(token || ""))
      if (!cust) return json({ error: "Session expired — sign in again." }, 401)
      // Lawn care was discontinued 2026-10-14 (archived) — a lawn request from
      // a stale portal session degrades to a generic "other" request so the
      // customer's message isn't lost. The label maps below intentionally keep
      // lawn_care so historical requests still render correctly.
      const rawKind = body.kind === "lawn_care" ? "other" : body.kind
      const kind = ["extra_pickup", "junk_removal", "billing", "other", "new_property"].includes(rawKind) ? rawKind : "other"
      const message = String(body.message || "").slice(0, 1000)
      const propertyIds = Array.isArray(body.property_ids) ? body.property_ids.slice(0, 50) : []

      // new_property (mig 0060): the structured answers live in `details`
      // {address, days[], frequency, notes}; a readable summary ALSO lands in
      // `message` so the staff email/push and the 0048 backstop poll render
      // complete info without knowing the new shape.
      let details: Record<string, unknown> | null = null
      if (kind === "new_property") {
        const d = body.details && typeof body.details === "object" ? body.details as Record<string, unknown> : {}
        const address = String(d.address || "").trim().slice(0, 300)
        const days = (Array.isArray(d.days) ? d.days : [])
          .map((x: unknown) => String(x).toLowerCase())
          .filter((x: string) => ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"].includes(x))
          .slice(0, 7)
        const frequency = ["weekly", "biweekly", "monthly", "1st_3rd", "2nd_4th"].includes(String(d.frequency)) ? String(d.frequency) : "weekly"
        const notes = String(d.notes || "").trim().slice(0, 1000)
        if (!address || !days.length) return json({ error: "Add the new address and pick at least one service day." }, 400)
        details = { address, days, frequency, notes: notes || null }
      }
      // junk_removal (2026-11-21): structured junk-pickup order — items[],
      // timing, optional date, access notes. Same details channel; a readable
      // summary also lands in `message` for the staff alert email/text.
      if (kind === "junk_removal" && body.details && typeof body.details === "object") {
        const d = body.details as Record<string, unknown>
        const items = (Array.isArray(d.items) ? d.items : [])
          .map((x: unknown) => String(x).trim()).filter(Boolean).slice(0, 20)
        const timing = ["asap", "few_days", "this_week", "date"].includes(String(d.timing)) ? String(d.timing) : "asap"
        const rawDate = String(d.date || "").slice(0, 10)
        const date = timing === "date" && /^\d{4}-\d{2}-\d{2}$/.test(rawDate) ? rawDate : null
        const access = String(d.access || "").trim().slice(0, 1000) || null
        const jNotes = String(d.notes || "").trim().slice(0, 1000) || null
        details = { items, timing, date, access, notes: jNotes }
      }

      const summaryOf = (k: string, d: Record<string, unknown> | null) => {
        if (!d) return null
        return k === "new_property" ? newPropertySummary(d) : junkSummary(d)
      }
      const { paths: photoPaths, errors: photoErrors } = await saveRequestPhotos(body.photos)
      const inserted = await sbPost("portal_requests", {
        customer_id: cust.id, kind,
        message: message || summaryOf(kind, details),
        property_ids: kind === "new_property" ? [] : propertyIds,
        photos: photoPaths,
        details,
      })
      const reqId = inserted?.[0]?.id
      let addrTxt = ""
      if (kind === "new_property" && details) {
        addrTxt = ` @ ${details.address}`
      } else if (propertyIds.length) {
        const ps = await sbGet(`properties?id=in.(${propertyIds.join(",")})&customer_id=eq.${cust.id}&select=address&limit=5`)
        addrTxt = ps.length ? ` @ ${ps.map((p: any) => p.address).join("; ")}` : ""
      }
      const kindLabel: Record<string, string> = {
        extra_pickup: "an EXTRA PICKUP", junk_removal: "JUNK REMOVAL", lawn_care: "LAWN CARE", billing: "help with BILLING", other: "service", new_property: "a NEW PROPERTY be added",
      }
      const alertLabel: Record<string, string> = {
        extra_pickup: "Extra pickup", junk_removal: "Junk removal", lawn_care: "Lawn care", billing: "Billing question", other: "Service request", new_property: "New property",
      }
      const photoTxt = photoPaths.length ? ` [${photoPaths.length} photo${photoPaths.length > 1 ? "s" : ""} attached — see the Dashboard triage]` : ""
      await textAdmins(`📥 ${cust.name} requested ${kindLabel[kind]}${addrTxt} via their portal.${message ? ` "${message.slice(0, 220)}"` : ""}${photoTxt} — Trashy Randy`)
      if (reqId) await alertNewPortalRequest(String(reqId), cust.name || "A client", alertLabel[kind] || "Service request", addrTxt, `${message || summaryOf(kind, details) || "(no description)"}${photoTxt}`)
      return json({ ok: true, photos_saved: photoPaths.length, photo_errors: photoErrors })
    }

    if (action === "signup_config") {
      // Public — the marketing-site signup page needs the Runner.js config to
      // tokenize cards and the company name/logo to brand itself. Only
      // publishable values leave this action (same payload the portal's own
      // setup_session hands out, minus anything requiring a client session).
      // Pass slug to get that web form's intro/pricing/terms; unknown or
      // inactive slugs return form:null and the page shows "unavailable".
      const slug = String(body.slug || "default").trim().slice(0, 60) || "default"
      const settings = await getSettings()
      if (!settings.run_mid || !settings.run_public_key) return json({ error: "Signup is temporarily unavailable — please call us to start service." }, 400)
      const form = await loadSignupForm(slug)
      return json({
        ok: true,
        publicKey: settings.run_public_key,
        mid: settings.run_mid,
        env: settings.run_env || "production",
        company_name: settings.company_name || "Valet Waste",
        logo_url: settings.logo_url || null,
        form: form && form.active ? form : null,
      })
    }

    if (action === "public_signup") {
      // Public web signup (Trashbolt-style agreement, Approve-button e-consent).
      // Order matters: the optional card is vaulted BEFORE any row is created
      // (a vault failure must not leave a half-created account behind — the
      // user fixes the card and resubmits the same form).
      const ALL_DAYS = ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"]

      // Honeypot: bots fill the hidden "company" field. Pretend success so the
      // bot doesn't learn anything; create nothing.
      if (String(body.company || "").trim()) return json({ ok: true })

      // The web form this came from must exist and be active (an inactive form
      // must never accept signups — staff unpublished it for a reason).
      const slug = String(body.slug || "default").trim().slice(0, 60) || "default"
      const form = await loadSignupForm(slug)
      if (!form || !form.active) return json({ error: "This signup form is no longer available — please call us to start service." }, 400)

      const str = (v: unknown, max = 200) => String(v ?? "").trim().slice(0, max)
      const firstName = str(body.first_name, 80)
      const lastName = str(body.last_name, 80)
      const phone = str(body.phone, 30)
      const email = str(body.email, 200).toLowerCase()
      const street = str(body.street, 200)
      const city = str(body.city, 100)
      const state = str(body.state, 20)
      const zip = str(body.zip, 20)
      // Service areas gate which days are legal (owner rule, 2026-09-30):
      // Duval County runs Tuesday/Friday; St. Johns, Palm Coast and Flagler
      // run Monday/Thursday. The signup page only RENDERS the allowed days;
      // this check is the actual gate — never trust the client.
      const AREA_DAYS: Record<string, string[]> = {
        duval: ["tuesday", "friday"],
        st_johns: ["monday", "thursday"],
        palm_coast: ["monday", "thursday"],
        flagler: ["monday", "thursday"],
      }
      const AREA_LABELS: Record<string, string> = {
        duval: "Duval County",
        st_johns: "St. Johns County",
        palm_coast: "Palm Coast",
        flagler: "Flagler County",
      }
      const scheduleType = str(body.schedule_type, 20) === "on_call" ? "on_call" : "weekly"
      const pickupsPerWeek = scheduleType === "weekly" ? (Number(body.pickups_per_week) === 2 ? 2 : 1) : 0
      const areaKey = str(body.area, 20)
      const area = areaKey && AREA_DAYS[areaKey] ? areaKey : null
      const serviceDays = (Array.isArray(body.service_days) ? body.service_days : [])
        .map((x: unknown) => String(x).toLowerCase())
        .filter((x: string) => ALL_DAYS.includes(x))
      const startDate = /^\d{4}-\d{2}-\d{2}$/.test(str(body.start_date, 10)) ? str(body.start_date, 10) : null
      const notes = str(body.notes, 1000)
      const ebilling = !!body.ebilling
      const isPm = !!body.property_manager // "I'm a property manager" checkbox

      if (!firstName || !lastName) return json({ error: "Please enter your first and last name." }, 400)
      if (phone.replace(/\D/g, "").length < 10) return json({ error: "Please enter a valid phone number." }, 400)
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return json({ error: "Please enter a valid email address." }, 400)
      if (!street || !city || !state || !zip) return json({ error: "Please enter your full service address." }, 400)
      if (scheduleType === "weekly") {
        if (!area) return json({ error: "Please pick your service area." }, 400)
        if (serviceDays.length !== pickupsPerWeek || serviceDays.some((d: string) => !AREA_DAYS[area].includes(d))) {
          return json({ error: pickupsPerWeek === 2 ? "Please pick both service days for your area." : "Please pick a service day." }, 400)
        }
      }
      if (!body.agreed) return json({ error: "Please review the agreement and tap Approve to start service." }, 400)

      // Billing address (defaults to the service address)
      const bSame = body.billing_same !== false
      const bStreet = bSame ? street : str(body.billing_street, 200)
      const bCity = bSame ? city : str(body.billing_city, 100)
      const bState = bSame ? state : str(body.billing_state, 20)
      const bZip = bSame ? zip : str(body.billing_zip, 20)
      if (!bStreet || !bCity || !bState || !bZip) return json({ error: "Please enter your full billing address." }, 400)

      // Optional card-on-file (5th-week-free pitch). Browser tokenizes via
      // Runner.js; we vault here with a $0 auth, same as save_card.
      const card = body.card && typeof body.card === "object" ? body.card as Record<string, unknown> : null
      let vault: Record<string, unknown> | null = null
      if (card && card.account_token) {
        const settings = await getSettings()
        if (!settings.run_mid) return json({ error: "Payments aren't set up yet — please skip the card and we'll bill you after your first visit." }, 400)
        const { token: runToken, mid, env } = await runAccessToken(settings)
        const res = await runApi(env, runToken, "charge", {
          method: "POST",
          body: {
            mid,
            amount: "0.00",
            account_token: String(card.account_token),
            expiration: String(card.expiration || ""),
            capture: "N",
            vault: "Y",
            cof: "C",
            cof_sched: "N",
            cof_perm: card.consent ? "Y" : "N",
            name: `${firstName} ${lastName}`,
            email,
            cvn: card.cvn ? String(card.cvn) : undefined,
            account_zip: bZip,
            currency: "USD",
          },
        })
        if (res.result && res.result !== "A") {
          return json({ error: `${res.resp_text || "Your card couldn't be verified."} — you were not signed up; please fix the card or choose "bill me after my first visit" and try again.`, card_declined: true })
        }
        vault = {
          run_vault_id: res.vault_id ?? null,
          run_vault_holder_id: res.vault_holder_id ?? null,
          run_card_brand: res.card_brand || res.card_type || null,
          run_card_last4: String(res.card_number || "").slice(-4) || null,
          run_card_exp: String(card.expiration) || null,
          run_card_zip: bZip,
          autopay_consent: !!card.consent,
          autopay_consented_at: card.consent ? new Date().toISOString() : null,
        }
      }

      // Consent record — the Approve button IS the signature; keep the evidence
      // on the customer row (timestamp + IP), like the PandaDoc signer record.
      const ip = (req.headers.get("x-forwarded-for") || "").split(",")[0].trim()
      const nowIso = new Date().toISOString()
      const addr = `${street}, ${city}, ${state} ${zip}`
      const billAddr = bSame ? addr : `${bStreet}, ${bCity}, ${bState} ${bZip}`
      const name = `${firstName} ${lastName}`
      const price = scheduleType === "weekly" ? (pickupsPerWeek === 2 ? form.pricing.two_pickup : form.pricing.one_pickup) : null
      const areaLabel = area ? AREA_LABELS[area] : null
      const scheduleTxt = scheduleType === "on_call"
        ? "On-Demand (price varies — reach out after signup)"
        : `${areaLabel}: ${serviceDays.join(" + ")} — ${pickupsPerWeek} pickup${pickupsPerWeek > 1 ? "s" : ""}/week${price != null ? ` ($${price.toFixed(2)}/wk)` : ""}`
      const consentNote = `Web signup agreement approved ${nowIso}${ip ? ` (IP ${ip})` : ""} — ${scheduleTxt}. Form: ${form.name} (${slug}).`
      const noteParts = [consentNote]
      if (isPm) noteParts.push("Property manager account (self-reported on the signup form) — may add more addresses later.")
      if (!bSame) noteParts.push(`Billing address: ${billAddr}`)
      if (ebilling) noteParts.push("Enrolled in e-billing.")
      if (notes) noteParts.push(`Service notes: ${notes}`)
      if (!vault) noteParts.push("No card on file — bill after first visit.")

      const inserted = await sbPost("customers", {
        name,
        email,
        phone,
        address: billAddr,
        status: "active",
        business_line: "waste",
        billing_type: scheduleType === "on_call" ? "one_time" : "subscription",
        lead_source: "web_form",
        notes: noteParts.join("\n"),
        ...(vault || {}),
      })
      const custId = inserted?.[0]?.id
      if (!custId) return json({ error: "Signup could not be saved — please call us to start service." }, 500)

      // Flag (never block) when the address is already on file under another
      // customer — a new tenant can legitimately sign up at a served address,
      // so the reviewer confirms the match at placement instead of us refusing.
      let dupeNote: string | null = null
      try {
        const exA = await sbGet(`properties?select=address,customers(name)&norm_address=eq.${enc(normAddress(addr))}&limit=1`)
        if (exA[0]) dupeNote = `⚠ Possible duplicate — same address already on file under ${exA[0].customers?.name || "another client"} (${exA[0].address}). Confirm before placing.`
      } catch (_e) { /* flag is best-effort */ }

      const prop = await sbPost("properties", {
        customer_id: custId,
        name: `${name} — ${street}`,
        address: addr,
        service: "Trash",
        notes: [areaLabel ? `Service area: ${areaLabel}.` : null, scheduleType === "on_call" ? "ON-DEMAND service." : null, dupeNote, notes || null].filter(Boolean).join(" ") || null,
        price,
        pickup_days: scheduleType === "weekly" ? serviceDays : [],
        pickup_frequency: scheduleType,
        pickup_start_date: scheduleType === "weekly" ? startDate : null,
        needs_review: true,
        business_line: "waste",
        paused: false,
      })

      // Admins get a text (staff_alert path — unaffected by the client-texting
      // pause). The property itself lands in the Dashboard "awaiting placement"
      // queue + ★ NEW badge until staff slot it onto a route.
      const cardTxt = vault?.run_card_last4 ? ` Card on file ${String(vault.run_card_brand || "card").toUpperCase()} ••${vault.run_card_last4} (5th week free).` : " No card on file — bill after first visit."
      const startTxt = startDate && scheduleType === "weekly" ? ` starting ${startDate}` : ""
      const noteTxt = notes ? ` Notes: "${notes.slice(0, 160)}"` : ""
      await textAdmins(`🌐 New web signup (${form.name}): ${name}${isPm ? " (property manager)" : ""} @ ${addr} — ${scheduleTxt}${startTxt}.${cardTxt}${noteTxt} — Trashy Randy`)

      return json({ ok: true, customer_id: custId, property_id: prop?.[0]?.id || null, card_saved: !!vault })
    }

    if (action === "public_bulk_signup") {
      // Public bulk intake (?signup=bulk) — property managers upload a CSV of
      // service addresses. Same guarantees as public_signup: the optional card
      // is vaulted BEFORE any row is created; every row is validated and
      // deduplicated here (never trust the client); each accepted address
      // becomes a needs_review property in the Dashboard "awaiting placement"
      // queue; the Approve button is the e-signature (evidence on the customer
      // row). Uses the default web form for branding/pricing/terms — a
      // dedicated bulk form config can come later if owners want one.
      if (String(body.website || "").trim()) return json({ ok: true }) // honeypot

      const form = await loadSignupForm("default")
      if (!form || !form.active) return json({ error: "Signup is temporarily unavailable — please call us to start service." }, 400)

      const str = (v: unknown, max = 200) => String(v ?? "").trim().slice(0, max)
      const pmName = str(body.name, 120)
      const company = str(body.company_name, 120)
      const phone = str(body.phone, 30)
      const email = str(body.email, 200).toLowerCase()
      const bStreet = str(body.billing_street, 200)
      const bCity = str(body.billing_city, 100)
      // normAddress maps full state names to codes ("new york"→"ny"); 2-letter
      // codes pass through. Same helper the client uses.
      const bState = normAddress(str(body.billing_state, 20)).replace(/\s+/g, " ").toUpperCase()
      const bZip = str(body.billing_zip, 20)
      if (!pmName) return json({ error: "Please enter your name." }, 400)
      if (phone.replace(/\D/g, "").length < 10) return json({ error: "Please enter a valid phone number." }, 400)
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return json({ error: "Please enter a valid email address." }, 400)
      if (!bStreet || !bCity || !bState || !bZip) return json({ error: "Please enter your full billing address." }, 400)
      if (!body.agreed) return json({ error: "Please review the agreement and tap Approve to start service." }, 400)

      const rawRows = Array.isArray(body.addresses) ? body.addresses : []
      if (!rawRows.length) return json({ error: "No service addresses were uploaded." }, 400)
      if (rawRows.length > 500) return json({ error: "Please upload at most 500 addresses per batch." }, 400)

      // Normalize + validate every row. schedule: '' defaults to 1x.
      type BulkRow = {
        i: number
        street: string; unit: string; city: string; state: string; zip: string
        schedule: "1x" | "2x" | "on_demand"
        startDate: string | null
        notes: string; residentName: string; residentPhone: string
        addr: string // display address, exactly as stored on the property
        norm: string // normAddress(addr) — the dedupe key
        problem: string | null
      }
      const schedOf = (v: unknown): "1x" | "2x" | "on_demand" | null => {
        const s = str(v, 20).toLowerCase().replace(/[\s-]+/g, "_")
        if (["", "1", "1x", "one", "weekly", "1_pickup"].includes(s)) return "1x"
        if (["2", "2x", "two", "2_pickups"].includes(s)) return "2x"
        if (["on_demand", "ondemand", "demand", "on_call", "one_time"].includes(s)) return "on_demand"
        return null
      }
      const rows: BulkRow[] = rawRows.map((r: any, i: number) => {
        const street = str(r?.street, 200)
        const unit = str(r?.unit, 40)
        const city = str(r?.city, 100)
        const state = normAddress(str(r?.state, 20)).replace(/\s+/g, " ").toUpperCase()
        const zip = str(r?.zip, 20)
        const schedule = schedOf(r?.schedule) // null = invalid value (checked below)
        const rawStart = str(r?.start_date, 20)
        let startDate: string | null = null
        if (rawStart) {
          let m = rawStart.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/)
          if (m && Number(m[2]) >= 1 && Number(m[2]) <= 12 && Number(m[3]) >= 1 && Number(m[3]) <= 31) startDate = `${m[1]}-${m[2].padStart(2, "0")}-${m[3].padStart(2, "0")}`
          else if ((m = rawStart.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/)) && Number(m[1]) >= 1 && Number(m[1]) <= 12 && Number(m[2]) >= 1 && Number(m[2]) <= 31) startDate = `${m[3]}-${m[1].padStart(2, "0")}-${m[2].padStart(2, "0")}`
        }
        const notes = str(r?.notes, 1000)
        const residentName = str(r?.resident_name, 120)
        const residentPhone = str(r?.resident_phone, 30)
        const residentDigits = residentPhone.replace(/\D/g, "")
        const addr = `${street}${unit ? ` Unit ${unit}` : ""}, ${city}, ${state} ${zip}`.replace(/^,\s*|,\s*$/g, "")
        let problem: string | null = null
        if (!street || !city) problem = "Missing street or city."
        else if (!/^[A-Z]{2}$/.test(state)) problem = "State must be a 2-letter code (e.g. FL)."
        else if (!/^\d{5}(-\d{4})?$/.test(zip)) problem = "Zip must be 5 digits (e.g. 32080)."
        else if (str(r?.schedule, 20) && !schedule) problem = `Unrecognized schedule "${str(r?.schedule, 20)}" — use 1x, 2x, or on_demand.`
        else if (rawStart && !startDate) problem = `Unrecognized start date "${rawStart}" — use YYYY-MM-DD.`
        else if (residentPhone && residentDigits.length < 10) problem = "Resident phone needs at least 10 digits."
        return {
          i, street, unit, city, state, zip,
          schedule: schedule || "1x",
          startDate, notes, residentName, residentPhone, addr,
          norm: normAddress(addr),
          problem,
        }
      })

      // In-file duplicates (same normalized address appearing twice in the CSV).
      const seen = new Map<string, number>()
      for (const r of rows) {
        if (r.problem) continue
        if (!r.norm) { r.problem = "Address could not be read."; continue }
        const first = seen.get(r.norm)
        if (first != null) r.problem = `Duplicate of row ${first + 1} in your file.`
        else seen.set(r.norm, r.i)
      }

      // Existing-property duplicates: batch-query properties.norm_address in
      // chunks (PostgREST in-list URL length). Rows whose norm matches an
      // existing property are skipped, not created.
      const candidates = rows.filter((r) => !r.problem)
      const existingNorms = new Set<string>()
      for (let c = 0; c < candidates.length; c += 50) {
        const chunk = candidates.slice(c, c + 50)
        const list = chunk.map((r) => `"${r.norm.replace(/"/g, "")}"`).join(",")
        try {
          const hits = await sbGet(`properties?select=norm_address&norm_address=in.(${enc(list)})`)
          for (const h of hits) if (h.norm_address) existingNorms.add(String(h.norm_address))
        } catch (_e) { /* dedupe is best-effort; placement review catches strays */ }
      }
      for (const r of candidates) {
        if (existingNorms.has(r.norm)) r.problem = "This address already has service with us."
      }

      const accepted = rows.filter((r) => !r.problem)
      const rejected = rows.filter((r) => r.problem)
      if (!accepted.length) {
        return json({ ok: false, error: "None of the uploaded rows could be used.", results: rows.map((r) => ({ i: r.i, status: "invalid", reason: r.problem, address: r.addr })) }, 400)
      }

      // Optional card on file — ONE vault covers the whole batch (5th-week-free
      // pitch, same $0 auth as public_signup). Vaulted before any row exists.
      const card = body.card && typeof body.card === "object" ? body.card as Record<string, unknown> : null
      let vault: Record<string, unknown> | null = null
      if (card && card.account_token) {
        const settings = await getSettings()
        if (!settings.run_mid) return json({ error: "Payments aren't set up yet — please skip the card and we'll bill you after service starts." }, 400)
        const { token: runToken, mid, env } = await runAccessToken(settings)
        const res = await runApi(env, runToken, "charge", {
          method: "POST",
          body: {
            mid,
            amount: "0.00",
            account_token: String(card.account_token),
            expiration: String(card.expiration || ""),
            capture: "N",
            vault: "Y",
            cof: "C",
            cof_sched: "N",
            cof_perm: card.consent ? "Y" : "N",
            name: pmName,
            email,
            cvn: card.cvn ? String(card.cvn) : undefined,
            account_zip: bZip,
            currency: "USD",
          },
        })
        if (res.result && res.result !== "A") {
          return json({ error: `${res.resp_text || "Your card couldn't be verified."} — nothing was submitted; please fix the card or choose "bill me after service starts" and try again.`, card_declined: true })
        }
        vault = {
          run_vault_id: res.vault_id ?? null,
          run_vault_holder_id: res.vault_holder_id ?? null,
          run_card_brand: res.card_brand || res.card_type || null,
          run_card_last4: String(res.card_number || "").slice(-4) || null,
          run_card_exp: String(card.expiration) || null,
          run_card_zip: bZip,
          autopay_consent: !!card.consent,
          autopay_consented_at: card.consent ? new Date().toISOString() : null,
        }
      }

      // Consent evidence — the Approve tap IS the signature (same as public_signup).
      const ip = (req.headers.get("x-forwarded-for") || "").split(",")[0].trim()
      const nowIso = new Date().toISOString()
      const billAddr = `${bStreet}, ${bCity}, ${bState} ${bZip}`
      const displayName = company ? `${company} — ${pmName}` : pmName
      const schedCount = (s: string) => accepted.filter((r) => r.schedule === s).length
      const consentNote =
        `Property manager bulk signup agreement approved ${nowIso}${ip ? ` (IP ${ip})` : ""} — ` +
        `${accepted.length} service address${accepted.length === 1 ? "" : "es"} in one batch ` +
        `(1x/wk: ${schedCount("1x")}, 2x/wk: ${schedCount("2x")}, on-demand: ${schedCount("on_demand")}). ` +
        `Service days/routes to be confirmed by our team before the first visit. Form: ${form.name} (default/bulk).`
      const noteParts = [consentNote, `Billing address: ${billAddr}`]
      if (!vault) noteParts.push("No card on file — bill after service starts.")

      const inserted = await sbPost("customers", {
        name: displayName,
        email,
        phone,
        address: billAddr,
        status: "active",
        business_line: "waste",
        billing_type: "subscription",
        lead_source: "web_form",
        notes: noteParts.join("\n"),
        ...(vault || {}),
      })
      const custId = inserted?.[0]?.id
      if (!custId) return json({ error: "Signup could not be saved — please call us to start service." }, 500)

      // One needs_review property per accepted row — same queue the single
      // signup lands in (★ NEW badge until staff slot it onto a route).
      let created = 0
      for (const r of accepted) {
        const areaKey = guessAreaKey(r.city)
        const areaLabel = areaKey ? BULK_AREA_LABELS[areaKey] : null
        const price = r.schedule === "1x" ? form.pricing.one_pickup : r.schedule === "2x" ? form.pricing.two_pickup : null
        const rowNotes = [
          `Bulk upload row #${r.i + 1}.`,
          areaLabel ? `Service area (guessed from city): ${areaLabel} — confirm at placement.` : "Service area unknown — assign at placement.",
          r.schedule === "on_demand" ? "ON-DEMAND service." : null,
          r.residentName ? `Resident: ${r.residentName}${r.residentPhone ? ` (${r.residentPhone})` : ""}.` : null,
          r.notes ? `Service notes: ${r.notes}` : null,
        ].filter(Boolean).join(" ")
        try {
          const prop = await sbPost("properties", {
            customer_id: custId,
            name: `${displayName} — ${r.street}`,
            address: r.addr,
            service: "Trash",
            notes: rowNotes || null,
            price,
            pickup_days: [],
            pickup_frequency: r.schedule === "on_demand" ? "on_call" : "weekly",
            pickup_start_date: r.schedule === "on_demand" ? null : r.startDate,
            needs_review: true,
            business_line: "waste",
            paused: false,
          })
          if (prop?.[0]?.id) {
            created++
            r.problem = null // mark created via results below
            ;(r as any).property_id = prop[0].id
          } else {
            r.problem = "Could not be saved — our team will add it manually."
          }
        } catch (_e) {
          r.problem = "Could not be saved — our team will add it manually."
        }
      }

      const results = rows.map((r) => ({
        i: r.i,
        status: r.problem ? (/already has service/.test(r.problem) ? "duplicate" : "invalid") : "created",
        reason: r.problem,
        address: r.addr,
      }))
      const dupCount = results.filter((x) => x.status === "duplicate").length
      const badCount = results.filter((x) => x.status === "invalid").length

      const skipTxt = [dupCount ? `${dupCount} already existed` : "", badCount ? `${badCount} invalid` : ""].filter(Boolean).join(", ")
      const cardTxt = vault?.run_card_last4 ? ` Card on file ${String(vault.run_card_brand || "card").toUpperCase()} ••${vault.run_card_last4} (5th week free).` : " No card on file — bill after service starts."
      await textAdmins(
        `🌐 Bulk web signup: ${displayName} — ${created} of ${rawRows.length} addresses submitted${skipTxt ? ` (${skipTxt})` : ""}.` +
        `${cardTxt} Each property is in the awaiting-placement queue. — Trashy Randy`
      )

      return json({ ok: true, customer_id: custId, created, results, card_saved: !!vault })
    }

    return json({ error: "Unknown action." }, 400)
  } catch (e) {
    return json({ error: e instanceof Error ? e.message : String(e) }, 500)
  }
})
