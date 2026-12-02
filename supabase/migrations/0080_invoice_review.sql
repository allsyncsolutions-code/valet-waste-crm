-- Invoice review flag (David 2026-12-02): staff mark an invoice as incorrect
-- / needing review. Flagged invoices are held out of the billing run and the
-- customer portal until cleared.

alter table public.invoices
  add column if not exists needs_review boolean not null default false,
  add column if not exists review_note text,
  add column if not exists review_marked_by text,
  add column if not exists review_marked_at timestamptz;
