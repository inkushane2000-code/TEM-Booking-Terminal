# Round 3 — security hardening (DRAFT, nothing applied yet)

Files: `round3_security.sql`, `functions/admin-booking/index.ts`, and the operator sign-in in `script.js` / `EM_Facility_final.html`.

## What it fixes

| Problem | Fix |
|---|---|
| One shared operator password, no lockout, plain `!==` compare | Operators sign in with their own Supabase account; the function checks `profiles.role` on every call. Legacy password only works while `ALLOW_LEGACY_PASSWORD=true`, with constant-time compare. Password no longer stored in `sessionStorage`. |
| Users could set their own `profiles.role` | Update policy now requires the role to stay unchanged. |
| Client could send any `pi_id` (burn another PI's quota) | Insert policy requires `pi_id is null`; the trigger resolves it from the name. |
| Signed form only checked in the browser | Insert policy requires `form_path` inside the user's own folder **and** an existing object. |
| Unlimited made-up PI names | Max 2 new PIs per session per week, names ≤ 80 characters. |
| Unlimited/any-type uploads, orphaned files | Bucket limited to 10 MB and PDF/DOC/DOCX/JPG/PNG; users may delete their own *unused* uploads. |
| Cancel after session start only blocked in the UI | `bookings_no_late_cancel` trigger (IST). |
| Audit log never written | Triggers log booking created/cancelled and maintenance added/removed. |
| Operator `delete` crashed on a missing body | Input check added. |

## Rollout order (the live site stays usable at every step)

1. **Create operator accounts.** Supabase Dashboard → Authentication → Users → add each operator (email + strong password). Then in the SQL Editor:
   ```sql
   insert into public.profiles (id, full_name, role)
   select id, split_part(email, '@', 1), 'admin' from auth.users
   where email in ('ignatiouss@iisc.ac.in','keerthana@iisc.ac.in')
   on conflict (id) do update set role = 'admin';
   ```
   (`full_name` is required by `profiles`; edit the names later if you like. Check it worked with
   `select u.email, p.role from public.profiles p join auth.users u on u.id = p.id;`)
2. **Deploy the function** (accepts both login styles while the legacy flag is on):
   ```sh
   supabase secrets set ALLOW_LEGACY_PASSWORD=true --project-ref feyaopefxbyhglbkqsch
   supabase functions deploy admin-booking --project-ref feyaopefxbyhglbkqsch
   ```
3. **Run `round3_security.sql`** in the SQL Editor. The page that is live today still works: it does not send `pi_id`, uploads the form before inserting, and the cancel button already checks the start time.
4. **Publish the page** (merge this branch; Render redeploys). The Operator Console now asks for email + password. Sign in and test: list bookings, download a form, maintenance toggle, PI directory, holidays.
5. **Cut over:** set a new random `ADMIN_PASSWORD` (the old one is in git history), then turn the bridge off:
   ```sh
   supabase secrets set ALLOW_LEGACY_PASSWORD=false --project-ref feyaopefxbyhglbkqsch
   ```

Do not skip step 1 before step 4, or nobody can open the console. If anything goes wrong after step 4, `ALLOW_LEGACY_PASSWORD=true` does not help the new page (it no longer sends the password) — revert the page deploy instead.

## Not covered (needs a product decision)

- **Anonymous sessions are free to create**, so per-session limits can be dodged by clearing storage. Turn on CAPTCHA / rate limits for anonymous sign-ins (Dashboard → Authentication → Attack Protection) or move students to institute email login.
- **Internal vs external** is still self-declared (institution text). Operators should review `user_category`.
- **`booked_slots()` returns booker names** to every session (documented, but a privacy trade-off).
- **PI save/merge are not atomic** (several writes in the function). Wrap them in a SQL function if merges matter.
- **Holiday sync timeout** when iisc.ac.in is down, and `seed_holidays.sql` overwriting operator edits.

## Not tested

The SQL has not been run against a database, and the new sign-in has not been exercised end to end. Try it on a staging Supabase project first if you can.
