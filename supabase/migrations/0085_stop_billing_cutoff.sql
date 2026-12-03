-- 0085: stop-billing cutoff column. PR #58 (2026-12-01) made the stop-billing
-- edge function read app_settings.stop_billing_from (YYYY-MM-DD cutoff — only
-- stops on/after this date may auto-draft lines; earlier months were
-- hand-built and must never receive auto-lines) but the column itself was
-- never created, so the function 400'd on every call once the mobile hook
-- shipped (valet-waste-mobile PR #12, OTA 2026-12-03). Unset = auto-billing
-- disabled — the function's graceful "billing_disabled" skip path.
alter table app_settings add column if not exists stop_billing_from date;
