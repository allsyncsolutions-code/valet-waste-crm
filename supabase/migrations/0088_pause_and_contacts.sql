-- 0088: temporary address pauses + per-client contact points.
--
-- Pauses (owner request, 2026-12-08): pausing an address is now either
-- PERMANENT (properties.paused = true, paused_until IS NULL — today's
-- behavior) or TEMPORARY (paused = true, paused_until = date the address
-- auto-resumes). The daily route-build tick un-pauses every property whose
-- paused_until has arrived, so the address lands back on its original
-- pickup schedule with nothing to re-enter.
alter table public.properties add column if not exists paused_until date;

-- Additional contact points on a client record (owner request, 2026-12-08):
-- extra phone numbers and email addresses, each with its own notify toggle.
-- The primary customers.phone / customers.email stay the record of truth for
-- billing and portal login; these are extra recipients for service
-- notifications (arrival/complete) and any staff-chosen outreach. Managed
-- from the CRM client record AND from the client portal.
create table if not exists public.customer_contacts (
  id uuid primary key default gen_random_uuid(),
  customer_id uuid not null references public.customers(id) on delete cascade,
  kind text not null check (kind in ('phone', 'email')),
  value text not null,
  notify boolean not null default true,
  label text,
  created_at timestamptz not null default now(),
  unique (customer_id, kind, value)
);
create index if not exists customer_contacts_customer_idx on public.customer_contacts (customer_id);

alter table public.customer_contacts enable row level security;
drop policy if exists customer_contacts_staff_read on public.customer_contacts;
create policy customer_contacts_staff_read on public.customer_contacts
  for select to authenticated using (is_staff());
drop policy if exists customer_contacts_staff_insert on public.customer_contacts;
create policy customer_contacts_staff_insert on public.customer_contacts
  for insert to authenticated with check (is_staff());
drop policy if exists customer_contacts_staff_update on public.customer_contacts;
create policy customer_contacts_staff_update on public.customer_contacts
  for update to authenticated using (is_staff()) with check (is_staff());
drop policy if exists customer_contacts_staff_delete on public.customer_contacts;
create policy customer_contacts_staff_delete on public.customer_contacts
  for delete to authenticated using (is_staff());

-- The client portal reaches these through the `portal` edge function (service
-- role), same as every other portal-managed table — no anon/direct access.
