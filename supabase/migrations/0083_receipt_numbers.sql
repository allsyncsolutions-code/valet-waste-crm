-- Branded invoice/receipt template (owner ask 2026-12-02): receipt numbers in
-- the RCT-XXXXX style on the owner's receipt mock-up. Sequence starts at 1000
-- so numbers never collide with the old system's receipts (e.g. RCT-00002).
alter table public.invoices add column if not exists receipt_number text;

alter table public.app_settings add column if not exists company_website text;

create sequence if not exists public.receipt_number_seq start 1000;

create or replace function public.next_receipt_number()
returns text language sql as $$
  select 'RCT-' || lpad(nextval('public.receipt_number_seq')::text, 5, '0')
$$;

-- Footer contact block printed on every invoice/receipt (from the owner's
-- mock-up). coalesce so manually entered settings are never overwritten.
update public.app_settings set
  company_name    = coalesce(company_name, 'Valet Waste FL'),
  company_phone   = coalesce(company_phone, '904-424-3588'),
  company_email   = coalesce(company_email, 'ValetWasteFL@gmail.com'),
  company_website = coalesce(company_website, 'https://www.valetwastefl.com')
where id = 1;
