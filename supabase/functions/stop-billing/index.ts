// Per-stop invoice drafting — the billing side of the driver's check-in /
// check-out "Add to draft invoice?" popup (mig 0043).
//
//   action "draft_stop_line" { stopId, byName }
//
// Idempotent: invoice_line_items.stop_id has a unique index, so a stop can
// only ever land on one line item — check-in AND check-out popups can both
// say yes safely.
//
// CUTOFF: bills ONLY stops whose route date is on/after
// app_settings.stop_billing_from (YYYY-MM-DD). Unset → bills nobody. Added
// 2026-11-29 after discovering the auto-bill hook had never been wired into
// the mobile Routes completion flow (only MyDay, which drivers don't use) —
// November 2026 and earlier are hand-built in the CRM and must not receive
// auto-lines.
//
// 5TH-WEEK-FREE (owner decision 2026-12-02): a subscription pickup falling on
// the 5th occurrence of its weekday in a month is FREE — Randy's flat monthly
// price never includes a 5th pickup week. The line still drafts (photos and
// service history ride on it) but at $0 with "FREE (5th week)" in the title,
// exactly how a driver would read it off the calendar.
//
// Two shapes:
//  • ONE-TIME stop (route_stops.job_price / job_title set — junk removal etc.
//    added via Plan Routes): creates a fresh single-line draft invoice for the
//    stop's customer and schedules the invoice EMAIL to go out that evening
//    (~6pm America/New_York; if that's already past, ~30 min from now) via
//    invoice_scheduled_sends (0040). Staff can still edit/cancel in Invoices
//    before it fires.
//  • SUBSCRIPTION stop: appends one line ("Week 2 Fri Pick Up" — week-of-month
//    + weekday from routes.service_date) to the customer's current-month draft
//    invoice, at the property's per-pickup price — $0 when it's a 5th-week
//    occurrence. Same pattern the lawn cron uses.
//
// Deploy with JWT verification OFF (clients call with the anon key):
//   supabase functions deploy stop-billing --no-verify-jwt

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

const enc = encodeURIComponent

async function sbGet(path: string) {
  const r = await fetch(`${SUPABASE_URL}/rest/v1/${path}`, { headers: restHeaders })
  if (!r.ok) throw new Error(`GET ${path}: ${r.status} ${await r.text()}`)
  return await r.json()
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
  const r = await fetch(`${SUPABASE_URL}/rest/v1/${path}`, {
    method: "PATCH",
    headers: { ...restHeaders, Prefer: "return=representation" },
    body: JSON.stringify(body),
  })
  if (!r.ok) throw new Error(`PATCH ${path}: ${r.status} ${await r.text()}`)
  return await r.json()
}

const money = (v: number) => `$${Number(v || 0).toFixed(2)}`

const WDAYS = ["Sun", "Mon", "Tues", "Wed", "Thurs", "Fri", "Sat"]

// "Week 2 Fri Pick Up" — David's line-item format for subscription stops.
function subscriptionTitle(serviceDate: string): string {
  const d = new Date(serviceDate + "T12:00:00Z")
  const week = Math.ceil(d.getUTCDate() / 7)
  return `Week ${week} ${WDAYS[d.getUTCDay()]} Pick Up`
}

// 6pm America/New_York today (ET), or ~30 min from now if that already passed.
function tonightEastern(): string {
  const now = new Date()
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York", hour12: false,
    year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit",
  })
  const p: Record<string, string> = {}
  for (const { type, value } of fmt.formatToParts(now)) p[type] = value
  const h = Number(p.hour) % 24, m = Number(p.minute), s = Number(p.second)
  // "now" rendered as if ET were UTC, and the offset needed to get back to real UTC
  const asUtc = Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day), h, m, s)
  const offset = asUtc - now.getTime()
  const sixPmEt = asUtc - h * 3600000 - m * 60000 - s * 1000 + 18 * 3600000
  const target = sixPmEt - offset
  return new Date(target > now.getTime() ? target : now.getTime() + 30 * 60000).toISOString()
}

async function logActivity(summary: string, customerId: string | null, invoiceId: string, propertyId: string | null, byName?: string | null) {
  try {
    await sbPost("activity_log", {
      type: "stop_invoiced", actor: byName || "System", summary,
      entity_type: "invoice", entity_id: invoiceId,
      meta: { customer_id: customerId, property_id: propertyId },
    })
  } catch (_e) { /* best effort */ }
}

async function draftStopLine(stopId: string, byName?: string | null) {
  const stop = (await sbGet(
    `route_stops?id=eq.${enc(stopId)}&select=id,service,job_title,job_description,job_price,` +
      `routes(service_date,business_line),properties(id,address,service,price,customer_id)`,
  ))[0]
  if (!stop) return { ok: false, error: "stop_not_found" }
  const prop = stop.properties || {}
  if (!prop.customer_id) return { ok: false, error: "no_customer", detail: "This stop isn't tied to a customer." }

  // Billing cutoff (owner decision 2026-11-29): only bill stops whose route
  // date is on/after app_settings.stop_billing_from. The hand-built months
  // (November 2026 and earlier) must never receive auto-lines, and the
  // per-visit format needs owner sign-off before it bills anyone (December
  // has 5 Tue/Wed — per-visit lines would charge a 5th week the business
  // doesn't charge). Setting absent/blank → bill nobody (safe default).
  const from = String((await sbGet("app_settings?id=eq.1&select=stop_billing_from"))[0]?.stop_billing_from || "").slice(0, 10)
  if (!from) return { ok: true, skipped: "billing_disabled", detail: "Auto-billing is off until stop_billing_from is set in app_settings." }
  const stopDate = String(stop.routes?.service_date || "").slice(0, 10)
  if (!stopDate || stopDate < from) return { ok: true, skipped: "before_cutoff", detail: `Stop dated ${stopDate || "?"} is before the billing start date (${from}).` }

  // Idempotency guard — the unique index would reject anyway; check first for
  // a clean message.
  const dup = await sbGet(`invoice_line_items?stop_id=eq.${enc(stopId)}&select=id,invoice_id&limit=1`)
  if (dup.length) {
    const inv = (await sbGet(`invoices?id=eq.${dup[0].invoice_id}&select=number`))[0]
    return { ok: true, skipped: "already_invoiced", invoice: inv?.number }
  }

  const isOneTime = stop.job_price != null || stop.job_title != null
  let title: string, description: string, price: number

  if (isOneTime) {
    title = (stop.job_title || "").trim() || "One-time service"
    description = (stop.job_description || "").trim() || (prop.service || stop.service || "One-off pickup")
    price = Number(stop.job_price != null ? stop.job_price : prop.price)
    if (!(price > 0)) {
      return { ok: false, error: "no_price", detail: "This one-time stop has no price set — add one in Plan Routes, or bill it straight from the client's file (+ Invoice)." }
    }
  } else {
    const serviceDate = String(stop.routes?.service_date || new Date().toISOString().slice(0, 10))
    const d = new Date(serviceDate + "T12:00:00Z")
    const week = Math.ceil(d.getUTCDate() / 7)
    // 5th occurrence of the weekday in this month → free week (flat monthly
    // price never includes it). The line still drafts at $0 so the pickup is
    // documented and its photos stay attached.
    const isFifthWeek = week >= 5
    title = subscriptionTitle(serviceDate) + (isFifthWeek ? " — FREE (5th week)" : "")
    description = [prop.service || stop.service, prop.address].filter(Boolean).join(" — ") || "Service visit"
    if (isFifthWeek) description += " — 5th pickup week of the month: free with your monthly plan"
    price = isFifthWeek ? 0 : Number(prop.price)
    if (!isFifthWeek && !(price > 0)) {
      return { ok: false, error: "no_price", detail: "This property has no per-pickup price set — add one in Edit client → service address." }
    }
  }

  let invoice: Record<string, any>
  let applied = 0 // open-credit amount auto-applied (one-time branch, mig 0079)
  if (isOneTime) {
    // Fresh single-line draft, scheduled to email out this evening.
    invoice = (await sbPost("invoices", {
      customer_id: prop.customer_id, status: "draft", subtotal: price, total: price, discount: 0,
    }))[0]
  } else {
    // Append to the customer's current-month draft (lawn-cron pattern).
    const monthStart = new Date().toISOString().slice(0, 8) + "01"
    invoice = (await sbGet(
      `invoices?customer_id=eq.${prop.customer_id}&status=eq.draft&created_at=gte.${monthStart}` +
      `&select=id,number,subtotal,discount&order=created_at.desc&limit=1`,
    ))[0]
    if (!invoice) {
      invoice = (await sbPost("invoices", { customer_id: prop.customer_id, status: "draft", subtotal: 0, total: 0, discount: 0 }))[0]
    }
  }

  const last = await sbGet(`invoice_line_items?invoice_id=eq.${invoice.id}&select=position&order=position.desc.nullslast&limit=1`)
  await sbPost("invoice_line_items", {
    invoice_id: invoice.id, stop_id: stop.id,
    title, description, quantity: 1,
    unit_price: price, amount: price, position: ((last[0]?.position ?? -1) + 1),
  })

  if (isOneTime) {
    // Auto-apply any open credit (mig 0079) — the customer's portal promised
    // the credit lands on their next invoice. Apply oldest first, up to the
    // line total; a partial credit keeps its remainder open.
    const openCredits = await sbGet(
      `credits?customer_id=eq.${prop.customer_id}&status=eq.open&select=id,amount&order=created_at.asc`,
    )
    const now = new Date().toISOString()
    for (const c of openCredits) {
      const amt = Number(c.amount || 0)
      if (!(amt > 0) || applied >= price) continue
      const use = Math.min(amt, price - applied)
      applied += use
      if (use >= amt) {
        await sbPatch(`credits?id=eq.${c.id}`, { status: "applied", applied_invoice_id: invoice.id, applied_at: now })
      } else {
        await sbPatch(`credits?id=eq.${c.id}`, { amount: amt - use })
      }
    }
    if (applied > 0) {
      await sbPost("invoice_line_items", {
        invoice_id: invoice.id, stop_id: null,
        title: "Credit — applied from credit balance",
        description: "Open credit applied automatically to this one-time invoice",
        quantity: 1, unit_price: -applied, amount: -applied,
        position: ((last[0]?.position ?? -1) + 2),
      })
    }
    const newTotal = Math.max(0, price - applied)
    if (applied >= price) {
      // Credit covered the whole job — nothing to charge or email out.
      await sbPatch(`invoices?id=eq.${invoice.id}`, {
        subtotal: price, total: 0, status: "paid", paid_at: now,
        payment_note: `Covered in full by credit balance (${money(applied)}) — no charge.`,
      })
    } else {
      await sbPatch(`invoices?id=eq.${invoice.id}`, { subtotal: price, total: newTotal })
      await sbPost("invoice_scheduled_sends", {
        invoice_id: invoice.id, channel: "email", send_at: tonightEastern(), status: "pending",
      })
    }
  } else {
    const subtotal = Number(invoice.subtotal || 0) + price
    await sbPatch(`invoices?id=eq.${invoice.id}`, { subtotal, total: Math.max(0, subtotal - Number(invoice.discount || 0)) })
  }

  await logActivity(
    isOneTime
      ? `One-time job invoiced — ${title} (${money(price)}) on draft ${invoice.number}${applied ? `, ${money(applied)} credit applied` : ""}, ${applied >= price ? "covered in full by credit" : "email scheduled for tonight"}`
      : price === 0
        ? `${title} at ${prop.address || "property"} — 5th-week pickup drafted FREE on ${invoice.number} (flat monthly plan)`
        : `Invoiced ${title} at ${prop.address || "property"} — ${money(price)} added to draft ${invoice.number}`,
    prop.customer_id, invoice.id, prop.id, byName,
  )

  return {
    ok: true, added: true, one_time: isOneTime,
    invoice: invoice.number, title, price,
    credit_applied: isOneTime && applied > 0 ? applied : null,
    scheduled_email: isOneTime && applied < price ? "tonight" : null,
    by: byName || null,
  }
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS })
  const json = (b: unknown, status = 200) =>
    new Response(JSON.stringify(b), { status, headers: { ...CORS, "Content-Type": "application/json" } })
  try {
    const { action, stopId, byName } = await req.json()
    if (action !== "draft_stop_line") return json({ error: "Unknown action." }, 400)
    if (!stopId) return json({ error: "A 'stopId' is required." }, 400)
    return json(await draftStopLine(String(stopId), byName))
  } catch (e) {
    return json({ error: e instanceof Error ? e.message : String(e) })
  }
})
