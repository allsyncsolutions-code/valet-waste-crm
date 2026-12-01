-- Queued ACH (bank) charges. Runner.js tokenizes the client's bank account in
-- its own iframe; when a charge declines ONLY because Run hasn't enabled the
-- WEB entry class on the ACH MID ("doc type web not allowed", code 99), the
-- payments fn parks the Run token here so the charge can be run later — the
-- pay screen promises "we'll charge you automatically when bank payments
-- reopen" instead of a dead end. Raw routing/account numbers NEVER reach this
-- table (or our servers) — Run single-transaction tokens only, same as the
-- card-token handling elsewhere.
--
-- One pending row per invoice (partial unique index); a row is terminal once
-- status leaves 'pending' (charged / superseded = client paid another way /
-- failed). Staff trigger the retry from the Billing run board.
create table if not exists public.ach_pending_charges (
  id uuid primary key default gen_random_uuid(),
  invoice_id uuid not null references public.invoices(id) on delete cascade,
  account_token text not null,
  amount numeric(10,2) not null,
  status text not null default 'pending' check (status in ('pending', 'charged', 'superseded', 'failed')),
  attempts integer not null default 0,
  last_error text,
  trans_id text,
  created_at timestamptz not null default now(),
  last_attempt_at timestamptz,
  charged_at timestamptz
);

create unique index if not exists ach_pending_charges_one_pending_per_invoice
  on public.ach_pending_charges (invoice_id) where status = 'pending';

-- Intentionally NO grants to anon/authenticated: only the service role (the
-- payments edge fn) can read or write these tokens. RLS stays default-deny.
