-- Invoice credits ledger + line-item mistake flags (David 2026-12-02)
-- Staff flag a mistake on a paid invoice line → invoice marked "Credit or Refund needed"
-- → admin marks it as credit → open credit row created → shown on customer portal
-- → open credit auto-applies to the customer's next invoice (staff-confirmed or
--    automatically on one-time / stop-billing invoices).

create table if not exists public.credits (
  id uuid primary key default gen_random_uuid(),
  customer_id uuid not null references public.customers(id) on delete cascade,
  amount numeric(10,2) not null check (amount > 0),
  reason text,
  source_invoice_id uuid references public.invoices(id) on delete set null,
  source_line_item_id uuid references public.invoice_line_items(id) on delete set null,
  status text not null default 'open' check (status in ('open','applied')),
  applied_invoice_id uuid references public.invoices(id) on delete set null,
  created_by text,
  created_at timestamptz not null default now(),
  applied_at timestamptz
);

create index if not exists credits_customer_open_idx
  on public.credits (customer_id) where status = 'open';

alter table public.invoices
  add column if not exists credit_status text
  check (credit_status in ('needed','credited'));

alter table public.invoice_line_items
  add column if not exists mistake boolean not null default false,
  add column if not exists mistake_note text;
