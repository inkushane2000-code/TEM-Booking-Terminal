# Automatic clean-up of old forms

Every night at 03:00 IST the `retention` Edge Function (it finds work only from the 15th of a month):

1. finds user forms of the **month before last and earlier** (December's forms are due on 15 February, January's on 15 March, and so on; the cutoff is in `supabase/retention_monthly.sql`), and uploads that no booking uses (older than 2 days);
2. emails them to the admin (`BACKUP_EMAIL`, default the facility Gmail) as zip files of about 5 MB each (the zip holds the files and an `index.csv` with booking codes and users);
3. only if every backup mail was accepted, deletes the files and marks those bookings' form as `expired` (the booking record stays);
4. records the run in `retention_log`, shown in Operator Console > Mail.

A run answers at once and works in the background: one backup mail (about 3 MB) per batch, and it starts the next batch itself until nothing is left. The nightly schedule does the same. Progress shows in the Mail tab history.

## Set up (once)
1. Merge, then run `supabase/retention.sql` and then `supabase/retention_monthly.sql` in the SQL Editor.
2. Deploy: `supabase functions deploy retention --no-verify-jwt --project-ref feyaopefxbyhglbkqsch`
3. In Operator Console > Mail press **Check what is due**, then **Run clean-up now** if the numbers look right.

## Settings
- Retention rule: by calendar month (edit `public.retention_cutoff()` to change it). `retention_days` in `app_config` is no longer used.
- Backup address: `supabase secrets set BACKUP_EMAIL=someone@example.com`.
- Stop the schedule: `select cron.unschedule('retention-cleanup');`

Restoring a form: open the backup mail, save the attachment, and upload it where needed. Files are not restored into storage automatically.
