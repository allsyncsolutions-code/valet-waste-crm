-- ClientLoop (second payment processor) merchant-application state.
-- One JSONB blob on the singleton settings row; the payments edge function
-- merges it read-modify-write (never blind whole-object overwrites). Only
-- onboarding/status lives here for now — per-invoice processor choice is a
-- later phase.
alter table app_settings add column if not exists clientloop jsonb not null default '{}'::jsonb;
