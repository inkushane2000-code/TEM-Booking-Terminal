# Holiday calendar: automatic every year, with scanned-PDF reading

**Every year, no action needed.** Twice a day (07:00 and 19:00 IST) the `sync-holidays` function looks at the IISc homepage for the holiday list of this year AND next year, so the search for 2028 starts on its own during 2027 and keeps going until IISc publishes it. This repeats for 2029, 2030 and on. When a list appears it is read, every date is checked against the weekday printed beside it, and the holidays are saved.

**Scanned PDFs.** Some years IISc publishes a picture-only PDF (like 2027). The text reader cannot read those, so, if the `ANTHROPIC_API_KEY` secret is set, the PDF is read by Claude instead. The same safety checks apply (15-20 dates, all in the right year, no duplicates, every date matching its printed weekday); if any check fails nothing is saved and the Holidays tab shows "Needs your review".

**Upload holiday PDF** (Operator Console > Holidays): choose any holiday PDF, the dates are read and shown in a table to check and correct; tick the ones to add. Restricted holidays are unticked by default. Nothing is saved until you press "Add ticked holidays".

**Watchdog** (see WATCHDOG.md): from 15 December it warns if next year's holidays are not loaded yet, and from 5 January it reports a problem if this year's are missing.

## Set up (once)
1. Create an API key at console.anthropic.com (a few paise per list; a year's use is well under 1 rupee) and set it yourself, so the key never passes through a chat:
   `supabase secrets set ANTHROPIC_API_KEY=<your key> --project-ref feyaopefxbyhglbkqsch`
2. Deploy both functions:
   `supabase functions deploy admin-booking --project-ref feyaopefxbyhglbkqsch`
   `supabase functions deploy sync-holidays --no-verify-jwt --project-ref feyaopefxbyhglbkqsch`
3. Re-run `supabase/watchdog.sql` in the SQL editor (safe to repeat) to add the new-year check.

The PDF text is sent to Anthropic only for the public IISc holiday list; no booking or user data is involved. Without the key everything works as before, and scanned PDFs go to "Needs your review".
