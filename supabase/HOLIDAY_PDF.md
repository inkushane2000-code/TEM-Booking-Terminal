# Holiday calendar: automatic every year, with scanned-PDF reading (no account or key needed)

**Every year, no action needed for normal PDFs.** Twice a day (07:00 and 19:00 IST) the `sync-holidays` function looks at the IISc homepage for the holiday list of this year AND next year, so the search for 2028 starts on its own during 2027 and keeps going until IISc publishes it; then 2029, 2030 and on. A list is saved only if every date matches the weekday printed beside it.

**Scanned (picture-only) PDFs**, like 2027, cannot be read on the server without a paid service, so they are read in your browser instead, for free:
- Operator Console > Holidays > **Read IISc's list**: pick the year, the console downloads the published PDF and reads it (about 5-15 seconds).
- or **Upload holiday PDF** to read a file you have.
Either way the dates appear in a table: wrong-weekday rows are marked and unticked, restricted holidays are unticked, and you can correct any date or name. Nothing is saved until you press **Add ticked holidays**. On the real 2027 list this read all 16 holidays correctly.

**You are told when it is needed.** The Holidays tab shows "Needs your review" when a list is published but unreadable by the server. The watchdog warns from 15 December and emails a problem from 28 December if next year's holidays are still not loaded, and reports a problem from 5 January if this year's are missing.

So the yearly routine for a scanned list is one click and a quick check, in December.

## Set up (once)
1. Deploy: `supabase functions deploy admin-booking --project-ref feyaopefxbyhglbkqsch`
2. Re-run `supabase/watchdog.sql` in the SQL editor (safe to repeat) to add the new-year check.

## Optional: fully hands-off
If an Anthropic API key is ever available, `supabase secrets set ANTHROPIC_API_KEY=...` and `supabase functions deploy sync-holidays --no-verify-jwt` make the daily sync read scanned PDFs by itself (with the same safety checks). Not needed otherwise.
