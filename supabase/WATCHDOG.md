# Watchdog: the bot that checks the automatic jobs

Twice a day (09:00 and 19:00 IST) the `watchdog` Edge Function checks:

| Check | Fails when |
|---|---|
| Schedules (`booking-reminders`, `iisc-holiday-sync`, `retention-cleanup`, the two watchdog jobs) | a job is missing, switched off, failed, or has not run recently |
| Booking confirmation mails (last 24 h) | mails were not sent (a few = "look at"; all of them, 3 or more = problem) |
| Reminder mails | sessions for tomorrow (after 18:30 IST; otherwise today) have no reminder sent |
| Backup and clean-up | the last run failed, or forms are due and no successful backup ran in the last 30 h |
| IISc holiday list sync | it did not run for 40 h, or a year needs review and has no holidays loaded |
| Operator broadcast mails | recipients failed in the last 3 days |
| Facility Gmail | it cannot sign in |
| Public site | it does not answer |

Problems are emailed to `BACKUP_EMAIL` (default: the facility Gmail), the same problem at most once per 20 hours. On Monday mornings a short "all running" mail is sent as a sign of life. Every run is listed in Operator Console > Mail > System check, where **Check now** runs it on demand.

Limit: if Gmail itself is the problem, the alert mail cannot be sent either. The result still shows in the console, and the Monday mail not arriving is the sign.

## Set up (once)
1. Run `supabase/watchdog.sql` in the SQL Editor.
2. Deploy: `supabase functions deploy watchdog --no-verify-jwt --project-ref feyaopefxbyhglbkqsch`
3. In Operator Console > Mail press **Check now**.

Stop it: `select cron.unschedule('watchdog-morning'); select cron.unschedule('watchdog-evening');`
