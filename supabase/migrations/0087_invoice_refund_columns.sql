-- Refund audit columns on invoices. The payments edge function's
-- refund_charge action (Run void-or-refund endpoint) fills these; the web
-- invoice detail renders them. Additive only — no existing column touched.
alter table invoices add column if not exists refund_cents integer;
alter table invoices add column if not exists refund_reason text;
alter table invoices add column if not exists refund_at timestamptz;
alter table invoices add column if not exists refund_by text;
alter table invoices add column if not exists refund_trans_id text;
