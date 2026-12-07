-- 0086: customer files — photos/documents attached to a client record from
-- the field app (or web CRM). Mobile PR (2026-12-07): staff asked to add
-- phone photos taken outside the app straight into the client file.
--
-- Storage: one public bucket (unguessable uuid paths, same posture as
-- stop-photos) + a customer_files row per file so the client file can list
-- who uploaded what and when. Row-level access is staff-only; the bytes
-- themselves are served by the public bucket, matching stop-photos.
create table if not exists public.customer_files (
  id uuid primary key default gen_random_uuid(),
  customer_id uuid not null references public.customers(id) on delete cascade,
  path text not null,
  name text,
  mime text,
  size bigint,
  uploaded_by uuid references auth.users(id),
  created_at timestamptz not null default now()
);
create index if not exists customer_files_customer_idx on public.customer_files (customer_id, created_at desc);

alter table public.customer_files enable row level security;
drop policy if exists customer_files_staff_read on public.customer_files;
create policy customer_files_staff_read on public.customer_files
  for select to authenticated using (is_staff());
drop policy if exists customer_files_staff_insert on public.customer_files;
create policy customer_files_staff_insert on public.customer_files
  for insert to authenticated with check (is_staff());
drop policy if exists customer_files_staff_delete on public.customer_files;
create policy customer_files_staff_delete on public.customer_files
  for delete to authenticated using (is_staff());

insert into storage.buckets (id, name, public)
values ('customer-files', 'customer-files', true)
on conflict (id) do nothing;

-- Public read comes with the public bucket; writes stay staff-only.
drop policy if exists customer_files_staff_write on storage.objects;
create policy customer_files_staff_write on storage.objects
  for all to authenticated
  using (bucket_id = 'customer-files' and is_staff())
  with check (bucket_id = 'customer-files' and is_staff());
