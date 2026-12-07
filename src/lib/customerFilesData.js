// Customer files — photos/documents attached to a client record (migration
// 0086). Field app staff upload phone photos straight into the client file;
// the office sees them here. Bucket is public (unguessable uuid paths, same
// posture as stop-photos); the customer_files rows are staff-gated by RLS.
import { supabase } from './supabaseClient.js'

export async function loadCustomerFiles(customerId) {
  const { data, error } = await supabase
    .from('customer_files')
    .select('id, path, name, mime, size, created_at, uploader:uploaded_by(full_name)')
    .eq('customer_id', customerId)
    .order('created_at', { ascending: false })
  if (error) throw error
  return (data || []).map((r) => ({ ...r, uploadedBy: r.uploader?.full_name || null }))
}

export async function uploadCustomerFile(customerId, file, uploadedBy) {
  const ext = (file.name && file.name.split('.').pop()) || file.type.split('/')[1] || 'bin'
  const path = `${customerId}/${Date.now()}-${Math.random().toString(36).slice(2, 8)}.${ext}`
  const { error } = await supabase.storage.from('customer-files').upload(path, file, { contentType: file.type || undefined })
  if (error) throw error
  const { data: u } = await supabase.auth.getUser().catch(() => ({ data: null }))
  const { data, error: rErr } = await supabase
    .from('customer_files')
    .insert({ customer_id: customerId, path, name: file.name || null, mime: file.type || null, size: file.size ?? null, uploaded_by: uploadedBy || u?.user?.id || null })
    .select('id, path, name, mime, size, created_at')
    .single()
  if (rErr) throw rErr
  return data
}

export async function deleteCustomerFile(row) {
  const { error } = await supabase.from('customer_files').delete().eq('id', row.id)
  if (error) throw error
  await supabase.storage.from('customer-files').remove([row.path]).then(() => {}, () => {})
}

export function customerFileUrl(path) {
  return supabase.storage.from('customer-files').getPublicUrl(path).data.publicUrl
}
