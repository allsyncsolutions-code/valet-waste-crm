-- ach_pending_charges: remember whether the parked bank token is a personal
-- (PPD) or business (CCD) account, chosen by the payer at checkout. Run
-- (Bob, 2026-12-02): contractual service payments should use PPD/CCD, not
-- WEB. Existing parked rows predate this column — the retry treats NULL as
-- 'personal' (PPD); staff can verify with the client before re-running a
-- business account parked earlier.
alter table public.ach_pending_charges
  add column if not exists account_type text;
