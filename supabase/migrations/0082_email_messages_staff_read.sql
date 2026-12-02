-- Comms tab: staff couldn't see emails. email_messages (mig 0066) shipped with
-- an anon-ALL policy only — edge functions (service role) could write receipts
-- and they logged fine, but authenticated staff sessions hit default-deny on
-- SELECT, so the Communications tab silently showed no email rows. Mirror the
-- sms_messages policy: staff can read.
create policy "staff_read_email_messages"
  on public.email_messages for select to authenticated
  using (is_staff());
