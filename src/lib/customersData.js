// Data layer for customers + their pickup schedule + invoice schedule.
// Shared by the Clients view (form) and the AI assistant (edge function writes
// to the same tables, so realtime keeps everything in sync).
import { supabase } from './supabaseClient.js'
import { logActivity } from './activityData.js'
import { loadStopPhotos } from './photosData.js'
import { loadPropertyPhotos } from './propertyPhotosData.js'
import { normAddress } from './duplicateCheck.js'

function mapCustomer(row) {
  const pickup = (row.pickup_schedules || [])[0] || null
  const invoice = (row.invoice_schedules || [])[0] || null
  return {
    id: row.id,
    name: row.name,
    contactName: row.contact_name || '',
    contactPhone: row.contact_phone || '', // POC number: texts go here first when set
    email: row.email || '',
    phone: row.phone || '',
    address: row.address || '',
    status: row.status || 'active',
    notes: row.notes || '',
    // Arrival-text setting: true=always, false=never, null=auto (single-property only)
    notifyOnService: row.notify_on_service === undefined ? null : row.notify_on_service,
    portal_slug: row.portal_slug || null,
    business_line: row.business_line || 'waste',
    billingType: row.billing_type || 'subscription', // subscription | one_time
    leadSource: row.lead_source || null,
    autopay: {
      saved: !!row.run_vault_id,
      brand: row.run_card_brand || null,
      last4: row.run_card_last4 || null,
      zip: row.run_card_zip || null, // missing = surcharge-era gateway will decline card-on-file charges
    },
    tags: (row.customer_tags || []).map((ct) => ct.tag).filter(Boolean),
    createdAt: row.created_at,
    pickup: pickup
      ? { service: pickup.service || '', frequency: pickup.frequency, dayOfWeek: pickup.day_of_week || '' }
      : null,
    invoice: invoice
      ? { cadence: invoice.cadence, amount: invoice.amount }
      : null,
  }
}

export async function loadCustomers() {
  const { data, error } = await supabase
    .from('customers')
    .select('*, pickup_schedules(*), invoice_schedules(*), customer_tags(tag:tags(id,name,color))')
    .order('created_at', { ascending: false })
  if (error) throw error
  return (data || []).map(mapCustomer)
}

// Create a customer plus (optionally) a pickup schedule and invoice schedule.
export async function createClient(payload) {
  const { data: customer, error: cErr } = await supabase
    .from('customers')
    .insert({
      name: payload.name,
      contact_name: payload.contactName || null,
      contact_phone: payload.contactPhone || null,
      email: payload.email || null,
      phone: payload.phone || null,
      address: payload.address || null,
      status: payload.status || 'active',
      notes: payload.notes || null,
      business_line: payload.businessLine || 'waste',
      billing_type: payload.billingType || 'subscription',
      lead_source: payload.leadSource || null,
      notify_on_service: payload.notifyOnService ?? null,
    })
    .select('*')
    .single()
  if (cErr) throw cErr

  if (payload.pickup) {
    const { error } = await supabase.from('pickup_schedules').insert({
      customer_id: customer.id,
      service: payload.pickup.service || null,
      frequency: payload.pickup.frequency || 'weekly',
      day_of_week: payload.pickup.dayOfWeek || null,
      start_date: payload.pickup.startDate || null,
    })
    if (error) throw error
  }

  if (payload.invoice) {
    const { error } = await supabase.from('invoice_schedules').insert({
      customer_id: customer.id,
      cadence: payload.invoice.cadence || 'monthly',
      amount: payload.invoice.amount ?? null,
      next_invoice_date: payload.invoice.nextInvoiceDate || null,
    })
    if (error) throw error
  }
  logActivity({ type: 'client_created', summary: `Added client ${customer.name}`, entityType: 'customer', entityId: customer.id })
  return customer.id
}

// Update a customer's core fields plus its (single) pickup + invoice schedule.
export async function updateCustomer(id, payload) {
  const { error: cErr } = await supabase
    .from('customers')
    .update({
      name: payload.name,
      contact_name: payload.contactName || null,
      contact_phone: payload.contactPhone || null,
      email: payload.email || null,
      phone: payload.phone || null,
      address: payload.address || null,
      status: payload.status || 'active',
      notes: payload.notes || null,
      billing_type: payload.billingType || 'subscription',
      lead_source: payload.leadSource || null,
      notify_on_service: payload.notifyOnService ?? null,
    })
    .eq('id', id)
  if (cErr) throw cErr

  if (payload.pickup) {
    const { data: ex } = await supabase.from('pickup_schedules').select('id').eq('customer_id', id).limit(1)
    const fields = {
      service: payload.pickup.service || null,
      frequency: payload.pickup.frequency || 'weekly',
      day_of_week: payload.pickup.dayOfWeek || null,
    }
    if (ex && ex[0]) await supabase.from('pickup_schedules').update(fields).eq('id', ex[0].id)
    else await supabase.from('pickup_schedules').insert({ customer_id: id, ...fields })
  }

  if (payload.invoice) {
    const { data: ex } = await supabase.from('invoice_schedules').select('id').eq('customer_id', id).limit(1)
    const fields = { cadence: payload.invoice.cadence || 'monthly', amount: payload.invoice.amount ?? null }
    if (ex && ex[0]) await supabase.from('invoice_schedules').update(fields).eq('id', ex[0].id)
    else await supabase.from('invoice_schedules').insert({ customer_id: id, ...fields })
  }
  logActivity({ type: 'client_updated', summary: `Updated client ${payload.name}`, entityType: 'customer', entityId: id })
}

// Properties (service locations) belonging to a customer.
export async function loadProperties(customerId) {
  const { data, error } = await supabase
    .from('properties')
    .select('id, code, name, address, service, notes, price, tech_pay, lat, lng, pickup_days, pickup_frequency, pickup_start_date, needs_review, paused, created_by, created_at')
    .eq('customer_id', customerId)
    .order('created_at', { ascending: true })
  if (error) throw error
  return data || []
}

// Add one property (service address) to a customer. lat/lng stay null so the
// geocode-pending pass fills them in afterward.
// opts.notify (default true) fires the staff alert (SMS to admins + staff
// email/push via the notify-new-property edge function). The request-triage
// approval flow passes { notify: false } — that path already alerted staff
// when the client submitted the request.
export async function addProperty(customerId, fields, opts = {}) {
  // Duplicate guard (same client, normalized match): mirrors the DB trigger
  // from migration 0066 so staff get a friendly message instead of a raw
  // database error. Cross-client adds stay possible here by design — the
  // trigger only blocks same-client copies — for the rare legitimate case.
  const norm = normAddress(fields.address || '')
  if (norm) {
    const { data: dup } = await supabase
      .from('properties')
      .select('id, address')
      .eq('customer_id', customerId)
      .eq('norm_address', norm)
      .limit(1)
    if (dup && dup.length) throw new Error(`This client already has "${dup[0].address}" — edit that address instead of adding it again.`)
  }
  const { data, error } = await supabase
    .from('properties')
    .insert({
      customer_id: customerId,
      code: fields.code || null,
      name: fields.name || fields.address,
      address: fields.address,
      service: fields.service || null,
      notes: fields.notes || null,
      price: fields.price ?? null,
      tech_pay: fields.tech_pay ?? null,
      pickup_days: fields.pickup_days || [],
      pickup_frequency: fields.pickup_frequency || 'weekly',
      pickup_start_date: fields.pickup_start_date || null,
    })
    .select('id')
    .single()
  if (error) throw error
  logActivity({ type: 'property_added', summary: `Added address ${fields.address}`, entityType: 'property', entityId: data.id })
  if (opts.notify !== false) {
    supabase.functions.invoke('notify-new-property', { body: { propertyId: data.id } })
      .then(({ error: nErr }) => { if (nErr) console.warn('notify-new-property failed', nErr) })
      .catch((nErr) => console.warn('notify-new-property failed', nErr))
  }
  return data.id
}

// Field activity for one client across ALL their properties: on-my-way,
// clock-ins, completions, and job photos — each event carries the address.
export async function loadClientFieldActivity(customerId, limit = 300) {
  const { data, error } = await supabase
    .from('route_stops')
    .select('id, check_in, check_out, on_my_way_at, properties!inner(customer_id, address), routes(code, service_date), stop_photos(id, created_at)')
    .eq('properties.customer_id', customerId)
    .order('id', { ascending: false })
    .limit(limit)
  if (error) throw error
  const events = []
  for (const s of data || []) {
    const address = s.properties?.address || ''
    const route = s.routes?.code || null
    if (s.on_my_way_at) events.push({ id: `${s.id}-omw`, ts: s.on_my_way_at, type: 'On my way', icon: '🚐', address, route })
    if (s.check_in) events.push({ id: `${s.id}-in`, ts: s.check_in, type: 'Clocked in', icon: '⏱', address, route })
    if (s.check_out) events.push({ id: `${s.id}-out`, ts: s.check_out, type: 'Completed', icon: '✓', address, route })
    for (const p of s.stop_photos || []) events.push({ id: `${s.id}-ph-${p.id}`, ts: p.created_at, type: 'Photo added', icon: '📷', address, route })
  }
  events.sort((a, b) => new Date(b.ts) - new Date(a.ts))
  return events
}

// Portal requests this client submitted from their client portal, newest
// first. Each request is a single message (no reply thread).
export async function loadClientPortalRequests(customerId) {
  const { data, error } = await supabase
    .from('portal_requests')
    .select('id, kind, message, status, created_at, photos')
    .eq('customer_id', customerId)
    .order('created_at', { ascending: false })
  if (error) throw error
  const KINDS = { extra_pickup: 'Extra pickup', junk_removal: 'Junk removal', lawn_care: 'Lawn care', billing: 'Billing', other: 'Other', new_property: 'New property' }
  return (data || []).map((r) => ({
    id: `pr-${r.id}`,
    ts: r.created_at,
    type: 'Portal request',
    icon: '✉',
    kindLabel: KINDS[r.kind] || r.kind,
    message: r.message || '',
    status: r.status,
    photoCount: (r.photos || []).length,
  }))
}

// --- Per-client notes log (running history, newest first). Separate from the
// single customers.notes summary field. ---
export async function loadClientNotes(customerId) {
  const { data, error } = await supabase
    .from('client_notes')
    .select('id, body, author_name, created_at')
    .eq('customer_id', customerId)
    .order('created_at', { ascending: false })
  if (error) throw error
  return data || []
}

export async function addClientNote(customerId, body) {
  const { data: u } = await supabase.auth.getUser()
  const author = u?.user
  const { data, error } = await supabase
    .from('client_notes')
    .insert({
      customer_id: customerId,
      author_id: author?.id ?? null,
      author_name: author?.user_metadata?.full_name || author?.email || 'Staff',
      body,
    })
    .select('id, body, author_name, created_at')
    .single()
  if (error) throw error
  logActivity({ type: 'client_note_added', summary: 'Added a client note', entityType: 'customer', entityId: customerId })
  return data
}

export async function deleteClientNote(id) {
  const { error } = await supabase.from('client_notes').delete().eq('id', id)
  if (error) throw error
}

// Email the client a portal invite: one-time login link (7-day expiry) plus
// the save-a-card pitch (autopay + 5th week free). Staff JWT required.
export async function sendPortalInvite(customerId) {
  const { data, error } = await supabase.functions.invoke('portal', {
    body: { action: 'admin_invite', customer_id: customerId },
  })
  if (error) {
    let msg = error.message || String(error)
    try { const j = await error.context?.json?.(); if (j?.error) msg = j.error } catch (e) { /* keep msg */ }
    throw new Error(msg)
  }
  if (data?.error) throw new Error(data.error)
  return data
}

// Lightweight index for client search: customer_id → all its property
// addresses (lowercased, space-joined) so the Clients list can match on them.
export async function loadPropertyAddressIndex() {
  const { data, error } = await supabase.from('properties').select('customer_id, address')
  if (error) throw error
  const idx = {}
  for (const r of data || []) {
    if (!r.customer_id || !r.address) continue
    idx[r.customer_id] = (idx[r.customer_id] ? idx[r.customer_id] + ' ' : '') + r.address.toLowerCase()
  }
  return idx
}

// Per-property address rows (raw + DB-normalized) for the Add-client duplicate
// check — norm_address comes from the same normalizer the duplicate-address
// banner uses, so "123 Main Street" and "123 Main St" compare equal.
export async function loadPropertyMatchIndex() {
  const { data, error } = await supabase.from('properties').select('customer_id, address, norm_address')
  if (error) throw error
  return (data || []).filter((r) => r.customer_id && r.address)
    .map((r) => ({ customerId: r.customer_id, address: r.address, normAddress: r.norm_address || '' }))
}

// Duplicate-address detection (normalized match across ALL clients).
export async function findDuplicateProperties() {
  const { data, error } = await supabase.rpc('find_duplicate_properties')
  if (error) throw error
  return data || []
}
export async function countDuplicateProperties() {
  const { data, error } = await supabase.rpc('count_duplicate_properties')
  if (error) throw error
  return data || 0
}

// Merge duplicate copies into the kept property: unions pickup days onto it,
// flags it needs_review, and deletes the other copies.
export async function mergeProperties(keepId, removeIds) {
  const { data, error } = await supabase.rpc('merge_properties', { keep_id: keepId, remove_ids: removeIds })
  if (error) throw error
  return data
}

// Full rows for the copies in one duplicate group (the RPC returns a trimmed set).
export async function loadPropertiesByIds(ids) {
  if (!ids || !ids.length) return []
  const { data, error } = await supabase
    .from('properties')
    .select('id, code, name, address, service, notes, price, tech_pay, pickup_days, pickup_frequency, pickup_start_date, needs_review, paused, customer_id, created_by, created_at')
    .in('id', ids)
  if (error) throw error
  return data || []
}

// How many service addresses each of these clients has (used to warn when a
// merge would leave a client with nothing to service).
export async function countPropertiesByCustomer(customerIds) {
  const ids = (customerIds || []).filter(Boolean)
  if (!ids.length) return {}
  const { data, error } = await supabase.from('properties').select('customer_id').in('customer_id', ids)
  if (error) throw error
  const out = {}
  for (const id of ids) out[id] = 0
  for (const r of data || []) out[r.customer_id] = (out[r.customer_id] || 0) + 1
  return out
}

// PARTIAL client update — only the fields passed. (updateCustomer writes the
// whole record from the edit form, which would blank anything left out.)
const CUSTOMER_COLS = {
  name: 'name', contactName: 'contact_name', email: 'email', phone: 'phone', contactPhone: 'contact_phone',
  address: 'address', status: 'status', notes: 'notes',
  billingType: 'billing_type', notifyOnService: 'notify_on_service',
}
export async function patchCustomer(id, patch) {
  const fields = {}
  for (const [camel, col] of Object.entries(CUSTOMER_COLS)) {
    if (patch[camel] !== undefined) fields[col] = patch[camel]
    else if (patch[col] !== undefined) fields[col] = patch[col]
  }
  if (!Object.keys(fields).length) return
  const { error } = await supabase.from('customers').update(fields).eq('id', id)
  if (error) throw error
  logActivity({ type: 'client_updated', summary: `Updated client (${Object.keys(fields).join(', ')})`, entityType: 'customer', entityId: id })
}

// One duplicate-address cleanup, applied in the order that survives the merge:
//   1. merge_properties  — repoints route stops off the losing copies, deletes them
//   2. property patch    — the fields the owner chose to carry over (incl. the final
//                          pickup days, and needs_review:false since they just reviewed it)
//   3. client patch      — contact details carried onto the surviving client
//   4. optional deletes  — clients the merge left with no addresses at all
export async function mergeDuplicateGroup({ keepId, removeIds, propertyPatch, customerId, customerPatch, deleteCustomers }) {
  const removed = (removeIds || []).filter((id) => id && id !== keepId)
  const res = removed.length ? await mergeProperties(keepId, removed) : null
  if (propertyPatch && Object.keys(propertyPatch).length) await updateProperty(keepId, propertyPatch)
  if (customerId && customerPatch && Object.keys(customerPatch).length) await patchCustomer(customerId, customerPatch)
  for (const c of deleteCustomers || []) {
    if (!c || !c.id || c.id === customerId) continue
    await deleteClient(c.id, c.name)
  }
  logActivity({ type: 'property_merged', summary: `Merged ${removed.length + 1} copies of an address into one`, entityType: 'property', entityId: keepId })
  return res
}
export async function deleteProperty(id) {
  const { data, error } = await supabase.rpc('delete_property', { p_id: id })
  if (error) throw error
  return data
}

// Per-address audit trail: every activity_log entry tied to this property —
// who added it (Laura / Matt / Trashy Randy / ...), edits, skips, photos.
export async function loadPropertyLog(propertyId, limit = 100) {
  const { data, error } = await supabase
    .from('activity_log')
    .select('id, type, actor, summary, created_at')
    .eq('entity_type', 'property')
    .eq('entity_id', propertyId)
    .order('created_at', { ascending: false })
    .limit(limit)
  if (error) throw error
  return data || []
}

// Recent service visits (check-ins/outs) for one property, newest first.
// Pulled from route_stops where a driver actually checked in.
export async function loadPropertyVisits(propertyId, limit = 20) {
  const { data, error } = await supabase
    .from('route_stops')
    .select('id, check_in, check_out, status')
    .eq('property_id', propertyId)
    .not('check_in', 'is', null)
    .order('check_in', { ascending: false })
    .limit(limit)
  if (error) throw error
  return data || []
}

// Full service archive for one property: every check-in (with the stop photos
// taken that day), every skip (with its reason), every property photo
// (with its note), and the audit trail (who added/edited the address)
// — merged into one newest-first timeline the Clients view can
// search by date range or free text.
export async function loadPropertyArchive(propertyId) {
  const { data: stops, error } = await supabase
    .from('route_stops')
    .select('id, check_in, check_out, status, skip_reason, skipped_by, skipped_at, checkin_note')
    .eq('property_id', propertyId)
    .or('check_in.not.is.null,skipped_at.not.is.null')
  if (error) throw error
  const [photoMap, propPhotos, logRows] = await Promise.all([
    loadStopPhotos((stops || []).map((s) => s.id)),
    loadPropertyPhotos(propertyId),
    loadPropertyLog(propertyId, 200),
  ])

  const entries = []
  for (const s of stops || []) {
    if (s.check_in) {
      entries.push({
        key: `stop-${s.id}`,
        kind: 'visit',
        at: s.check_in,
        checkIn: s.check_in,
        checkOut: s.check_out,
        note: s.checkin_note || '',
        photos: photoMap[s.id] || [],
      })
    } else if (s.skipped_at) {
      entries.push({
        key: `skip-${s.id}`,
        kind: 'skip',
        at: s.skipped_at,
        note: s.skip_reason || '',
        by: s.skipped_by || '',
        photos: photoMap[s.id] || [],
      })
    }
  }
  for (const ph of propPhotos) {
    entries.push({
      key: `photo-${ph.id}`,
      kind: 'photo',
      at: `${ph.takenOn || (ph.createdAt || '').slice(0, 10)}T12:00:00`,
      note: ph.note || '',
      url: ph.url,
      photo: ph, // full property_photos row (id/takenOn/note) so the UI can edit or delete it
    })
  }
  for (const r of logRows || []) {
    entries.push({
      key: `log-${r.id}`,
      kind: 'log',
      at: r.created_at,
      note: r.summary || '',
      by: r.actor || '',
    })
  }
  entries.sort((a, b) => new Date(b.at) - new Date(a.at))
  return entries
}

// Update a property. Editing the address clears its coordinates and resets the
// geocode-attempt counter so it gets re-geocoded on the next pass.
// Manually set a property's map coordinates (pin-drop) — for addresses the
// geocoders can't resolve. Does NOT touch the address text or reset the
// geocode counters; this is the authoritative position from here on.
export async function savePin(id, lat, lng) {
  const { error } = await supabase
    .from('properties')
    .update({ lat, lng })
    .eq('id', id)
  if (error) throw error
  logActivity({ type: 'property_pin_set', summary: `Map pin set manually (${Number(lat).toFixed(5)}, ${Number(lng).toFixed(5)})`, entityType: 'property', entityId: id })
}

export async function updateProperty(id, patch) {
  const fields = {}
  for (const k of ['code', 'name', 'address', 'service', 'notes', 'price', 'tech_pay', 'pickup_days', 'pickup_frequency', 'needs_review', 'paused', 'paused_until']) {
    if (patch[k] !== undefined) fields[k] = patch[k]
  }
  if (patch.pickup_start_date !== undefined) fields.pickup_start_date = patch.pickup_start_date || null
  if (patch.address !== undefined) { fields.lat = null; fields.lng = null; fields.geocode_attempts = 0 }
  const { error } = await supabase.from('properties').update(fields).eq('id', id)
  if (error) throw error
  // Per-address audit trail (best-effort): what changed, by whom.
  const changed = Object.keys(fields).filter((k) => !['lat', 'lng', 'geocode_attempts'].includes(k))
  if (changed.length) {
    logActivity({ type: 'property_updated', summary: `Updated address (${changed.join(', ')})`, entityType: 'property', entityId: id })
  }
}

// Link / unlink a managed tag to a customer.
export async function attachTag(customerId, tagId) {
  const { error } = await supabase
    .from('customer_tags')
    .upsert({ customer_id: customerId, tag_id: tagId })
  if (error) throw error
}
export async function detachTag(customerId, tagId) {
  const { error } = await supabase
    .from('customer_tags')
    .delete()
    .eq('customer_id', customerId)
    .eq('tag_id', tagId)
  if (error) throw error
}

// Delete a customer (schedules cascade via FK on delete cascade).
export async function deleteClient(id, name) {
  const { error } = await supabase.from('customers').delete().eq('id', id)
  if (error) throw error
  logActivity({ type: 'client_deleted', summary: `Deleted client ${name || ''}`.trim(), entityType: 'customer' })
}

// Live updates whenever any customer / schedule row changes (form or AI).
export function subscribeCustomers(cb) {
  const channel = supabase
    .channel('customers-live')
    .on('postgres_changes', { event: '*', schema: 'public', table: 'customers' }, cb)
    .on('postgres_changes', { event: '*', schema: 'public', table: 'pickup_schedules' }, cb)
    .on('postgres_changes', { event: '*', schema: 'public', table: 'invoice_schedules' }, cb)
    .on('postgres_changes', { event: '*', schema: 'public', table: 'customer_tags' }, cb)
    .on('postgres_changes', { event: '*', schema: 'public', table: 'tags' }, cb)
    .on('postgres_changes', { event: '*', schema: 'public', table: 'properties' }, cb)
    .subscribe()
  return () => supabase.removeChannel(channel)
}

// ---- Pauses (temporary + permanent) ----------------------------------------
// Pausing from the client record must behave exactly like the dispatch-ai
// pause: flip the flag AND pull the address's pending (never checked-in) stops
// off every already-built route for today forward — otherwise the address
// rides today's route until tomorrow's rebuild. Resuming clears the flag and
// any resume date; the address rejoins route builds on its pickup days.

const localToday = () => {
  const d = new Date()
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

async function pullPendingStopsFor(propId) {
  const today = localToday()
  const { data: routes, error: rErr } = await supabase
    .from('routes').select('id').gte('service_date', today)
  if (rErr) throw rErr
  if (!routes?.length) return 0
  let pulled = 0
  for (const r of routes) {
    const { data: stops, error: sErr } = await supabase
      .from('route_stops').select('id')
      .eq('route_id', r.id).eq('property_id', propId)
      .eq('status', 'pending').is('check_in', null)
    if (sErr) throw sErr
    if (stops?.length) {
      const { error: dErr } = await supabase.from('route_stops').delete().in('id', stops.map((s) => s.id))
      if (dErr) throw dErr
      pulled += stops.length
    }
  }
  return pulled
}

// Pause an address. until: 'YYYY-MM-DD' = temporary (auto-resumes that morning
// on the daily tick), null/undefined = permanent. Returns stops pulled.
export async function pauseProperty(id, { until = null } = {}) {
  const { error } = await supabase.from('properties')
    .update({ paused: true, paused_until: until || null }).eq('id', id)
  if (error) throw error
  const pulled = await pullPendingStopsFor(id)
  logActivity({
    type: 'property_updated',
    summary: until
      ? `Address paused until ${until} (${pulled} stop${pulled === 1 ? '' : 's'} pulled off routes)`
      : `Address paused permanently (${pulled} stop${pulled === 1 ? '' : 's'} pulled off routes)`,
    entityType: 'property', entityId: id,
  })
  return pulled
}

export async function resumeProperty(id) {
  const { error } = await supabase.from('properties')
    .update({ paused: false, paused_until: null }).eq('id', id)
  if (error) throw error
  logActivity({ type: 'property_updated', summary: 'Address resumed — back on route builds for its pickup days', entityType: 'property', entityId: id })
}

// ---- Extra contact points (phones / emails) --------------------------------
export async function loadContacts(customerId) {
  const { data, error } = await supabase
    .from('customer_contacts').select('*')
    .eq('customer_id', customerId).order('created_at', { ascending: true })
  if (error) throw error
  return data || []
}

export async function addContact(customerId, { kind, value, notify = true, label = null }) {
  const clean = String(value || '').trim()
  if (!['phone', 'email'].includes(kind)) throw new Error('Contact must be a phone or an email.')
  if (kind === 'phone' && clean.replace(/\D/g, '').length < 10) throw new Error('Enter a full phone number with area code.')
  if (kind === 'email' && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(clean)) throw new Error('Enter a valid email address.')
  const { data, error } = await supabase
    .from('customer_contacts')
    .upsert({ customer_id: customerId, kind, value: clean, notify: !!notify, label }, { onConflict: 'customer_id,kind,value' })
    .select()
  if (error) throw error
  logActivity({ type: 'customer_updated', summary: `Added ${kind} contact ${clean}`, entityType: 'customer', entityId: customerId })
  return data?.[0]
}

export async function setContactNotify(contactId, notify) {
  const { error } = await supabase.from('customer_contacts')
    .update({ notify: !!notify }).eq('id', contactId)
  if (error) throw error
}

export async function removeContact(customerId, contactId) {
  const { error } = await supabase.from('customer_contacts')
    .delete().eq('id', contactId).eq('customer_id', customerId)
  if (error) throw error
}
