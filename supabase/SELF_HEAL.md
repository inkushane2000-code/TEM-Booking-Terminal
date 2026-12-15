# Self-repair

Install: run `supabase/self_heal.sql` once in the SQL editor (after `data_backup.sql`), then re-run `supabase/watchdog.sql`.

It adds the `heal_log` table, the helper `edge_call`, `heal_cron_jobs()` (creates or re-enables the 9 scheduled jobs with the correct times) and `heal_run()` (runs hourly as the job `heal-jobs`). Each step of `heal_run` is isolated: one failing step is logged as `error` and the rest continue.

Check by hand: `select public.heal_run();` then `select * from public.heal_log order by ran_at desc;`.
The check bot reports "Self-repair" as a warning if heal_log has errors in the last 24 hours.
