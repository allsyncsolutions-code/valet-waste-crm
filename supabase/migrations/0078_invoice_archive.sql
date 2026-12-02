-- Invoice archive: archive = void + keep. Staff wanted a way to pull a
-- mistakenly sent invoice out of circulation WITHOUT deleting it, keeping a
-- history of what happened. archived invoices are void (excluded from billing
-- everywhere) and hidden from the default board view.

alter table invoices
  add column if not exists archived_at timestamptz,
  add column if not exists archived_by text;
