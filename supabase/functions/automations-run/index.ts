// Automation runner — executes enabled rows from the `automations` table.
//
// Called by pg_cron each morning (service key bearer) or by the Automations
// tab's "Run now" (staff user token). Currently implements:
//   • outstanding_digest — texts staff a summary of unpaid invoices with days
//     overdue and last-contact date; staff reply to Trashy Randy to act.
//   • auto_invoice_reminders — up to 5 configurable reminders per open invoice
//     (trigger timing, sms/email/push channels, merge-field templates).
//   • lawn_invoice_weekly_lines — itemized per-visit lawn billing.
//   • new_request_alerts — backstop poll re-alerting un-notified portal requests.
//   • request_digest — Mondays: email staff every client request from the last
//     14 days (open + handled) so nothing sits unnoticed.
//   • autopay_charge_monthly — on the 1st, charge consenting clients' saved
//     cards for prior-month open invoices + 5th-week-free credit.
//   • chargeback_check — Run has no chargeback webhook, so this polls the
//     Reporting API and alerts staff about new disputes (deduped).
//
// Deploy with JWT verification OFF (custom auth below):
//   supabase functions deploy automations-run --no-verify-jwt

import "jsr:@supabase/functions-js/edge-runtime.d.ts"

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
}
const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!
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
  if (!r.ok) throw new Error(`POST ${path}: ${r.status} ${await r.text()}`)
  return await r.json()
}
async function sbDelete(path: string) {
  const r = await fetch(`${SUPABASE_URL}/rest/v1/${path}`, { method: "DELETE", headers: restHeaders })
  if (!r.ok) console.error(`DELETE ${path}: ${r.status} ${await r.text()}`)
}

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

const fmtMoney = (v: number) => `$${Number(v || 0).toFixed(2)}`
const fmtDay = (ts: string | null) => {
  if (!ts) return "never"
  try { return new Date(ts).toLocaleDateString("en-US", { month: "numeric", day: "numeric" }) } catch { return "?" }
}

// ---- outstanding_digest -----------------------------------------------------
async function runOutstandingDigest(): Promise<string> {
  const today = new Date()
  const invoices = await sbGet(
    `invoices?status=eq.sent&select=id,number,total,due_date,sent_at,customer_id&order=due_date.asc.nullslast&limit=50`,
  )
  if (!invoices.length) return "No outstanding invoices — no digest sent."

  const custIds = [...new Set(invoices.map((i: any) => i.customer_id).filter(Boolean))]
  const customers: Record<string, string> = {}
  if (custIds.length) {
    for (const c of await sbGet(`customers?id=in.(${custIds.join(",")})&select=id,name`)) customers[c.id] = c.name
  }

  // Last outbound contact per customer (invoice/reminder/manual texts).
  const lastContact: Record<string, string> = {}
  if (custIds.length) {
    const msgs = await sbGet(
      `sms_messages?direction=eq.out&customer_id=in.(${custIds.join(",")})&purpose=in.(invoice,reminder,manual)&select=customer_id,created_at&order=created_at.desc&limit=200`,
    )
    for (const m of msgs) if (m.customer_id && !lastContact[m.customer_id]) lastContact[m.customer_id] = m.created_at
  }

  const lines = invoices.slice(0, 10).map((inv: any, i: number) => {
    const name = customers[inv.customer_id] || "Unknown client"
    let overdue = ""
    if (inv.due_date) {
      const days = Math.floor((today.getTime() - new Date(inv.due_date).getTime()) / 86400000)
      overdue = days > 0 ? `, ${days}d overdue` : days === 0 ? ", due today" : `, due in ${-days}d`
    }
    return `${i + 1}) ${name} — ${inv.number} ${fmtMoney(inv.total)}${overdue}, last contact ${fmtDay(lastContact[inv.customer_id] || inv.sent_at)}`
  })
  const more = invoices.length > 10 ? `\n(+${invoices.length - 10} more in Invoicing)` : ""
  const totalOwed = invoices.reduce((s: number, i: any) => s + Number(i.total || 0), 0)
  const body =
    `Valet Waste morning digest — ${invoices.length} outstanding (${fmtMoney(totalOwed)}):\n` +
    lines.join("\n") + more +
    `\nReply with a name or number and I'll text them a payment link.`

  const n = await notifyStaff(body, "digest", "Morning digest — outstanding invoices")
  return `Digest of ${invoices.length} outstanding invoices: ${n.texted} texted, ${n.emailed} emailed (of ${n.total} staff).`
}

// ---- auto_invoice_reminders ---------------------------------------------------
// Up to 5 configurable reminders per open invoice; config lives on the
// automations row (kind 'auto_invoice_reminders').config.reminders — flat
// items { key, label, type: after_sent|before_due|after_due, days, sms, email,
// push, template }. Templates merge [customer name] / [invoice link] / etc.
// Each reminder fires at most once per invoice (invoice_reminder_sends unique
// key); when several are due the same day only the LAST (most escalated)
// sends, so a customer never gets two reminder messages in one day.
const PORTAL_ORIGIN = Deno.env.get("PORTAL_ORIGIN") || "https://valet-waste-crm.vercel.app"

function etToday(): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date())
}
function addDays(dateStr: string, days: number): string {
  const d = new Date(dateStr + "T12:00:00Z")
  d.setUTCDate(d.getUTCDate() + days)
  return d.toISOString().slice(0, 10)
}
const fmtNiceDay = (v: string | null | undefined) => {
  if (!v) return ""
  try { return new Date(String(v).length === 10 ? v + "T12:00:00Z" : v).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" }) } catch { return String(v) }
}
const escapeHtml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;")
function renderTemplate(tpl: string, f: Record<string, string>): string {
  let out = tpl
  for (const [k, v] of Object.entries(f)) out = out.split(`[${k}]`).join(v)
  return out
}

async function sendCustomerEmail(to: string, subject: string, text: string, payUrl: string, amount: string, company: string, meta: Record<string, unknown> = {}) {
  const key = Deno.env.get("SENDGRID_API_KEY")
  if (!key) throw new Error("SENDGRID_API_KEY is not configured.")
  const from = Deno.env.get("SENDGRID_FROM") || "valetwastefl@allsynccrm.com"
  const html =
    `<div style="font-family:system-ui,-apple-system,sans-serif;max-width:520px;margin:0 auto;padding:24px 16px;color:#1a2420">` +
    `<p style="font-size:15px;line-height:1.65;white-space:pre-wrap">${escapeHtml(text)}</p>` +
    `<a href="${payUrl}" style="display:inline-block;background:#1f7a4d;color:#fff;text-decoration:none;font-weight:700;font-size:15px;border-radius:9px;padding:12px 24px;margin:10px 0 6px">Pay ${escapeHtml(amount)} now</a>` +
    `<p style="font-size:12px;color:#7c8a82;line-height:1.6">Or paste this link into your browser:<br>${payUrl}</p>` +
    `<p style="font-size:12.5px;color:#7c8a82;margin-top:18px">— ${escapeHtml(company)}</p></div>`
  const r = await fetch("https://api.sendgrid.com/v3/mail/send", {
    method: "POST",
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      personalizations: [{ to: [{ email: to }] }],
      from: { email: from, name: company },
      subject,
      content: [{ type: "text/html", value: html }],
    }),
  })
  const base = { to_email: to, from_email: from, subject, body_text: text, body_html: html, purpose: "reminder", customer_id: meta.customer_id || null }
  if (!r.ok) {
    const msg = `SendGrid ${r.status}: ${await r.text()}`
    await logEmail({ ...base, status: "failed", error: msg.slice(0, 500) })
    throw new Error(msg)
  }
  await logEmail({ ...base, status: "sent" })
}

// Expo push to staff devices (profile-keyed rows on push_tokens — the mobile
// app registers these on staff sign-in). Surfaces per-device errors so run
// results / tests can show why a push didn't land.
async function sendStaffPush(title: string, body: string, url?: string): Promise<{ sent: number; errors: string[] }> {
  const tokens = await sbGet(`push_tokens?profile_id=not.is.null&select=token&limit=50`)
  let sent = 0
  const errors: string[] = []
  for (const t of tokens) {
    try {
      const r = await fetch("https://exp.host/--/api/v2/push/send", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ to: t.token, title, body, sound: "default", ...(url ? { data: { url } } : {}) }),
      })
      const d = await r.json().catch(() => ({} as any))
      const rec: any = Array.isArray(d?.data) ? d?.data?.[0] : d?.data // single-message pushes return an object, not an array
      if (r.ok && rec?.status === "ok") sent++
      else errors.push(String(rec?.message || rec?.details || d?.errors?.[0]?.code || `Expo ${r.status}`).slice(0, 140))
    } catch (e) {
      errors.push(String(e).slice(0, 140))
    }
  }
  return { sent, errors }
}

// Expo push to the customer's registered app tokens (customer-keyed rows on
// push_tokens; staff profile tokens are intentionally not used here). Checks
// the per-device status record (single-message pushes return an object, not
// an array) and prunes tokens Expo reports as uninstalled.
async function sendCustomerPush(customerId: string, title: string, body: string, url: string): Promise<number> {
  const tokens = await sbGet(`push_tokens?customer_id=eq.${customerId}&select=token&limit=20`)
  let sent = 0
  for (const t of tokens) {
    try {
      const r = await fetch("https://exp.host/--/api/v2/push/send", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ to: t.token, title, body, sound: "default", data: { url } }),
      })
      const d = await r.json().catch(() => ({} as any))
      const rec: any = Array.isArray(d?.data) ? d?.data?.[0] : d?.data
      if (r.ok && rec?.status === "ok") sent++
      else if (String(rec?.details?.error || "") === "DeviceNotRegistered") {
        await sbDelete(`push_tokens?token=eq.${encodeURIComponent(t.token)}`)
      }
    } catch (_e) { /* best effort per token */ }
  }
  return sent
}

async function runInvoiceReminders(auto: any): Promise<string> {
  const [smsGate, emailGate] = await Promise.all([notifEnabled("client_invoice_sms"), notifEnabled("client_invoice_email")])
  if (!smsGate && !emailGate) return "Invoice reminders are turned off in the Notifications tab."
  const rules: any[] = (auto?.config?.reminders || []).filter((r: any) =>
    ["after_sent", "before_due", "after_due"].includes(r?.type) && Number.isFinite(Number(r?.days)) && String(r?.template || "").trim())
  if (!rules.length) return "No reminders configured — nothing to run."

  const today = etToday()
  const invoices = await sbGet(`invoices?status=eq.sent&select=id,number,total,due_date,issue_date,sent_at,customer_id&order=due_date.asc.nullslast&limit=500`)
  if (!invoices.length) return "No open invoices — nothing to remind."

  const custIds = [...new Set(invoices.map((i: any) => i.customer_id).filter(Boolean))]
  const customers: Record<string, any> = {}
  for (const c of await sbGet(`customers?id=in.(${custIds.join(",")})&select=id,name,email,phone,contact_phone,portal_slug,notify_on_service,notify_sms,notify_push,notify_email`)) customers[c.id] = c
  const settings = (await sbGet(`app_settings?id=eq.1&select=company_name`))[0] || {}
  const company = settings.company_name || "Valet Waste FL"

  // Service date per invoice = earliest stop date among its line items
  // (per-stop billing), falling back to the issue date.
  const serviceDate: Record<string, string> = {}
  try {
    const lines = await sbGet(`invoice_line_items?invoice_id=in.(${invoices.map((i: any) => i.id).join(",")})&select=invoice_id,route_stops(routes(service_date))&limit=2000`)
    for (const l of lines) {
      const d = l?.route_stops?.routes?.service_date
      if (!d) continue
      if (!serviceDate[l.invoice_id] || d < serviceDate[l.invoice_id]) serviceDate[l.invoice_id] = d
    }
  } catch (_e) { /* embedding unavailable → fall back to issue dates */ }

  const already = new Set<string>()
  for (const s of await sbGet(`invoice_reminder_sends?invoice_id=in.(${invoices.map((i: any) => i.id).join(",")})&select=invoice_id,reminder_key&limit=5000`)) {
    already.add(`${s.invoice_id}:${s.reminder_key}`)
  }

  // Re-enable restart (config.restart_as_of, ISO date): invoices that were
  // already open when reminders were switched back on get their after_sent
  // cadence re-anchored so the first reminder lands restart_as_of + 2 days
  // (office staff may have re-sent some invoices by hand in the meantime) —
  // no same-day catch-up blast of every missed step, and the spacing between
  // rules is preserved. Invoices sent on/after restart_as_of follow the
  // normal rules from their own sent date.
  const restartAsOf = String(auto?.config?.restart_as_of || "").slice(0, 10)
  const firstRuleDays = Math.min(...rules.filter((r: any) => r.type === "after_sent").map((r: any) => Number(r.days)))

  let sent = 0, emailed = 0, texted = 0, pushed = 0, smsFellBack = 0, noContact = 0
  for (const inv of invoices) {
    const cust = customers[inv.customer_id]
    if (!cust || !cust.portal_slug) { noContact++; continue }
    const due = rules.filter((r, idx) => {
      if (already.has(`${inv.id}:${r.key || idx}`)) return false
      let base = r.type === "after_sent" ? String(inv.sent_at || "").slice(0, 10) : inv.due_date
      if (!base) return false
      if (restartAsOf && r.type === "after_sent" && base < restartAsOf && Number.isFinite(firstRuleDays)) {
        base = addDays(restartAsOf, 2 - firstRuleDays) // first restarted reminder = restart_as_of + 2 days
      }
      const offset = r.type === "before_due" ? -Number(r.days) : Number(r.days)
      return today >= addDays(base.slice(0, 10), offset)
    })
    if (!due.length) continue
    const r = due[due.length - 1] // most escalated stage only — one message/day
    const rKey = r.key || String(rules.indexOf(r))

    const amount = fmtMoney(inv.total)
    const payUrl = `${PORTAL_ORIGIN}/?portal=${encodeURIComponent(cust.portal_slug)}&pay_invoice=${inv.id}`
    const text = renderTemplate(String(r.template), {
      "customer name": cust.name || "there",
      "invoice number": inv.number || "",
      "amount": amount,
      "due date": fmtNiceDay(inv.due_date) || "—",
      "issue date": fmtNiceDay(inv.issue_date),
      "service date": fmtNiceDay(serviceDate[inv.id] || inv.issue_date),
      "invoice link": payUrl,
      "company name": company,
    }).trim()

    let e = 0, t = 0, p = 0
    // Client-managed channels (portal 🔔 card, mig 0058) gate each rule's
    // channels on top of the rule selection itself.
    const emailOn = !!r.email && !!cust.email && cust.notify_email !== false && emailGate
    if (emailOn) {
      try { await sendCustomerEmail(cust.email, `Reminder: invoice ${inv.number} — ${amount}`, text, payUrl, amount, company, { customer_id: cust.id, related_type: "invoice", related_id: String(inv.number || inv.id) }); e++ } catch (_err) { /* try other channels */ }
    }
    // Per-customer text opt-out ('No Service Notifications'): no reminder
    // TEXTS — the email channel (if the rule has one) still applies.
    // Point-of-contact number wins over the main phone (0055).
    const textTo = (cust.contact_phone || cust.phone || "").trim()
    if (r.sms && smsGate && textTo && cust.notify_on_service !== false && cust.notify_sms !== false) {
      try {
        const res = await fetch(`${SUPABASE_URL}/functions/v1/sms`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: "send", to: textTo, body: text, customerId: cust.id, purpose: "reminder", sentBy: company }),
        })
        const d = await res.json().catch(() => ({}))
        if (d?.ok) t++
        else if (!emailOn && cust.email) {
          // Texting is paused (or failed) and email wasn't selected — fall
          // back to email so the reminder still goes out (logged as paused
          // in sms_messages by the sms fn).
          try { await sendCustomerEmail(cust.email, `Reminder: invoice ${inv.number} — ${amount}`, text, payUrl, amount, company, { customer_id: cust.id, related_type: "invoice", related_id: String(inv.number || inv.id) }); e++; smsFellBack++ } catch (_err) { /* best effort */ }
        }
      } catch (_err) { /* best effort */ }
    }
    if (r.push && cust.notify_push !== false) {
      try { p = await sendCustomerPush(cust.id, company, text.slice(0, 180), payUrl) } catch (_err) { /* best effort */ }
    }
    if (e + t + p > 0) {
      sent++
      emailed += e
      texted += t
      pushed += p
      await sbPost("invoice_reminder_sends", { invoice_id: inv.id, reminder_key: rKey, channels: [e ? "email" : null, t ? "sms" : null, p ? "push" : null].filter(Boolean).join(","), detail: `${inv.number} → ${cust.name}` })
    }
  }

  const parts: string[] = []
  if (!sent) return `No reminders due today (${invoices.length} open invoices checked${noContact ? `, ${noContact} without portal contact` : ""}).`
  parts.push(`${sent} reminder${sent === 1 ? "" : "s"} sent`)
  const ch: string[] = []
  if (emailed) ch.push(`${emailed} emailed`)
  if (texted) ch.push(`${texted} texted`)
  if (pushed) ch.push(`${pushed} pushed`)
  if (smsFellBack) ch.push(`${smsFellBack} sms→email fallback`)
  return `${parts[0]} (${ch.join(", ")}) across ${invoices.length} open invoices.`
}

// ---- service_reminders ---------------------------------------------------------
// Day-before pickup reminder ("Your pickup at 123 Main St is tomorrow"). Push
// by default, optional email; runs on the 7:30 AM ET daily tick so it lands
// the morning before service day. Schedule logic mirrors
// src/lib/routesData.js scheduleHitsDate (pickup_days hold full lowercase
// weekday names); one-time day overrides (skip / move) are respected.
const WEEKDAYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"]

function scheduleHits(sched: { day_of_week: string; frequency: string; start_date: string | null }, dateStr: string): boolean {
  const date = new Date(dateStr + "T12:00:00Z")
  if (WEEKDAYS[date.getUTCDay()] !== sched.day_of_week) return false
  if (sched.start_date && new Date(sched.start_date + "T12:00:00Z") > date) return false
  const nth = Math.floor((date.getUTCDate() - 1) / 7) + 1
  switch (sched.frequency) {
    case "weekly": return true
    case "biweekly": {
      if (!sched.start_date) return true
      const weeks = Math.round((date.getTime() - new Date(sched.start_date + "T12:00:00Z").getTime()) / (7 * 86400000))
      return weeks % 2 === 0
    }
    case "monthly": return nth === 1
    case "1st_3rd": return nth === 1 || nth === 3
    case "2nd_4th": return nth === 2 || nth === 4
    default: return false // on_call etc. never auto-remind
  }
}

async function sendPlainCustomerEmail(to: string, subject: string, text: string, company: string, meta: Record<string, unknown> = {}) {
  const key = Deno.env.get("SENDGRID_API_KEY")
  if (!key) throw new Error("SENDGRID_API_KEY is not configured.")
  const from = Deno.env.get("SENDGRID_FROM") || "valetwastefl@allsynccrm.com"
  const html =
    `<div style="font-family:system-ui,-apple-system,sans-serif;max-width:520px;margin:0 auto;padding:24px 16px;color:#1a2420">` +
    `<p style="font-size:15px;line-height:1.65;white-space:pre-wrap">${escapeHtml(text)}</p>` +
    `<p style="font-size:12.5px;color:#7c8a82;margin-top:18px">— ${escapeHtml(company)}</p></div>`
  const r = await fetch("https://api.sendgrid.com/v3/mail/send", {
    method: "POST",
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
    body: JSON.stringify({ personalizations: [{ to: [{ email: to }] }], from: { email: from, name: company }, subject, content: [{ type: "text/html", value: html }] }),
  })
  const base = { to_email: to, from_email: from, subject, body_text: text, body_html: html, purpose: meta.purpose || "other", customer_id: meta.customer_id || null }
  if (!r.ok) {
    const msg = `SendGrid ${r.status}: ${await r.text()}`
    await logEmail({ ...base, status: "failed", error: msg.slice(0, 500) })
    throw new Error(msg)
  }
  await logEmail({ ...base, status: "sent" })
}

// Temporary pauses (mig 0088): a property paused with paused_until <= today
// auto-resumes on this tick — before the route build below runs, so a resumed
// address lands back on today's route if today is one of its pickup days.
// Runs at the top of every auto-build (the 7:30 AM ET daily tick) and via the
// `resume_due_pauses` one-shot action.
async function resumeDuePauses(): Promise<string> {
  const today = etToday()
  const due = await sbGet(`properties?paused=eq.true&paused_until=lte.${today}&select=id,paused_until&limit=500`)
  if (!due.length) return "No pauses due to resume."
  const ids = due.map((p: any) => p.id)
  for (let i = 0; i < ids.length; i += 100) {
    const chunk = ids.slice(i, i + 100).map((id: string) => enc(String(id))).join(",")
    await sbPatch(`properties?id=in.(${chunk})`, { paused: false, paused_until: null })
  }
  return `Resumed ${ids.length} address${ids.length === 1 ? "" : "es"} (temporary pause ended ${today}) — back on their pickup-day routes.`
}

// Auto-build the coming week's routes: for each of the next 8 days, for each
// route code that ran on the same weekday in the last 6 weeks, create the
// day's route if it doesn't exist yet and copy that source route's stops —
// the same thing staff do by hand with "Copy last <weekday>", minus paused
// properties and that day's skip overrides. Existing routes are NEVER
// touched, so anything built or edited manually stays exactly as-is and this
// is safe to run every morning. Since 2026-11-21 the copy also skips stops
// whose property isn't scheduled on the target date, so one-time pickups
// (one-off jobs, same-weekday-moved stops) never ride into next week; a
// service override for the target date still carries them. (Stops added
// after the copy — new clients, one-off pickups — are still a manual step;
// this only mirrors last week's RECURRING stops.)
async function runAutoBuildRoutes(): Promise<string> {
  const today = etToday()
  const horizon = addDays(today, 7)
  const lookback = addDays(today, -42)

  // Temporary pauses whose resume date has arrived come back first — before
  // any route copying — so they ride today if today is a pickup day.
  const resumed = await resumeDuePauses()

  // Source candidates (recent same-weekday routes) + what's already scheduled.
  const recent = await sbGet(
    `routes?service_date=gte.${lookback}&service_date=not.is.null&select=id,code,service_date&order=service_date.desc&limit=500`,
  )
  const upcoming = await sbGet(
    `routes?service_date=gte.${today}&service_date=lte.${horizon}&select=id,code,service_date&limit=500`,
  )
  const have = new Set(upcoming.map((r: any) => `${r.code}|${r.service_date}`))

  // Copied stops respect pauses and skip overrides for that date.
  const paused = new Set((await sbGet(`properties?paused=eq.true&select=id&limit=3000`)).map((p: any) => p.id))
  const skipByDate = new Map<string, Set<string>>()
  const extraByDate = new Map<string, Set<string>>()
  try {
    const ov = await sbGet(`property_day_overrides?skip_date=gte.${today}&skip_date=lte.${horizon}&select=property_id,skip_date&limit=3000`)
    for (const o of ov) {
      if (!skipByDate.has(o.skip_date)) skipByDate.set(o.skip_date, new Set())
      skipByDate.get(o.skip_date)!.add(o.property_id)
    }
    const ovx = await sbGet(`property_day_overrides?service_date=gte.${today}&service_date=lte.${horizon}&select=property_id,service_date&limit=3000`)
    for (const o of ovx) {
      if (!extraByDate.has(o.service_date)) extraByDate.set(o.service_date, new Set())
      extraByDate.get(o.service_date)!.add(o.property_id)
    }
  } catch (_e) { /* overrides table unavailable → plain copy */ }

  // Route defaults: the code's usual driver + business line.
  const defaults = new Map(
    (await sbGet(`route_defaults?select=code,driver_id,business_line&limit=100`)).map((d: any) => [d.code, d]),
  )

  const created: string[] = []
  let stopsAdded = 0
  for (let d = 0; d <= 7; d++) {
    const date = addDays(today, d)
    const dow = new Date(date + "T12:00:00Z").getUTCDay()
    const sameDow = (r: any) => new Date(r.service_date + "T12:00:00Z").getUTCDay() === dow
    const codes = [...new Set(recent.filter((r: any) => r.service_date < date && sameDow(r)).map((r: any) => r.code))]
    for (const code of codes) {
      if (have.has(`${code}|${date}`)) continue // already scheduled — never touch
      // Most recent same-weekday run of this code.
      const src = recent.find((r: any) => r.code === code && r.service_date < date && sameDow(r))
      if (!src) continue
      const stops = await sbGet(`route_stops?route_id=eq.${src.id}&select=property_id,service,time_window,lat,lng&order=seq.asc&limit=500`)
      if (!stops.length) continue
      const skips = skipByDate.get(date) || new Set<string>()
      const extras = extraByDate.get(date) || new Set<string>()
      // Only carry stops whose property is actually scheduled on the target
      // date (or has a service override for it) — one-time stops stay one day.
      const propIds = [...new Set(stops.map((s: any) => s.property_id).filter(Boolean))]
      const dueIds = new Set<string>()
      if (propIds.length) {
        const props = await sbGet(`properties?id=in.(${propIds.join(",")})&select=id,pickup_days,pickup_frequency,pickup_start_date&limit=500`)
        for (const p of props) {
          const days: string[] = Array.isArray(p.pickup_days) ? p.pickup_days : []
          if (days.some((d: string) => scheduleHits({ day_of_week: d, frequency: p.pickup_frequency || "weekly", start_date: p.pickup_start_date || null }, date))) dueIds.add(p.id)
        }
      }
      const rows = stops.filter((s: any) =>
        !paused.has(s.property_id) && !skips.has(s.property_id) &&
        (dueIds.has(s.property_id) || extras.has(s.property_id)))
      if (!rows.length) continue
      const def = defaults.get(code) || {}
      const route = await sbPost("routes", {
        code,
        name: `Route ${code}`,
        service_date: date,
        driver_id: def.driver_id || null,
        business_line: def.business_line || "waste",
      })
      await sbPost("route_stops", rows.map((s: any, i: number) => ({
        route_id: route[0].id,
        property_id: s.property_id,
        service: s.service || null,
        time_window: s.time_window || null,
        lat: s.lat ?? null,
        lng: s.lng ?? null,
        seq: i + 1,
      })))
      created.push(`${code} ${date.slice(5)}`)
      stopsAdded += rows.length
      have.add(`${code}|${date}`)
    }
  }

  if (created.length) {
    await notifyStaff(
      `🗓 Auto-built ${created.length} route${created.length === 1 ? "" : "s"} for the coming week (${stopsAdded} stops): ${created.join(", ")}. Adjust anything in Routes & Dispatch. — Trashy Randy`,
      "staff_alert",
      `Auto-built ${created.length} route${created.length === 1 ? "" : "s"} for the coming week`,
    )
  }
  return `${resumed} · ` + (created.length
    ? `Built ${created.length} route(s), ${stopsAdded} stops: ${created.join(", ")}.`
    : "Nothing to build — the coming week's routes already exist.")
}

async function runServiceReminders(auto: any): Promise<string> {
  if (!await notifEnabled("client_service_reminder")) return "Day-before pickup reminders are turned off in the Notifications tab."
  const today = etToday()
  const tomorrow = addDays(today, 1)
  const cfg = auto?.config || {}
  if (cfg.lastSentDate === tomorrow) return `Already sent for ${tomorrow} — skipping (manual re-run the same day is a no-op).`
  const pushOn = cfg.push !== false
  const emailOn = !!cfg.email

  const props = await sbGet(
    `properties?paused=is.false&select=id,address,name,service,customer_id,pickup_days,pickup_frequency,pickup_start_date&limit=2000`,
  )
  let overrides: any[] = []
  try {
    overrides = await sbGet(`property_day_overrides?select=property_id,skip_date,service_date&limit=3000`)
  } catch (_e) { /* overrides table empty/unavailable → schedules only */ }
  const skipTomorrow = new Set(overrides.filter((o: any) => o.skip_date === tomorrow).map((o: any) => o.property_id))
  const extraTomorrow = new Set(overrides.filter((o: any) => o.service_date === tomorrow).map((o: any) => o.property_id))

  const due = props.filter((p: any) =>
    p.customer_id && (extraTomorrow.has(p.id) ||
      (!skipTomorrow.has(p.id) && (p.pickup_days || []).some((d: string) =>
        scheduleHits({ day_of_week: d, frequency: p.pickup_frequency || "weekly", start_date: p.pickup_start_date || null }, tomorrow)))))
  if (!due.length) {
    await sbPatch(`automations?id=eq.${auto.id}`, { config: { ...cfg, lastSentDate: tomorrow }, updated_at: new Date().toISOString() })
    return `No pickups scheduled for ${fmtNiceDay(tomorrow)} — nothing sent.`
  }

  const custIds = [...new Set(due.map((p: any) => p.customer_id))]
  const customers: Record<string, any> = {}
  for (const c of await sbGet(`customers?id=in.(${custIds.join(",")})&select=id,name,email,portal_slug,notify_on_service,notify_sms,notify_push,notify_email`)) customers[c.id] = c
  const settings = (await sbGet(`app_settings?id=eq.1&select=company_name`))[0] || {}
  const company = settings.company_name || "Valet Waste FL"

  let pushed = 0, emailed = 0, noApp = 0, optedOut = 0
  for (const cid of custIds) {
    const cust = customers[cid]
    if (!cust) continue
    if (cust.notify_on_service === false) { optedOut++; continue }
    const mine = due.filter((p: any) => p.customer_id === cid)
    const addresses = mine.map((p: any) => p.address || p.name)
    const body = mine.length === 1
      ? `Your ${mine[0].service || "pickup"} at ${addresses[0]} is tomorrow, ${fmtNiceDay(tomorrow)}.`
      : `Your pickups tomorrow, ${fmtNiceDay(tomorrow)}: ${addresses.join(" · ")}.`
    const url = cust.portal_slug ? `${PORTAL_ORIGIN}/?portal=${encodeURIComponent(cust.portal_slug)}` : PORTAL_ORIGIN
    let sentAny = false
    if (pushOn && cust.notify_push !== false) {
      try { const n = await sendCustomerPush(cust.id, company, body, url); pushed += n; if (n) sentAny = true } catch (_e) { /* best effort */ }
    }
    if (emailOn && cust.email && cust.notify_email !== false) {
      try { await sendPlainCustomerEmail(cust.email, `Pickup tomorrow — ${company}`, body, company, { purpose: "service_reminder", customer_id: cust.id }); emailed++; sentAny = true } catch (_e) { /* best effort */ }
    }
    if (!sentAny) noApp++
  }
  await sbPatch(`automations?id=eq.${auto.id}`, { config: { ...cfg, lastSentDate: tomorrow }, updated_at: new Date().toISOString() })
  const ch: string[] = []
  if (pushed) ch.push(`${pushed} pushed`)
  if (emailed) ch.push(`${emailed} emailed`)
  if (noApp) ch.push(`${noApp} not reachable (no app token${emailOn ? "/email" : ""})`)
  if (optedOut) ch.push(`${optedOut} opted out`)
  return `${due.length} pickup${due.length === 1 ? "" : "s"} scheduled for ${fmtNiceDay(tomorrow)} across ${custIds.length} client${custIds.length === 1 ? "" : "s"}${ch.length ? ` — ${ch.join(", ")}` : ""}.`
}

// ---- lawn_invoice_weekly_lines ----------------------------------------------
// Lawns are billed monthly, itemized per visit: each completed lawn stop from
// yesterday becomes a line item on the client's current-month draft invoice.
async function runLawnInvoiceLines(): Promise<string> {
  const yesterday = new Date(Date.now() - 86400000).toISOString().slice(0, 10)
  const stops = await sbGet(
    `route_stops?check_out=not.is.null&select=id,property_id,routes!inner(service_date,business_line),properties(address,price,customer_id)&routes.business_line=eq.lawn&routes.service_date=eq.${yesterday}`,
  )
  if (!stops.length) return `No completed lawn stops on ${yesterday}.`
  const monthStart = yesterday.slice(0, 8) + "01"
  const wdays = ["Sun", "Mon", "Tues", "Wed", "Thurs", "Fri", "Sat"]
  let added = 0
  let skipped = 0
  for (const s of stops) {
    const p = s.properties
    if (!p?.customer_id || p.price == null) { skipped++; continue }
    // One line per stop, ever — the stop_id unique index (mig 0043) is the
    // double-billing guard shared with the drivers' check-in/out popup.
    const dup = await sbGet(`invoice_line_items?stop_id=eq.${s.id}&select=id&limit=1`)
    if (dup.length) { skipped++; continue }
    let inv = (await sbGet(
      `invoices?customer_id=eq.${p.customer_id}&status=eq.draft&created_at=gte.${monthStart}&select=id,subtotal,discount&order=created_at.desc&limit=1`,
    ))[0]
    if (!inv) inv = (await sbPost("invoices", { customer_id: p.customer_id, status: "draft", subtotal: 0, total: 0, discount: 0 }))[0]
    const d = new Date(String(s.routes?.service_date || yesterday) + "T12:00:00Z")
    const title = `Week ${Math.ceil(d.getUTCDate() / 7)} ${wdays[d.getUTCDay()]} Lawn Care`
    const desc = `Lawn care — ${p.address} — ${yesterday}`
    const last = await sbGet(`invoice_line_items?invoice_id=eq.${inv.id}&select=position&order=position.desc.nullslast&limit=1`)
    await sbPost("invoice_line_items", {
      invoice_id: inv.id, stop_id: s.id, title, description: desc, quantity: 1,
      unit_price: p.price, amount: p.price, position: ((last[0]?.position ?? -1) + 1),
    })
    const subtotal = Number(inv.subtotal || 0) + Number(p.price)
    await sbPatch(`invoices?id=eq.${inv.id}`, { subtotal, total: Math.max(0, subtotal - Number(inv.discount || 0)) })
    added++
  }
  return `Added ${added} lawn line item(s) for ${yesterday}${skipped ? `, skipped ${skipped}` : ""}.`
}

// ---- draft_invoice_monthend_reminder ----------------------------------------
// Per-stop billing (2026-08-26) means monthly draft invoices accumulate lines
// all month. On the last day of the month (Eastern), remind staff to review
// and send the open drafts — autopay charges them on the 1st, but only after
// they've been sent. Texts staff (via the paused-aware sms fn) and always
// records the summary in automations.last_result (visible in the app).
async function runDraftInvoiceReminder(): Promise<string> {
  const nowEt = new Date(new Date().toLocaleString("en-US", { timeZone: "America/New_York" }))
  const tomorrow = new Date(nowEt.getTime() + 86400000)
  if (tomorrow.getMonth() === nowEt.getMonth()) {
    return `Not month-end (ET is ${nowEt.toISOString().slice(0, 10)}) — nothing to do.`
  }
  const drafts = await sbGet(`invoices?status=eq.draft&select=id,number,total,customer_id&order=total.desc&limit=50`)
  if (!drafts.length) return "No open draft invoices — nothing to send."
  const custIds = [...new Set(drafts.map((i: any) => i.customer_id).filter(Boolean))]
  const names: Record<string, string> = {}
  for (const c of await sbGet(`customers?id=in.(${custIds.join(",")})&select=id,name`)) names[c.id] = c.name
  const totalDue = drafts.reduce((s: number, i: any) => s + Number(i.total || 0), 0)
  const body =
    `Heads up — ${drafts.length} draft invoice(s) totaling ${fmtMoney(totalDue)} are still unsent ` +
    `(top: ${names[drafts[0].customer_id] || "?"} ${drafts[0].number} ${fmtMoney(drafts[0].total)}). ` +
    `Autopay runs tomorrow and only charges SENT invoices — review and send today's drafts in Invoicing.`
  const n = await notifyStaff(body, "digest", "Month-end reminder — unsent draft invoices")
  return `Month-end reminder: ${drafts.length} draft invoice(s), ${fmtMoney(totalDue)} — ${n.texted} texted, ${n.emailed} emailed (of ${n.total} staff).`
}

// ---- autopay_charge_monthly -------------------------------------------------
// On the 1st (America/New_York) charge each consenting client's saved card for
// their open (sent) invoices issued before this month. Randy texts admins the
// results. (The 5th-week-free credit that used to run here was removed
// 2026-12-01 — flat invoices already exclude the 5th pickup week, and it
// credited every open invoice incl. one-time jobs; 38 bad credits, $1,854.50.)

// ---- Run Merchant (Run Payments) helpers ------------------------------------
// Replaces Stripe for the off-session autopay charge. The api_key (1h TTL) is
// minted from the long-lived refresh_token, cached in app_settings.
const RUN_HOSTS = {
  uat: "https://javelin-staging.runpayments.io",
  production: "https://javelin.runpayments.io",
}
function runHost(env?: string | null) {
  return RUN_HOSTS[(env === "uat" ? "uat" : "production") as keyof typeof RUN_HOSTS]
}
async function runAccessToken(): Promise<{ token: string; mid: string; env: string }> {
  const s = (await sbGet(`app_settings?id=eq.1&select=run_mid,run_refresh_token,run_api_key,run_api_key_expires_at,run_env`))[0] || {}
  const mid = s.run_mid || ""
  const env = s.run_env === "uat" ? "uat" : "production"
  if (!mid || !s.run_refresh_token) throw new Error("Run Merchant isn't configured.")
  const exp = s.run_api_key_expires_at ? new Date(s.run_api_key_expires_at as string).getTime() : 0
  if (s.run_api_key && exp - Date.now() > 5 * 60 * 1000) return { token: s.run_api_key as string, mid, env }
  const { token } = await runKeyRefresh(s)
  return { token, mid, env }
}

// Shared refresh: both shapes, plus the refresh-token-only shape (a stored
// api_key can be expired/purged at Run — 2026-08-26 — and that dead key must
// not block a still-valid refresh token). Persists successors via
// persistRunTokens (backup row on failure).
async function runKeyRefresh(s: Record<string, unknown>): Promise<{ token: string }> {
  const env = s.run_env === "uat" ? "uat" : "production"
  const rt = String(s.run_refresh_token || "")
  const attempts = s.run_api_key
    ? [{ bearer: String(s.run_api_key), token: rt }, { bearer: rt, token: String(s.run_api_key) }]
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
  if (!ok) throw new Error((d?.message as string) || (d?.error as string) || `Run Merchant key refresh failed: ${status}`)
  await persistRunTokens(d)
  return { token: d.api_key as string }
}

// Proactive keep-warm refresh (cron every 15 min, mig 0046): refreshes unless
// the key was rotated seconds ago — the lazy on-demand refresh can't recover
// once Run purges an expired key, which is what killed 2026-08-20/25/26
// (outages #1-3). NOTE: refresh only works with the still-live api_key in the
// body (shape2), so the threshold must guarantee a healthy margin across a
// missed tick — a <15-min threshold with 30-min ticks left a 16-min-remaining
// gap on 2026-08-26 (outage #4, same day) and the key died. Skip only when
// the key has >50 min left (i.e. basically just rotated); every successful
// tick rotation buys a full fresh hour and pushes the refresh token +30d.
async function runRunKeyKeepwarm(): Promise<string> {
  const s = (await sbGet(`app_settings?id=eq.1&select=run_mid,run_refresh_token,run_api_key,run_api_key_expires_at,run_env`))[0] || {}
  if (!s.run_mid || !s.run_refresh_token) return "Run Merchant isn't configured — skipped."
  const exp = s.run_api_key_expires_at ? new Date(s.run_api_key_expires_at as string).getTime() : 0
  const remaining = exp - Date.now()
  if (s.run_api_key && remaining > 50 * 60 * 1000) {
    return `Key still fresh (${Math.round(remaining / 60000)} min left) — no refresh needed.`
  }
  try {
    await runKeyRefresh(s)
    return "Run API key refreshed proactively."
  } catch (e) {
    // Only page admins when the key is actually dead or about to die — and at
    // most every 6h (shared run_creds_alerted_at marker with the portal fn).
    if (!s.run_api_key || remaining <= 0) {
      const a = (await sbGet(`app_settings?id=eq.1&select=run_creds_alerted_at`))[0] || {}
      const last = a.run_creds_alerted_at ? new Date(a.run_creds_alerted_at as string).getTime() : 0
      if (Date.now() - last > 6 * 3600000) {
        await sbPatch(`app_settings?id=eq.1`, { run_creds_alerted_at: new Date().toISOString() }).catch(() => {})
        await notifyStaff(
        `Run Payments credentials are DEAD — card saves and autopay charges are failing. ` +
        `Fix: Run Merchant portal → Settings → Developer API → Create, then give the new set to the CRM ` +
        `(Settings → Payments). Error: ${e instanceof Error ? e.message : String(e)}`,
        "autopay",
        "ACTION NEEDED: Run Payments credentials dead",
      ).catch(() => {})
      }
    }
    return `Refresh failed: ${e instanceof Error ? e.message : String(e)}`
  }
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
async function runCharge(env: string, token: string, body: Record<string, unknown>) {
  const r = await fetch(`${runHost(env)}/api/v1/charge`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  })
  const d = await r.json().catch(() => ({}))
  if (!r.ok) throw new Error(d?.message || d?.resp_text || `Run Merchant charge failed: ${r.status}`)
  return d
}

// How many times does weekday `dow` (0=Sun..6=Sat) occur in year-month `ym` (YYYY-MM)?
function weekdayCountInMonth(ym: string, dow: number): number {
  const [y, m] = ym.split("-").map(Number)
  let count = 0
  const days = new Date(y, m, 0).getDate()
  for (let d = 1; d <= days; d++) if (new Date(y, m - 1, d).getDay() === dow) count++
  return count
}
const DOW: Record<string, number> = { sun: 0, sunday: 0, mon: 1, monday: 1, tue: 2, tues: 2, tuesday: 2, wed: 3, wednesday: 3, thu: 4, thur: 4, thurs: 4, thursday: 4, fri: 5, friday: 5, sat: 6, saturday: 6 }

// ---- staff notifications with email fallback ---------------------------------
// Texts via the sms fn; while texting is PAUSED (RingCentral limit, 2026-08-26)
// — or when a staffer has no phone — the same message goes out by email via
// SendGrid instead (project-level secret, same one the payments fn uses).
async function sendStaffEmail(to: string, subject: string, body: string, meta: Record<string, unknown> = {}) {
  const key = Deno.env.get("SENDGRID_API_KEY")
  if (!key) throw new Error("SENDGRID_API_KEY is not configured.")
  const from = Deno.env.get("SENDGRID_FROM") || "valetwastefl@allsynccrm.com"
  const r = await fetch("https://api.sendgrid.com/v3/mail/send", {
    method: "POST",
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      personalizations: [{ to: [{ email: to }] }],
      from: { email: from, name: "Trashy Randy" },
      subject,
      content: [{ type: "text/plain", value: body }],
    }),
  })
  const base = { to_email: to, from_email: from, subject, body_text: body, purpose: meta.purpose || "staff_alert", sent_by: "Trashy Randy" }
  if (!r.ok) {
    const msg = `SendGrid ${r.status}: ${await r.text()}`
    await logEmail({ ...base, status: "failed", error: msg.slice(0, 500) })
    throw new Error(msg)
  }
  await logEmail({ ...base, status: "sent" })
}

async function notifyStaff(body: string, purpose: string, subject: string): Promise<{ texted: number; emailed: number; total: number }> {
  if (!await notifEnabled("team_automation_alerts")) return { texted: 0, emailed: 0, total: 0 }
  const staff = await sbGet(`profiles?select=full_name,phone,email,role&or=(phone.not.is.null,email.not.is.null)`)
  const recipients = staff.filter((s: any) => ["admin", "staff"].includes(s.role || ""))
  let texted = 0
  let emailed = 0
  for (const s of recipients) {
    let sentText = false
    if (s.phone) {
      try {
        const r = await fetch(`${SUPABASE_URL}/functions/v1/sms`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: "send", to: s.phone, body, purpose, sentBy: "Trashy Randy" }),
        })
        const d = await r.json().catch(() => ({}))
        if (d?.ok) { texted++; sentText = true }
      } catch (_e) { /* fall through to email */ }
    }
    if (!sentText && s.email) {
      try { await sendStaffEmail(s.email, subject, body); emailed++ } catch (_e) { /* best effort */ }
    }
  }
  return { texted, emailed, total: recipients.length }
}

async function textAdminsRandy(body: string) {
  await notifyStaff(body, "autopay", "Autopay results")
}

// ---- chargeback_check -------------------------------------------------------
// Run has NO chargeback webhook event (transaction webhooks cover
// entered/decline/refund/void only), so the only way to learn about disputes
// is to ask. This polls the Reporting API chargebacks endpoint (idempotent:
// deduped on run_webhook_events PK) and texts/emails staff about new ones.
const REPORTING_HOST = "https://apps.runpayments.io/ords/sprint"
let rptToken: { token: string; exp: number } | null = null
async function getReportingToken(): Promise<string> {
  const cid = Deno.env.get("RUN_REPORTING_CLIENT_ID")
  const sec = Deno.env.get("RUN_REPORTING_CLIENT_SECRET")
  if (!cid || !sec) return "" // not configured — poll silently skips
  if (rptToken && Date.now() < rptToken.exp) return rptToken.token
  const r = await fetch(`${REPORTING_HOST}/oauth/token`, {
    method: "POST",
    headers: { Authorization: `Basic ${btoa(`${cid}:${sec}`)}`, "Content-Type": "application/x-www-form-urlencoded" },
    body: "grant_type=client_credentials",
  })
  const d = await r.json().catch(() => ({}))
  if (!r.ok || !d.access_token) throw new Error(`Run Reporting auth failed: ${d.error || r.status}`)
  rptToken = { token: d.access_token, exp: Date.now() + (Number(d.expires_in) || 3600) * 1000 - 5 * 60000 }
  return rptToken.token
}

async function runChargebackCheck(): Promise<string> {
  const token = await getReportingToken()
  if (!token) return "Skipped — Run Reporting API not configured."
  const items: Array<Record<string, unknown>> = []
  let offset = 0
  for (;;) {
    const r = await fetch(`${REPORTING_HOST}/api/3p/v1/chargebacks?limit=1000&offset=${offset}`, { headers: { Authorization: `Bearer ${token}` } })
    if (!r.ok) throw new Error(`Run Reporting chargebacks: ${r.status} ${(await r.text()).slice(0, 200)}`)
    const d = await r.json()
    const batch = Array.isArray(d.items) ? d.items : []
    items.push(...batch)
    if (!d.hasMore || !batch.length) break
    offset += batch.length
  }
  let alerted = 0
  for (const cb of items) {
    const cbId = cb.id != null ? String(cb.id) : String(cb.case_number || "")
    if (!cbId) continue
    // Dedupe on run_webhook_events PK (webhook_id = cb-<id>) so replays and
    // re-runs never double-alert; the row doubles as an audit trail.
    const seen = await sbGet(`run_webhook_events?webhook_id=eq.${encodeURIComponent(`cb-${cbId}`)}&select=webhook_id&limit=1`).catch(() => [])
    if (seen && seen.length) continue
    await sbPost("run_webhook_events", {
      webhook_id: `cb-${cbId}`,
      event_type: "chargeback.alerted",
      trans_id: cb.case_number != null ? String(cb.case_number) : null,
      payload: cb,
    }).catch(() => { /* a racing duplicate — alert below is still fine */ })
    const amt = Number(cb.cback_amount || cb.trans_amount || 0)
    const card = cb.card_number ? ` card ··${String(cb.card_number).slice(-4)}` : ""
    const reason = cb.cback_reason ? ` — ${cb.cback_reason}` : ""
    const when = String(cb.cback_date || "").slice(0, 10) || "date n/a"
    await notifyStaff(
      `🚨 CHARGEBACK: $${amt.toFixed(2)}${card}${reason} (case ${cb.case_number || cbId} · ${when}) — Trashy Randy`,
      "payments",
      "Chargeback alert",
    )
    alerted++
  }
  return alerted ? `Alerted staff to ${alerted} new chargeback(s) (${items.length} on record).` : `No new chargebacks (${items.length} on record).`
}

async function runAutopayCharge(force = false): Promise<string> {
  const nyDate = new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date())
  if (nyDate.slice(8) !== "01" && !force) return `Skipped — autopay charges run on the 1st (today is ${nyDate}).`
  const monthStart = nyDate.slice(0, 8) + "01"

  const settings = (await sbGet(`app_settings?id=eq.1&select=run_mid`))[0] || {}
  if (!settings.run_mid) return "Skipped — Run Merchant isn't configured."

  const customers = await sbGet(
    `customers?autopay_consent=is.true&run_vault_id=not.is.null&select=id,name,run_vault_id,run_vault_holder_id,run_card_zip`,
  )
  if (!customers.length) return "No clients have autopay enabled."

  let charged = 0
  let credited = 0
  let failed = 0
  const failLines: string[] = []
  let totalCharged = 0

  for (const cust of customers) {
    const invoices = await sbGet(
      `invoices?customer_id=eq.${cust.id}&status=eq.sent&issue_date=lt.${monthStart}&select=id,number,subtotal,discount,total,issue_date&order=issue_date.asc&limit=12`,
    )
    if (!invoices.length) continue

    for (const inv of invoices) {
      try {
        // ---- 5th-week-free credit: REMOVED 2026-12-01 ----
        // The old logic credited one week of service per property onto EVERY
        // open invoice the customer had (any age, any type — including
        // one-time junk invoices), capped at the invoice total. Monthly
        // invoices are billed at a flat rate that already excludes the 5th
        // pickup week, so the credit double-dipped: 38 bad credits totaling
        // $1,854.50 on the Oct 1 / Nov 1 / Dec 1 runs, including invoices
        // zeroed to $0 and marked paid with nothing collected. Randy
        // (owner-confirmed): nobody is ever billed a 5th week, so no credit
        // may ever fire. If a future pricing model needs a recurring credit,
        // it must be scoped to the current month's subscription invoice only.
        const newTotal = Number(inv.total || 0)

        // ---- charge the saved card (off-session, merchant-initiated) ----
        const cents = Math.round(newTotal * 100)
        if (cents < 50) continue
        const { token, mid, env } = await runAccessToken()
        // Surcharge is on the MID: vault charges need the cardholder zip too,
        // or the gateway declines with "Surcharge Not Supported".
        const res = await runCharge(env, token, {
          mid,
          amount: cents,
          vault_id: cust.run_vault_id,
          vault_holder_id: cust.run_vault_holder_id || undefined,
          account_zip: cust.run_card_zip || undefined,
          capture: "Y",
          currency: "USD",
          cof: "M", // merchant-initiated
          cof_sched: "Y", // scheduled recurring
          invoice_id: String(inv.id),
          order_id: String(inv.id),
        })
        if (res.result === "A") {
          await sbPatch(`invoices?id=eq.${inv.id}`, {
            status: "paid", paid_at: new Date().toISOString(),
            run_paid_at: new Date().toISOString(), run_trans_id: String(res.trans_id),
            surcharge_amount: Number(res.fee_amount) || 0,
            payment_method: "card",
          })
          charged++
          totalCharged += newTotal
        } else {
          failed++
          failLines.push(`${cust.name} ${inv.number}: ${res.resp_text || res.result || "declined"}${cust.run_card_zip ? "" : " (no billing zip on file — re-save the card)"}`)
        }
      } catch (e) {
        failed++
        failLines.push(`${cust.name} ${inv.number}: ${e instanceof Error ? e.message : String(e)}`)
      }
    }
  }

  const summary =
    `Autopay run for ${nyDate}: charged ${charged} invoice(s) totalling ${fmtMoney(totalCharged)}` +
    `${credited ? `, applied ${credited} 5th-week-free credit(s)` : ""}` +
    `${failed ? `, ${failed} FAILED — ${failLines.slice(0, 5).join(" | ")}` : ""}.`
  if (charged || failed || credited) {
    await textAdminsRandy(`💳 ${summary}${failed ? " Failed cards need a manual follow-up." : ""} — Trashy Randy`)
  }
  return summary
}

// ---- scheduled_sends ---------------------------------------------------------
// Deliver queued invoice sends (sms/email/both) whose Eastern-time moment has
// arrived. Called every 5 minutes by the scheduled-invoice-sends cron.
async function runScheduledInvoiceSends(): Promise<string> {
  const [smsGate, emailGate] = await Promise.all([notifEnabled("client_invoice_sms"), notifEnabled("client_invoice_email")])
  const due = await sbGet(
    `invoice_scheduled_sends?status=eq.pending&send_at=lte.${new Date().toISOString()}&select=id,invoice_id,channel&order=send_at.asc&limit=20`,
  )
  if (!due.length) return "No scheduled sends due."

  const settings = (await sbGet(`app_settings?id=eq.1&select=company_name,sms_invoice_template`))[0] || {}
  const company = settings.company_name || "Valet Waste FL"
  const DEFAULT_TPL = "Hi {customerName}, invoice {invoiceNumber} for {total} is ready. Pay here: {payLink} — {companyName}"

  let sent = 0
  let skipped = 0
  let failed = 0
  for (const row of due) {
    try {
      const inv = (await sbGet(
        `invoices?id=eq.${row.invoice_id}&select=id,number,status,total,payment_url,customer_id,customers(name,phone,contact_phone,email,portal_slug)`,
      ))[0]
      if (!inv || inv.status === "paid" || inv.status === "void") {
        await sbPatch(`invoice_scheduled_sends?id=eq.${row.id}`, { status: "cancelled", last_error: `invoice ${inv ? inv.status : "deleted"} — nothing to send` })
        skipped++
        continue
      }
      const cust = inv.customers || {}
      const wantsSms = row.channel === "sms" || row.channel === "both"
      const wantsEmail = row.channel === "email" || row.channel === "both"

      // Mint the pay link on first send (payments fn also marks the invoice sent).
      let url = inv.payment_url
      if (!url) {
        const r = await fetch(`${SUPABASE_URL}/functions/v1/payments`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${SERVICE_KEY}` },
          body: JSON.stringify({ action: "payment_url", invoice_id: inv.id }),
        })
        const d = await r.json().catch(() => ({} as any))
        if (!d?.url) throw new Error(d?.error || "could not create payment link")
        url = d.url
      }

      let smsPaused = false
      let smsSent = false
      if (wantsSms && !smsGate) {
        // Invoice texts turned off globally (Notifications tab): behave like
        // a paused text — the email fallback below still applies.
        smsPaused = true
      }
      const textTo = (cust.contact_phone || cust.phone || "").trim() // POC number wins (0055)
      if (wantsSms && smsGate && textTo) {
        const tpl = settings.sms_invoice_template || DEFAULT_TPL
        const body = String(tpl).replace(/\{(\w+)\}/g, (m, k) => {
          const vars: Record<string, string> = {
            customerName: cust.name || "there",
            invoiceNumber: String(inv.number),
            total: "$" + Number(inv.total || 0).toFixed(2),
            payLink: url,
            companyName: company,
          }
          return vars[k] != null ? vars[k] : m
        })
        const r = await fetch(`${SUPABASE_URL}/functions/v1/sms`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${SERVICE_KEY}` },
          body: JSON.stringify({ action: "send", to: textTo, body, customerId: inv.customer_id, purpose: "invoice" }),
        })
        const d = await r.json().catch(() => ({}))
        if (d?.paused) {
          // Texting is globally paused (RingCentral limit): don't fail the send —
          // deliver by email instead when the customer has one.
          smsPaused = true
        } else if (!d?.ok) {
          throw new Error(d?.error || "SMS send failed")
        } else {
          smsSent = true
        }
      }

      if (smsPaused && row.channel === "sms" && !cust.email) {
        await sbPatch(`invoice_scheduled_sends?id=eq.${row.id}`, { status: "failed", last_error: "Texting paused (RingCentral limit) and this customer has no email on file" })
        failed++
        continue
      }
      if (!emailGate && (wantsEmail || smsPaused) && !(wantsSms && smsSent)) {
        // Invoice emails turned off globally (Notifications tab) and the SMS
        // leg didn't deliver either — fail with a clear note.
        const note = wantsSms && smsGate
          ? "Invoice emails are turned off in the Notifications tab"
          : "Invoice sends are turned off in the Notifications tab"
        await sbPatch(`invoice_scheduled_sends?id=eq.${row.id}`, { status: "failed", last_error: note })
        failed++
        continue
      }

      if (emailGate && (wantsEmail || smsPaused)) {
        const r = await fetch(`${SUPABASE_URL}/functions/v1/payments`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${SERVICE_KEY}` },
          body: JSON.stringify({ action: "email_invoice", invoice_id: inv.id }),
        })
        const d = await r.json().catch(() => ({} as any))
        if (!d?.ok) throw new Error(d?.error || "email send failed")
      }

      if (inv.status === "draft") await sbPatch(`invoices?id=eq.${inv.id}`, { status: "sent", sent_at: new Date().toISOString() })
      await sbPatch(`invoice_scheduled_sends?id=eq.${row.id}`, { status: "sent", sent_at: new Date().toISOString() })
      sent++
    } catch (e) {
      failed++
      await sbPatch(`invoice_scheduled_sends?id=eq.${row.id}`, { status: "failed", last_error: e instanceof Error ? e.message : String(e) })
    }
  }
  return `Scheduled sends: ${sent} delivered, ${skipped} skipped (paid/void), ${failed} failed.`
}

// ---- new request alerts --------------------------------------------------------
// Whenever a client submits a request in their portal, staff get an email +
// app push. The portal fn notifies instantly at submit time and stamps
// portal_requests.notified_at; this poll (every 5 min) is the backstop that
// retries anything un-notified (failed send, other insert paths). Texting is
// paused (RingCentral, 2026-08-26), so email + push carry these alerts.
const REQUEST_KIND_LABEL: Record<string, string> = {
  extra_pickup: "Extra pickup", junk_removal: "Junk removal", lawn_care: "Lawn care", billing: "Billing question", other: "Service request", new_property: "New property",
}

function requestAlertConfig(auto: any) {
  const c = auto?.config || {}
  const emails = Array.isArray(c.emails) ? c.emails.map((e: unknown) => String(e).trim()).filter(Boolean) : []
  return { emails, email: c.email !== false, push: c.push !== false }
}

async function sendNewRequestAlerts(
  cfg: { emails: string[]; email: boolean; push: boolean },
  subject: string,
  textBody: string,
  pushTitle: string,
  pushBody: string,
): Promise<{ emailed: number; pushed: number; pushErrors: string[] }> {
  let emailed = 0
  if (cfg.email) {
    for (const to of cfg.emails) {
      try { await sendStaffEmail(to, subject, textBody); emailed++ } catch (_e) { /* best effort per address */ }
    }
  }
  let pushed = 0
  let pushErrors: string[] = []
  if (cfg.push) {
    try {
      const r = await sendStaffPush(pushTitle, pushBody)
      pushed = r.sent
      pushErrors = r.errors
    } catch (_e) { /* no tokens / Expo down — email may still have gone out */ }
  }
  return { emailed, pushed, pushErrors }
}

async function runNewRequestAlerts(auto: any): Promise<string> {
  const cfg = requestAlertConfig(auto)
  // Recent un-notified requests only. The 90s grace window means rows the
  // portal fn just inserted (it notifies + stamps synchronously) are never
  // double-sent by this poll; rows older than 48h are abandoned.
  const cutoff = Date.now() - 48 * 3600 * 1000
  const grace = Date.now() - 90 * 1000
  const rows = (await sbGet(`portal_requests?notified_at=is.null&order=created_at.asc&limit=25&select=id,customer_id,kind,message,property_ids,created_at`))
    .filter((r: any) => { const t = new Date(r.created_at).getTime(); return t >= cutoff && t < grace })
  if (!rows.length) return "No new requests waiting."

  const custIds = [...new Set(rows.map((r: any) => r.customer_id))]
  const custs = await sbGet(`customers?id=in.(${custIds.join(",")})&select=id,name`)
  const nameOf: Record<string, string> = {}
  for (const c of custs) nameOf[c.id] = c.name || "A client"

  const propIds = [...new Set(rows.flatMap((r: any) => Array.isArray(r.property_ids) ? r.property_ids : []))]
  const addrOf: Record<string, string> = {}
  if (propIds.length) {
    const ps = await sbGet(`properties?id=in.(${propIds.join(",")})&select=id,address`)
    for (const p of ps) if (p.address) addrOf[p.id] = p.address
  }

  let alerted = 0
  let emailed = 0
  let pushed = 0
  const errs: string[] = []
  for (const r of rows) {
    const label = REQUEST_KIND_LABEL[r.kind] || "Service request"
    const name = nameOf[r.customer_id] || "A client"
    const addresses = (Array.isArray(r.property_ids) ? r.property_ids : []).map((id: string) => addrOf[id]).filter(Boolean).join("; ")
    const whenEt = new Date(r.created_at).toLocaleString("en-US", { timeZone: "America/New_York", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })
    const subject = `📥 New portal request — ${name} (${label})`
    const text = [
      `${name} just submitted a new request in their client portal.`,
      ``,
      `Type: ${label}`,
      addresses ? `Property: ${addresses}` : null,
      `When: ${whenEt} (Eastern)`,
      r.message ? `Message: "${r.message}"` : `Message: (none — just the request)`,
      ``,
      `It's waiting in the CRM under Clients → ${name} → Activity.`,
    ].filter((l) => l !== null).join("\n")
    const pushBody = `${name} — ${label}${addresses ? ` @ ${addresses.split(";")[0].trim()}` : ""}`
    const out = await sendNewRequestAlerts(cfg, subject, text, `📥 New portal request`, pushBody)
    if (out.emailed > 0 || out.pushed > 0) {
      alerted++
      emailed += out.emailed
      pushed += out.pushed
      await sbPatch(`portal_requests?id=eq.${r.id}`, { notified_at: new Date().toISOString() })
    } else if (out.pushErrors.length) errs.push(...out.pushErrors.slice(0, 2))
  }
  return `Alerted ${alerted} new request${alerted === 1 ? "" : "s"} (${emailed} emails, ${pushed} pushes).${errs.length ? ` Push errors: ${errs.join("; ")}` : ""}`
}

// Explicit user-initiated test (⚙️ modal / cron_token): exercises the same
// email + push senders with a clearly labeled TEST message. Touches no
// portal_requests rows.
async function runNewRequestAlertTest(auto: any | undefined): Promise<string> {
  const cfg = requestAlertConfig(auto)
  if (!cfg.emails.length) cfg.emails = ["david@allsynccrm.com", "valetwastefl@gmail.com"]
  const out = await sendNewRequestAlerts(
    cfg,
    `🔔 TEST — new request alerts are working`,
    `This is a test of the New request alerts automation.\n\nIf you got this email (and a push on your phone), staff alerts for client portal requests are live.\n\n— Trashy Randy`,
    `🔔 TEST — request alerts`,
    `New request alerts are working. No action needed.`,
  )
  if (!out.emailed && !out.pushed) return `TEST FAILED — nothing delivered.${out.pushErrors.length ? ` Push errors: ${out.pushErrors.join("; ")}` : " Check SENDGRID_API_KEY."}`
  return `TEST OK — ${out.emailed} email(s) to ${cfg.emails.join(", ")}, ${out.pushed} push(es).${out.pushErrors.length ? ` Push errors: ${out.pushErrors.join("; ")}` : ""}`
}

// ---- request digest ---------------------------------------------------------
// Emails staff a summary of every client portal request from the last N days
// (config.days, default 14) — client, type, message, open/handled — so nothing
// sits unnoticed. Suggested cadence: Mondays (delivered by the daily 7:30 tick,
// same pattern as autopay's 1st-of-month check); "Run now" / the
// send_request_digest action sends immediately any day.
async function runRequestDigest(auto: any, force = false): Promise<string> {
  const cfg = auto?.config || {}
  const emails = (Array.isArray(cfg.emails) ? cfg.emails : []).map((e: unknown) => String(e).trim()).filter(Boolean)
  const to = emails.length ? emails : ["david@allsynccrm.com", "valetwastefl@gmail.com"]
  const days = Number(cfg.days) > 0 ? Number(cfg.days) : 14

  const et = new Date(new Date().toLocaleString("en-US", { timeZone: "America/New_York" }))
  if (!force && et.getDay() !== 1) return `Not Monday (ET is ${et.toISOString().slice(0, 10)}) — digest skipped.`

  const since = new Date(Date.now() - days * 86400000).toISOString()
  const rows = await sbGet(
    `portal_requests?created_at=gte.${since}&order=created_at.desc&limit=100&select=id,customer_id,kind,message,status,created_at,resolved_at,resolved_by,notified_at,customers(name)`,
  )
  if (!rows.length) return `No client requests in the last ${days} days — nothing to send.`

  const openCount = rows.filter((r: any) => r.status !== "done").length
  const lines = rows.map((r: any, i: number) => {
    const label = REQUEST_KIND_LABEL[r.kind] || "Service request"
    const whenEt = new Date(r.created_at).toLocaleString("en-US", { timeZone: "America/New_York", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })
    const state = r.status === "done"
      ? `HANDLED${r.resolved_by ? ` by ${r.resolved_by}` : ""}${r.resolved_at ? ` (${new Date(r.resolved_at).toLocaleDateString("en-US", { month: "numeric", day: "numeric" })})` : ""}`
      : r.status === "scheduled" ? "STILL OPEN — scheduled" : "STILL OPEN"
    const msg = r.message ? `"${String(r.message).slice(0, 220)}"` : "(no message)"
    return `${i + 1}) ${r.customers?.name || "A client"} — ${label} — ${whenEt} ET\n   ${state}\n   ${msg}`
  })
  const subject = `📋 Client requests — last ${days} days (${openCount} open of ${rows.length})`
  const body =
    `Every client portal request from the last ${days} days:\n\n` +
    lines.join("\n\n") +
    `\n\n${openCount > 0 ? `${openCount} still need handling — close them on the Dashboard: open requests banner → Review.` : "All handled — nothing waiting. 🎉"}`

  let emailed = 0
  for (const addr of to) {
    try { await sendStaffEmail(addr, subject, body); emailed++ } catch (_e) { /* best effort per address */ }
  }
  if (!emailed) throw new Error("Digest delivery failed for every recipient (SendGrid).")
  return `Digest emailed to ${emailed} recipient(s): ${rows.length} request(s) in the last ${days} days, ${openCount} still open.`
}

// ---- HTTP entry -------------------------------------------------------------
// ---- workflow rules engine (the studio's execution half; mig 0073/0074) ----
// Poll-trigger matcher + step executor for automation_rules rows. Fired by
// the automations-workflows-5min cron (action:'workflows'). Exactly-once:
// every send claims a slot in the automation_sends ledger first; the unique
// index makes a claimed slot never re-send.
const WF_WS = "00000000-0000-0000-0000-000000000001"
const WF_LOOKBACK_MIN = 15 // event-style triggers: catch anything missed between ticks
const encWf = encodeURIComponent

async function wfCompany(): Promise<{ name: string; phone: string }> {
  const s = await sbGet(`app_settings?id=eq.1&select=company_name,company_phone`).catch(() => [] as any[])
  return { name: s?.[0]?.company_name || "Valet Waste FL", phone: s?.[0]?.company_phone || "" }
}
function wfFill(template: string, ctx: Record<string, string>): string {
  return String(template || "").replace(/\[([a-z0-9_]+)\]/g, (m, k) => (ctx[k] != null ? ctx[k] : m))
}
const wfMoney = (v: unknown) => "$" + Number(v || 0).toFixed(2)
const wfFirstName = (name: unknown) => (String(name || "").trim().split(/\s+/)[0] || "there")

// Claim a send slot. true = newly claimed (caller sends); false = already
// sent by an earlier tick. 409 = unique-index conflict.
async function wfClaim(ruleId: string, subjectType: string, subjectId: string | null, slot: string, channel: string, recipient: string): Promise<boolean> {
  const r = await fetch(`${SUPABASE_URL}/rest/v1/automation_sends`, {
    method: "POST",
    headers: { ...restHeaders, Prefer: "return=minimal" },
    body: JSON.stringify({ workspace_id: WF_WS, automation_key: `rule:${ruleId}`, subject_type: subjectType, subject_id: subjectId, slot, channel, recipient: recipient || "", status: "sent" }),
  })
  if (r.status === 201) return true
  if (r.status === 409) return false
  throw new Error(`automation_sends claim: ${r.status} ${(await r.text()).slice(0, 120)}`)
}

async function wfText(to: string, body: string, purpose: string) {
  const r = await fetch(`${SUPABASE_URL}/functions/v1/sms`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ action: "send", to, body, purpose, sentBy: "Trashy Randy" }),
  })
  const d = await r.json().catch(() => ({} as any))
  if (!d?.ok) throw new Error(d?.error || `sms ${r.status}`)
}

type WfSubject = {
  id: string | null            // uuid when the source row has one (invoices/quotes)
  type: string                 // 'invoice' | 'quote' | 'chargeback'
  slotSuffix: string           // repeatable events (declines) differentiate here
  ctx: Record<string, string>
  cust: Record<string, any> | null
  phone: string
  email: string
  label: string
}

const WF_CUST_SELECT = "customers(name,phone,contact_phone,email,portal_slug,notify_on_service,notify_sms,notify_email)"
const WF_INV_SELECT = `id,number,total,sent_at,created_at,paid_at,decline_note,declined_at,customer_id,${WF_CUST_SELECT}`
const WF_QUOTE_SELECT = `id,number,total,sent_at,responded_at,customer_id,${WF_CUST_SELECT}`

function wfInvoiceSubject(inv: any): WfSubject {
  const c = inv.customers || {}
  const payUrl = c.portal_slug ? `${PORTAL_ORIGIN}/?portal=${encWf(c.portal_slug)}&pay_invoice=${inv.id}` : PORTAL_ORIGIN
  return {
    id: String(inv.id), type: "invoice",
    slotSuffix: inv.declined_at ? `:${inv.declined_at}` : "",
    ctx: {
      customer_first_name: wfFirstName(c.name), customer_full_name: c.name || "there",
      customer_phone: c.contact_phone || c.phone || "",
      invoice_number: String(inv.number || ""), invoice_amount: wfMoney(inv.total),
      payment_link: payUrl, receipt_link: payUrl,
      decline_reason: inv.decline_note || "",
    },
    cust: c, phone: c.contact_phone || c.phone || "", email: c.email || "",
    label: `invoice #${inv.number} (${wfMoney(inv.total)})${c.name ? ` · ${c.name}` : ""}`,
  }
}
function wfQuoteSubject(q: any): WfSubject {
  const c = q.customers || {}
  const url = c.portal_slug ? `${PORTAL_ORIGIN}/?portal=${encWf(c.portal_slug)}&estimate=${q.id}` : PORTAL_ORIGIN
  return {
    id: String(q.id), type: "quote", slotSuffix: "",
    ctx: {
      customer_first_name: wfFirstName(c.name), customer_full_name: c.name || "there",
      customer_phone: c.contact_phone || c.phone || "",
      estimate_number: String(q.number || ""), estimate_amount: wfMoney(q.total), estimate_link: url,
    },
    cust: c, phone: c.contact_phone || c.phone || "", email: c.email || "",
    label: `estimate ${q.number} (${wfMoney(q.total)})${c.name ? ` · ${c.name}` : ""}`,
  }
}
function wfChargebackSubject(cb: any): WfSubject {
  const amt = Number(cb.cback_amount || cb.trans_amount || 0)
  const id = cb.id != null ? String(cb.id) : String(cb.case_number || "")
  const who = cb.customer_name || cb.name || ""
  return {
    id: null, type: "chargeback", slotSuffix: `:cb:${id}`,
    ctx: {
      customer_full_name: who, customer_first_name: wfFirstName(who),
      invoice_amount: wfMoney(amt),
      invoice_number: cb.invoice_id ? String(cb.invoice_id) : cb.order_id ? String(cb.order_id) : "",
      decline_reason: cb.cback_reason ? String(cb.cback_reason) : "",
    },
    cust: null,
    phone: cb.customer_phone ? String(cb.customer_phone) : "",
    email: cb.customer_email ? String(cb.customer_email) : "",
    label: `chargeback ${wfMoney(amt)} (case ${cb.case_number || id})${who ? ` · ${who}` : ""}`,
  }
}

async function wfChargebacks(): Promise<Array<Record<string, unknown>>> {
  const token = await getReportingToken()
  if (!token) return []
  const items: Array<Record<string, unknown>> = []
  let offset = 0
  for (;;) {
    const r = await fetch(`${REPORTING_HOST}/api/3p/v1/chargebacks?limit=1000&offset=${offset}`, { headers: { Authorization: `Bearer ${token}` } })
    if (!r.ok) throw new Error(`Run Reporting chargebacks: ${r.status}`)
    const d = await r.json()
    const batch = Array.isArray(d.items) ? d.items : []
    items.push(...batch)
    if (!d.hasMore || !batch.length) break
    offset += batch.length
  }
  return items
}

async function wfMatchSubjects(trigger: Record<string, any>): Promise<WfSubject[]> {
  const t = String(trigger.type || "")
  if (t === "invoice_unpaid_for") {
    const days = Number(trigger.days) || 7
    const cutoff = new Date(Date.now() - days * 86400000).toISOString()
    const rows = await sbGet(`invoices?status=eq.sent&select=${WF_INV_SELECT}&order=created_at.desc&limit=500`)
    return rows.filter((i: any) => String(i.sent_at || i.created_at || "") <= cutoff).map(wfInvoiceSubject)
  }
  if (t === "invoice_declined") {
    const rows = await sbGet(`invoices?decline_note=not.is.null&status=not.in.(paid,void)&select=${WF_INV_SELECT}&order=declined_at.desc&limit=200`)
    return rows.map(wfInvoiceSubject)
  }
  if (t === "payment_received") {
    const since = encWf(new Date(Date.now() - WF_LOOKBACK_MIN * 60000).toISOString())
    const rows = await sbGet(`invoices?status=eq.paid&paid_at=gte.${since}&select=${WF_INV_SELECT}&limit=200`)
    return rows.map(wfInvoiceSubject)
  }
  if (t === "estimate_sent") {
    const since = encWf(new Date(Date.now() - WF_LOOKBACK_MIN * 60000).toISOString())
    const rows = await sbGet(`quotes?status=eq.sent&sent_at=gte.${since}&select=${WF_QUOTE_SELECT}&limit=200`)
    return rows.map(wfQuoteSubject)
  }
  if (t === "estimate_accepted") {
    const since = encWf(new Date(Date.now() - WF_LOOKBACK_MIN * 60000).toISOString())
    const rows = await sbGet(`quotes?status=eq.approved&responded_at=gte.${since}&select=${WF_QUOTE_SELECT}&limit=200`)
    return rows.map(wfQuoteSubject)
  }
  if (t === "estimate_unanswered_for") {
    const days = Number(trigger.days) || 3
    const cutoff = encWf(new Date(Date.now() - days * 86400000).toISOString())
    const rows = await sbGet(`quotes?status=eq.sent&sent_at=lte.${cutoff}&responded_at=is.null&select=${WF_QUOTE_SELECT}&limit=200`)
    return rows.map(wfQuoteSubject)
  }
  if (t === "chargeback_detected") {
    return (await wfChargebacks()).map(wfChargebackSubject)
  }
  return []
}

function wfDefaultMessage(triggerType: string, sub: WfSubject): string {
  switch (triggerType) {
    case "invoice_declined": return `Card declined on ${sub.label} — ${sub.ctx.decline_reason || "declined"}. Follow up: ${sub.ctx.payment_link}`
    case "chargeback_detected": return `CHARGEBACK: ${sub.label}. Review in Run Merchant and the Payments tab.`
    case "payment_received": return `Payment received: ${sub.label}`
    case "invoice_unpaid_for": return `Invoice still unpaid: ${sub.label} — ${sub.ctx.payment_link}`
    case "estimate_sent": return `Estimate sent: ${sub.label} — ${sub.ctx.estimate_link}`
    case "estimate_accepted": return `Estimate accepted: ${sub.label}`
    case "estimate_unanswered_for": return `Estimate unanswered: ${sub.label} — ${sub.ctx.estimate_link}`
    default: return `Workflow fired: ${sub.label}`
  }
}

async function wfExecStep(rule: any, step: Record<string, any>, idx: number, sub: WfSubject, company: { name: string; phone: string }, triggerType: string): Promise<string> {
  const slot = `s${idx}${sub.slotSuffix}`
  const base = { ...sub.ctx, company_name: company.name, company_phone: company.phone }
  if (step.type === "text_customer") {
    if (!sub.phone) return "no-phone"
    if (sub.cust && (sub.cust.notify_on_service === false || sub.cust.notify_sms === false)) return "opted-out"
    if (!await wfClaim(rule.id, sub.type, sub.id, slot, "sms", sub.phone)) return "dup"
    await wfText(sub.phone, wfFill(String(step.message_template || ""), base) || wfDefaultMessage(triggerType, sub), `workflow:${rule.name}`)
    return "texted"
  }
  if (step.type === "email_customer") {
    if (!sub.email) return "no-email"
    if (sub.cust && sub.cust.notify_email === false) return "opted-out"
    if (!await wfClaim(rule.id, sub.type, sub.id, slot, "email", sub.email)) return "dup"
    await sendPlainCustomerEmail(sub.email, wfFill(String(step.subject || `${company.name} — an update on your service`), base),
      wfFill(String(step.body_template || ""), base) || wfDefaultMessage(triggerType, sub), company.name,
      { purpose: "workflow", customer_id: sub.cust?.id || null })
    return "emailed"
  }
  if (step.type === "notify_team" || step.type === "notify_members") {
    const ch = step.channels || {}
    const useText = ch.sms !== false // text on by default
    const useEmail = ch.email === true
    if (!useText && !useEmail) return "no-channel"
    const all = await sbGet(`profiles?select=id,full_name,phone,email,role&or=(phone.not.is.null,email.not.is.null)`)
    let who = all.filter((s: any) => ["admin", "staff"].includes(s.role || ""))
    if (step.type === "notify_team") who = who.filter((s: any) => s.role === "admin")
    else if (step.audience === "managers") who = who.filter((s: any) => s.role === "admin")
    else if (step.audience === "selected") who = who.filter((s: any) => (step.member_ids || []).map(String).includes(String(s.id)))
    if (!await wfClaim(rule.id, sub.type, sub.id, slot, "staff-notify", "")) return "dup"
    const body = wfFill(String(step.message_template || ""), base) || wfDefaultMessage(triggerType, sub)
    let sent = 0
    for (const s of who) {
      if (useText && s.phone) { try { await wfText(s.phone, `${body} — ${company.name}`, `workflow:${rule.name}`); sent++ } catch (_e) { /* best effort */ } }
      if (useEmail && s.email) { try { await sendStaffEmail(s.email, `Workflow: ${rule.name}`, body); sent++ } catch (_e) { /* best effort */ } }
    }
    return `notified-${sent}`
  }
  return "unknown-action"
}

async function runWorkflowRules(): Promise<string> {
  const rules = await sbGet(`automation_rules?enabled=eq.true&select=id,name,trigger,result,actions`).catch(() => [] as any[])
  if (!rules.length) return "No published workflows."
  const company = await wfCompany()
  const summary: string[] = []
  for (const rule of rules) {
    try {
      const subjects = await wfMatchSubjects(rule.trigger || {})
      const steps = [rule.result, ...(rule.actions || [])].filter(Boolean)
      let fired = 0
      for (const sub of subjects) {
        for (let i = 0; i < steps.length; i++) {
          const out = await wfExecStep(rule, steps[i], i, sub, company, String(rule.trigger?.type || ""))
          if (!["dup", "no-phone", "no-email", "opted-out", "no-channel"].includes(out)) fired++
        }
      }
      summary.push(`${rule.name}: ${subjects.length} subject(s), ${fired} send(s)`)
    } catch (e) {
      summary.push(`${rule.name}: error ${e instanceof Error ? e.message : String(e)}`)
    }
  }
  return summary.join(" · ") || "Nothing to do."
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS })
  const json = (b: unknown, status = 200) =>
    new Response(JSON.stringify(b), { status, headers: { ...CORS, "Content-Type": "application/json" } })

  // Auth: service key, the internal cron token, or a signed-in staff user.
  const token = (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "")
  if (token !== SERVICE_KEY) {
    const internal = await sbGet(`internal_secrets?id=eq.1&select=cron_token`).catch(() => [])
    const cronToken = internal?.[0]?.cron_token
    if (!(cronToken && token === cronToken)) {
      const ures = token
        ? await fetch(`${SUPABASE_URL}/auth/v1/user`, { headers: { apikey: SERVICE_KEY, Authorization: `Bearer ${token}` } })
        : null
      if (!ures || !ures.ok) return json({ error: "Sign in required." }, 401)
      const uid = (await ures.json())?.id
      const prof = uid ? await sbGet(`profiles?id=eq.${uid}&select=role`) : []
      if (!["admin", "staff"].includes(prof?.[0]?.role)) return json({ error: "Staff only." }, 403)
    }
  }

  let kindFilter: string | null = null
  let force = false
  let action: string | null = null
  try {
    const b = await req.json()
    action = b?.action ?? null
    kindFilter = b?.kind ?? null
    force = b?.force === true // only used by autopay for controlled testing
  } catch (_e) { /* run all */ }
  // ?kind= on the URL works when the body carries no kind — lets a one-shot
  // trigger run a SINGLE automation (e.g. the route builder) without
  // re-running the whole daily suite mid-day.
  if (!kindFilter) {
    try { kindFilter = new URL(req.url).searchParams.get("kind") } catch (_e) { /* keep null */ }
  }

  try {
    if (action === "scheduled_sends") {
      const result = await runScheduledInvoiceSends()
      return json({ ok: true, result })
    }
    if (action === "resume_due_pauses") {
      // One-shot: resume every temporary pause whose date has arrived.
      const result = await resumeDuePauses()
      return json({ ok: true, result })
    }
    if (action === "refresh_run_key") {
      const result = await runRunKeyKeepwarm()
      return json({ ok: true, result })
    }
    if (action === "test_new_request_alert") {
      const row = (await sbGet(`automations?kind=eq.new_request_alerts&select=id,kind,name,config`))[0]
      const result = await runNewRequestAlertTest(row)
      return json({ ok: true, result })
    }
    if (action === "send_request_digest") {
      // One-off digest right now, regardless of the row's status or the day.
      const row = (await sbGet(`automations?kind=eq.request_digest&select=id,kind,name,config`))[0]
      const result = await runRequestDigest(row || {}, true)
      return json({ ok: true, result })
    }
    if (action === "check_chargebacks") {
      // One-off chargeback poll right now (no automation row needed).
      const result = await runChargebackCheck()
      return json({ ok: true, result })
    }
    if (action === "workflows") {
      // Workflow studio engine — fired by the every-5-minute cron.
      const result = await runWorkflowRules()
      return json({ ok: true, result })
    }
    let autos = await sbGet(`automations?status=eq.enabled&select=id,kind,name,config`)
    if (kindFilter) autos = autos.filter((a: any) => a.kind === kindFilter)
    if (!autos.length) return json({ ok: true, ran: [], note: kindFilter ? `No enabled automation '${kindFilter}'.` : "No enabled automations." })

    const ran: Array<{ kind: string, result: string }> = []
    for (const a of autos) {
      // weekly_only automations (the Saturday-night route builder) run from
      // their dedicated cron trigger or the tab's "Run now" — never in the
      // daily morning suite.
      if (a.config?.weekly_only && !kindFilter) continue
      let result = "Unknown automation kind — nothing to run."
      try {
        if (a.kind === "outstanding_digest") result = await runOutstandingDigest()
        if (a.kind === "auto_invoice_reminders") result = await runInvoiceReminders(a)
        if (a.kind === "service_reminders") result = await runServiceReminders(a)
        if (a.kind === "lawn_invoice_weekly_lines") result = await runLawnInvoiceLines()
        if (a.kind === "draft_invoice_monthend_reminder") result = await runDraftInvoiceReminder()
        if (a.kind === "new_request_alerts") result = await runNewRequestAlerts(a)
        if (a.kind === "request_digest") result = await runRequestDigest(a, force && kindFilter === "request_digest")
        if (a.kind === "autopay_charge_monthly") result = await runAutopayCharge(force && kindFilter === "autopay_charge_monthly")
        if (a.kind === "auto_build_week_routes") result = await runAutoBuildRoutes()
        if (a.kind === "chargeback_check") result = await runChargebackCheck()
      } catch (e) {
        result = `Error: ${e instanceof Error ? e.message : String(e)}`
      }
      await sbPatch(`automations?id=eq.${a.id}`, { last_run_at: new Date().toISOString(), last_result: result, updated_at: new Date().toISOString() })
      ran.push({ kind: a.kind, result })
    }
    return json({ ok: true, ran })
  } catch (e) {
    return json({ error: e instanceof Error ? e.message : String(e) }, 500)
  }
})
