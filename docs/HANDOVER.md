# Handover: running the EM Facility booking site without its creator

Live site: https://tem-booking-page-tapo.onrender.com/ (keep this address; it was given to the university).

## 1. The pieces and who must own them
| Piece | What it does | Account to transfer |
|---|---|---|
| GitHub repo `inkushane2000-code/TEM-Booking-Terminal` | the code; `main` is the live site | add a second owner (Settings > Collaborators) |
| Render web service | serves the site; redeploys when `main` changes | add a second team member, or move the service |
| Supabase project `feyaopefxbyhglbkqsch` | database, logins, file storage, background services, schedules | invite a second Owner (Organization > Team) |
| Gmail account + app password | sends every mail | know the account password and the 2-step-verification phone |
| UptimeRobot | pings the site every 5 minutes so it stays awake | share the login |

Do this first: give a colleague Owner access to all five. Everything below depends on it.

## 2. What looks after itself
- **Check bot (watchdog)**: twice a day it tests schedules, mail, backups, holidays, storage size, the site and the background services. It emails the admin only when something is wrong, plus a Monday summary.
- **Self-repair (supabase/self_heal.sql)**: every hour it re-creates or re-enables any scheduled job, re-sends reminders that did not go out, restarts an overdue backup, holiday check or clean-up, restarts the check bot if it went silent, and tidies old logs. Its actions appear in Operator Console > System > Self-repair log.
- **Confirmation sweep**: every 10 minutes any confirmed booking that never got its mail gets it.
- **Weekly data backup**: Sunday 2 AM, a zip of all tables is mailed to the admin. Keep these mails.
- **Clean-up**: old forms are mailed as a backup, then deleted, as set out in the System tab.
- **Holidays**: the IISc list is checked twice a day. Each December, open Operator Console > Holidays > "Read IISc's list" (or upload the PDF) and check the review table.

## 3. When an alert mail arrives
| Alert | Meaning | Fix |
|---|---|---|
| Site down | Render did not answer 3 times | Render dashboard > Events/Logs; press Manual Deploy > Deploy latest commit |
| Supabase / function not answering | a background service is missing or broken | redeploy it (section 5); check Supabase status page |
| Scheduled job missing/disabled | normally repaired within the hour | run `supabase/self_heal.sql`, then `select public.heal_run();` |
| Mail failing | Gmail app password revoked or daily limit (about 500/day) | make a new app password (section 4) |
| Backup overdue | weekly backup did not arrive | System > Run backup now; if it fails read the message |
| Calendar | next year's holidays missing | Holidays tab > Read IISc's list |
| Database/storage size | free plan limit approaching | download old forms; consider the paid plan |
| Only one operator | no spare login | add one (section 4) |

## 4. Common tasks
- **Add or replace an operator**: Supabase > Authentication > Users > Add user (email + password); then in the SQL editor set their role in `profiles` to `operator` (copy a row of an existing operator). Remove a leaver by deleting the user.
- **New Gmail app password**: Google Account > Security > App passwords. Then `supabase secrets set GMAIL_APP_PASSWORD=...` (and `GMAIL_USER` if the account changed) and redeploy `send-mail`, `booking-mail`, `retention`, `data-backup`, `watchdog`.
- **Rotate a function secret**: update the row in `app_config` and the matching Supabase secret together (names: mail_secret, retention_secret, holiday_sync_secret, watchdog_secret, backup_secret). Then run `select public.heal_cron_jobs();`.
- **Site address changes**: set `SITE_URL` (and `ALLOWED_ORIGINS`) as Supabase secrets, redeploy functions.

## 5. Redeploying the background services
From the repo folder, with the Supabase CLI logged in:
```
supabase functions deploy admin-booking booking-mail send-mail --project-ref feyaopefxbyhglbkqsch
supabase functions deploy retention data-backup watchdog sync-holidays --no-verify-jwt --project-ref feyaopefxbyhglbkqsch
```

## 6. Setting up from nothing / restoring
1. New Supabase project; run the files in `supabase/` in the order given in `supabase/README.md`, then `data_backup.sql`, `watchdog.sql`, `self_heal.sql`, finally `db_permissions.sql`.
2. Restore tables from the latest weekly backup zip (each table is a CSV; import in the Table Editor).
3. Deploy the functions (section 5), set the secrets, point `supabase-config` values in the pages at the new project.
Forms are backed up in the clean-up mails, not in the weekly zip.

## 7. Known limits
- The free Supabase plan pauses after a week of no activity; the check bot's calls prevent that.
- Render's free service can take about a minute to wake after a long idle; UptimeRobot makes this rare. A paid Render plan keeps the same address and removes it.
- A student's identity is their browser session. Bookings cannot be cancelled from another device; an operator cancels them.
- Add a second outside monitor (for example UptimeRobot on `https://feyaopefxbyhglbkqsch.supabase.co/auth/v1/health`) so Supabase trouble is noticed even if the bot is down.
