// Run Merchant webhook receiver — marks invoices paid when a transaction
// settles, and texts the team (Trashy Randy) when money moves: paid, declined,
// refunded. Closes the gap left by the old Stripe Flow A (which had no webhook
// and relied on staff manually clicking "Mark paid").
//
// Run Payments POSTs signed events here. Verify with the shared HMAC secret
// (X-Webhook-Signature-256: sha256=<hex>), dedupe on X-Idempotency-Key /
// metadata.webhook_id (Run retries up to 8 times over ~27h), and apply the
// event. Always return 200 so Run doesn't keep retrying.
//
// Register this URL with your Run Payments Integration Delivery Lead; they'll
// configure the endpoint and give you the signing secret (store it as the
// run_webhook_secret in app_settings, or set RUN_WEBHOOK_SECRET below).
//
// Deploy with --no-verify-jwt (Run calls this unauthenticated, but signed).

import "jsr:@supabase/functions-js/edge-runtime.d.ts"

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!
const restHeaders = { apikey: SERVICE_KEY, Authorization: `Bearer ${SERVICE_KEY}`, "Content-Type": "application/json" }

async function sbGet(path: string) {
  const r = await fetch(`${SUPABASE_URL}/rest/v1/${path}`, { headers: restHeaders })
  if (!r.ok) throw new Error(`GET ${path}: ${r.status}`)
  return await r.json()
}
async function sbPatch(path: string, body: unknown) {
  await fetch(`${SUPABASE_URL}/rest/v1/${path}`, { method: "PATCH", headers: restHeaders, body: JSON.stringify(body) })
}
async function sbInsert(path: string, body: unknown) {
  await fetch(`${SUPABASE_URL}/rest/v1/${path}`, {
    method: "POST",
    headers: { ...restHeaders, "Prefer": "return=representation" },
    body: JSON.stringify(body),
  })
}

// Permanent history line for a declined charge. The decline_* columns on the
// invoice are cleared the moment it gets paid — this activity_log row is the
// record that it was ever declined, and why. Best-effort: never let logging
// break the webhook.
async function logDecline(invoiceId: string, summary: string) {
  try {
    await sbInsert("activity_log", {
      type: "card_declined",
      actor: "System",
      summary,
      entity_type: "invoice",
      entity_id: invoiceId,
      meta: null,
    })
  } catch (_e) { /* logging is best-effort */ }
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

async function verifySig(raw: string, sigHeader: string, secret: string): Promise<boolean> {
  // Header format: "sha256=<hex>"
  const expected = sigHeader.replace(/^sha256=/i, "").trim()
  if (!expected) return false
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"])
  const mac = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(raw))
  const hex = [...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, "0")).join("")
  if (hex.length !== expected.length) return false
  let diff = 0
  for (let i = 0; i < hex.length; i++) diff |= hex.charCodeAt(i) ^ expected.charCodeAt(i)
  return diff === 0
}

// ---- SMS to admins (Trashy Randy) — best-effort, never blocks the webhook ---
async function textAdmins(body: string) {
  if (!await notifEnabled("team_payment_events")) return
  try {
    const staff = await sbGet(`profiles?select=full_name,phone,role&phone=not.is.null&role=eq.admin`)
    for (const s of staff) {
      try {
        const r = await fetch(`${SUPABASE_URL}/functions/v1/sms`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: "send", to: s.phone, body, purpose: "payments", sentBy: "Trashy Randy" }),
        })
        await r.json().catch(() => ({}))
      } catch (_e) { /* keep going */ }
    }
  } catch (_e) { /* SMS is best-effort */ }
}

// Invoice display info for texts: "INV-1024 · $1.00 · David Miller"
async function invoiceLabel(invoiceId: string): Promise<string> {
  try {
    const rows = await sbGet(
      `invoices?id=eq.${invoiceId}&select=number,total,customers(name)&limit=1`,
    )
    const inv = rows[0]
    if (!inv) return `invoice ${invoiceId}`
    const who = inv.customers?.name ? ` · ${inv.customers.name}` : ""
    return `invoice ${inv.number} · $${Number(inv.total || 0).toFixed(2)}${who}`
  } catch (_e) {
    return `invoice ${invoiceId}`
  }
}

// ---- decline decoding (compact form for SMS; full note lives on the invoice) ----
// Codes we can name confidently (TSYS/Genesis docs + codes seen on our account).
// Everything else shows the raw "text (code NNN)" — never an invented meaning.
const DECLINE_CODES: Record<string, string> = {
  "500": "bank declined with no specific reason",
  "505": "insufficient funds",
  "510": "CVN mismatch",
  "541": "expired card",
  "591": "issuer unavailable — retry later",
  "595": "surcharge not supported — check billing ZIP",
}
// Likely causes for a generic 500, in short-text form.
const GENERIC_500_SHORT =
  "likely: bank fraud block, card not open for recurring/online charges, card closed/not activated, ZIP on file mismatch, or a limit — customer should call the number on the back of the card"

function declineSummary(p: Record<string, unknown>): string {
  const code = p.response_code != null ? String(p.response_code) : ""
  const text = String(p.response_text || p.resp_text || "Declined")
  if (code === "500") return `${text} (code 500: ${DECLINE_CODES["500"]}; ${GENERIC_500_SHORT})`
  if (code && DECLINE_CODES[code]) return `${text} (code ${code}: ${DECLINE_CODES[code]})`
  return code ? `${text} (code ${code})` : text
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: { "Access-Control-Allow-Origin": "*" } })
  const ok = () => new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "Content-Type": "application/json" } })

  const raw = await req.text()
  let event: any
  try { event = JSON.parse(raw) } catch { return ok() } // swallow bad payloads

  // Signature check. Secret may be in app_settings or an env var.
  const sig = req.headers.get("X-Webhook-Signature-256") || req.headers.get("x-webhook-signature-256") || ""
  let secret = Deno.env.get("RUN_WEBHOOK_SECRET")
  if (!secret) {
    const s = (await sbGet(`app_settings?id=eq.1&select=run_webhook_secret`))[0] || {}
    secret = s.run_webhook_secret
  }
  if (secret) {
    if (!sig || !(await verifySig(raw, sig, secret))) return ok() // reject silently (200 to stop retries)
  }

  // Idempotency: dedupe on webhook_id (PK insert no-op on conflict).
  const webhookId = event?.metadata?.webhook_id || req.headers.get("X-Idempotency-Key") || event?.metadata?.idempotency_key || crypto.randomUUID()
  try {
    await sbInsert("run_webhook_events", {
      webhook_id: webhookId,
      event_type: event?.event_type || "unknown",
      trans_id: event?.payload?.trans_id || event?.trans_id || null,
      payload: JSON.parse(raw),
    })
  } catch (_e) {
    // PK conflict = already processed.
    return ok()
  }

  try {
    const type = event?.event_type || ""
    const p = event?.payload || {}
    const transId = p.trans_id || event?.trans_id
    // Run Merchant echoes back our invoice_id (we set it on the charge).
    const invoiceId = p.invoice_id || p.order_id || p.metadata?.invoice_id
    const result = p.result

    // Approvals can arrive as transaction.entered with result A, or as a
    // dedicated approval event. Declines/refunds update accordingly.
    if (type === "transaction.entered" && result === "A" && invoiceId) {
      const inv = (await sbGet(`invoices?id=eq.${invoiceId}&select=id,status,tip_amount`))[0]
      if (inv && inv.status !== "paid") {
        await sbPatch(`invoices?id=eq.${invoiceId}`, {
          status: "paid",
          paid_at: new Date().toISOString(),
          run_paid_at: new Date().toISOString(),
          run_trans_id: String(transId || ""),
          payment_method: "card",
          // It may have been declined earlier — payment resolves the follow-up.
          decline_code: null,
          decline_note: null,
          declined_at: null,
        })
        // Only text on the transition — dedupe/replays stay quiet. Tips ride
        // along so the team sees the full amount collected at a glance.
        const label = await invoiceLabel(String(invoiceId))
        const tip = Number(inv.tip_amount || 0)
        await textAdmins(`💵 PAID: ${label}${tip > 0 ? ` (+$${tip.toFixed(2)} tip 🎁)` : ""}${p.resp_text ? ` (${p.resp_text})` : ""} — Trashy Randy`)
      }
    } else if (type === "transaction.decline" && invoiceId) {
      // Declines don't change invoice status (it stays 'sent' for retry/manual),
      // but the team should know a payment attempt bounced — and why. Persist
      // the reason on the invoice too, so it survives reloads.
      try {
        await sbPatch(`invoices?id=eq.${invoiceId}`, {
          decline_code: p.response_code != null ? String(p.response_code) : null,
          decline_note: declineSummary(p),
          declined_at: new Date().toISOString(),
        })
      } catch (_e) { /* persistence is best-effort; the text still goes out */ }
      const label = await invoiceLabel(String(invoiceId))
      await logDecline(String(invoiceId), `Card declined — ${label} — ${declineSummary(p)}`)
      await textAdmins(`⚠️ Payment DECLINED for ${label} — ${declineSummary(p)} — Trashy Randy`)
    } else if ((type === "transaction.refund" || type === "transaction.partialrefund") && invoiceId) {
      // A full refund reopens the invoice; partial refunds leave it paid.
      // Record the audit columns too, so a refund issued from Run's dashboard
      // still shows up on our invoice (read-modify-write, best-effort).
      try {
        const inv = (await sbGet(`invoices?id=eq.${invoiceId}&select=total,surcharge_amount,refund_cents`))[0] || {}
        const chargedCents = Math.round(Number(inv.total || 0) * 100) + Math.round(Number(inv.surcharge_amount || 0) * 100)
        const eventCents = Math.round(Number(p.amount ?? p.ticket_amount ?? 0) * 100)
        if (type === "transaction.refund") {
          await sbPatch(`invoices?id=eq.${invoiceId}`, {
            status: "sent",
            paid_at: null,
            refund_cents: eventCents > 0 ? eventCents : chargedCents,
            refund_at: new Date().toISOString(),
            refund_by: "Run dashboard",
          })
        } else if (eventCents > 0) {
          await sbPatch(`invoices?id=eq.${invoiceId}`, {
            refund_cents: Number(inv.refund_cents || 0) + eventCents,
            refund_at: new Date().toISOString(),
            refund_by: "Run dashboard",
          })
        }
      } catch (_e) { /* columns may not exist yet — text below still goes out */ }
      const label = await invoiceLabel(String(invoiceId))
      await textAdmins(`↩️ ${type === "transaction.refund" ? "REFUND" : "PARTIAL REFUND"} issued for ${label} — invoice ${type === "transaction.refund" ? "reopened" : "stays paid"} — Trashy Randy`)
    }
  } catch (_e) {
    // Swallow — we still return 200 so Run stops retrying. Errors here are
    // recoverable via the Reporting API / manual review.
  }

  return ok()
})
