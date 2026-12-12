# Mail platform — setup (about 10 minutes, once)

The **Mail** tab in the Operator Console lets the operator send a notification to the whole mailing list
(PIs and anyone else on it). It sends through a Gmail / Google Workspace account that you connect once.
Messages go out as **BCC**, so recipients never see each other's addresses.

You need: a Gmail or Google Workspace (IISc) address to send *from*, e.g. the facility's shared mailbox.

## 1. Create the tables (SQL Editor)
Run `supabase/mailing.sql` in the Supabase SQL Editor.

## 2. Create a Google "App password" for the sender account
An App password lets this site send mail without using the real account password.

1. Sign in to the sender Google account at <https://myaccount.google.com/security>.
2. Turn on **2-Step Verification** (required by Google for App passwords).
3. Open <https://myaccount.google.com/apppasswords> (or search "App passwords" in your Google account).
4. Name it e.g. `EM Facility site` and click **Create**. Google shows a 16-character password
   (like `abcd efgh ijkl mnop`). Copy it — it is shown only once.

If the "App passwords" page is missing, the account is a Workspace account whose admin has switched it off:
ask your Google Workspace admin to allow App passwords (or use a personal Gmail account as the sender).

## 3. Store the sender in Supabase (run in your own Terminal, not in chat)
Never paste the App password into a chat or a file in this repository.

```bash
supabase secrets set GMAIL_USER="facility.address@gmail.com" GMAIL_APP_PASSWORD="abcd efgh ijkl mnop" --project-ref feyaopefxbyhglbkqsch
```

Optional extras:
```bash
supabase secrets set MAIL_FROM_NAME="Divisional EM Facility" MAIL_REPLY_TO="facility.address@gmail.com" --project-ref feyaopefxbyhglbkqsch
```

## 4. Deploy the sending function
```bash
supabase functions deploy send-mail --project-ref feyaopefxbyhglbkqsch --use-api
```

## 5. Add the mailing list (attach your Google contacts)
Open **Operator Console → Mail**.

* **One at a time:** name + email, then *Add*.
* **From Google Sheets:** put the names in one column and the emails in the next, select both columns, copy,
  then open *Import many at once* and paste. (Or just a column of emails.)
* **From Google Contacts:** at <https://contacts.google.com> select the people (or a label such as "PIs"),
  *Export → Google CSV*, open the file, copy the *Name* and *E-mail 1 - Value* columns and paste into the import box.
* **From a Google Group:** open the group's *Members* page, copy the member list and paste it in.

Duplicates are skipped. Use **Pause** to keep someone on the list without mailing them.

## 6. Try it
Write a subject and message, press **Send a test to me** (it goes only to your operator email), check your inbox,
then press **Send to everyone**.

## Limits and good practice
* A normal Gmail account can send about **500 messages a day** (Workspace about 2,000). One broadcast to 100 PIs counts as 100.
* The site refuses lists over 400 recipients in a single send.
* Mail from a personal Gmail address can land in spam for some recipients; sending from your IISc Workspace address
  and asking PIs to add it to their contacts avoids this.
* Every send is recorded under **Sent messages** in the Mail tab.

## Mails to the people who book (booking-mail)

- Confirmation mail right after a booking, a cancellation mail when they cancel, and a reminder at 6 PM IST the evening before the session.
- Set up: run `supabase/user_mail.sql` once, then `supabase functions deploy booking-mail --no-verify-jwt --project-ref feyaopefxbyhglbkqsch`. It uses the same GMAIL_USER and GMAIL_APP_PASSWORD secrets; replies go to MAIL_REPLY_TO (default: the Gmail address).
- Each booking gets each mail at most once (`confirm_mail_at`, `cancel_mail_at`, `remind_mail_at` on `bookings`). Reminders are capped at 120 mails a night.
- Stop reminders: `select cron.unschedule('booking-reminders');`
