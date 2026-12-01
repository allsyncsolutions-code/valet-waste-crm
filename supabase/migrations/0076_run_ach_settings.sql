-- ACH (bank account) rail for Run Payments, activated 2026-11-30.
-- Cards keep using run_mid / run_public_key / run_refresh_token (card MID
-- 496647545888). ACH tokenization + charges run on the separate ACH MID
-- (BCX496647545888) under the ISV credentials Run provided. Values are
-- populated out-of-band (never in this file); columns mirror the card rail's
-- token-cache pattern so the edge functions can mint/cache ISV api keys the
-- same way.
alter table app_settings
  add column if not exists run_ach_mid text,
  add column if not exists run_ach_public_key text,
  add column if not exists run_ach_refresh_token text,
  add column if not exists run_ach_api_key text,
  add column if not exists run_ach_api_key_expires_at timestamptz,
  add column if not exists run_ach_refresh_token_expires_at timestamptz;
