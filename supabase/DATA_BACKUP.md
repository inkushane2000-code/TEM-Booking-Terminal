# Weekly data backup, and calendar files in booking mails

## Data backup
Every Sunday 02:00 IST the `data-backup` Edge Function emails the admin (`BACKUP_EMAIL`, default the facility Gmail) a zip with one CSV per table: bookings, instruments, PIs and aliases, holidays, maintenance blocks, Super Users (names only), the mailing list, notices, polls, operator profiles and the audit log. A README inside explains how to restore (Supabase Table Editor > Import data from CSV). Not included: app secrets, the Super User PIN, and the uploaded forms (the clean-up mails cover those).

The zip holds personal details, so keep the mails private. Each run is logged (Operator Console > System > Weekly data backup, with **Run backup now**), and the check bot reports a problem if no backup succeeded for 9 days.

### Set up (once)
1. Run `supabase/data_backup.sql` in the SQL editor, then re-run `supabase/watchdog.sql`.
2. Deploy: `supabase functions deploy data-backup --no-verify-jwt --project-ref feyaopefxbyhglbkqsch`
3. In Operator Console > System press **Run backup now** and check the mail arrives.

## Calendar files
Confirmation mails carry `booking.ics` (one event per booking, with a 30-minute alert); cancellation mails carry `cancelled.ics` so the event can be removed. Deploy: `supabase functions deploy booking-mail --project-ref feyaopefxbyhglbkqsch` (same flags as before). Reminder mails have no attachment (the person already has the event).
