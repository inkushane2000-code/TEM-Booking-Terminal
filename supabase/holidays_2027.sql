-- IISc holidays 2027, typed in by hand from the official PDF
-- (R.PRO/(Holidays)/2027, dated 25-11-2026). The PDF is a scanned image, so the
-- automatic sync could not read it. Only the 17 approved holidays are loaded
-- (the same as the 2026 list); the separate "restricted holidays" list is not.
--
-- Run once in the Supabase SQL editor. Safe to re-run.

insert into public.holidays (holiday_date, name, source) values
  ('2027-01-26', 'Republic Day',                 'IISc PRO 2027'),
  ('2027-03-10', 'Id-ul-Fitr',                   'IISc PRO 2027'),
  ('2027-03-26', 'Good Friday',                  'IISc PRO 2027'),
  ('2027-04-07', 'Ugadi',                        'IISc PRO 2027'),
  ('2027-04-19', 'Mahavir Jayanti',              'IISc PRO 2027'),
  ('2027-05-17', 'Id-ul-Zuha (Bakrid)',          'IISc PRO 2027'),
  ('2027-05-20', 'Budha Purnima',                'IISc PRO 2027'),
  ('2027-06-16', 'Muharram',                     'IISc PRO 2027'),
  ('2027-08-13', 'Varamahalakshmi Festival',     'IISc PRO 2027'),
  ('2027-08-15', 'Independence Day',             'IISc PRO 2027'),
  ('2027-10-02', 'Mahatma Gandhi''s Birthday',   'IISc PRO 2027'),
  ('2027-10-08', 'Dussehra',                     'IISc PRO 2027'),
  ('2027-10-29', 'Diwali (Deepavali)',           'IISc PRO 2027'),
  ('2027-11-01', 'Karnataka Rajyotsava',         'IISc PRO 2027'),
  ('2027-11-14', 'Guru Nanak''s Birthday',       'IISc PRO 2027'),
  ('2027-12-25', 'Christmas Day',                'IISc PRO 2027')
on conflict (holiday_date) do nothing;

-- Milad-un-Nabi is listed in the PDF on 15 August 2027, the same date as
-- Independence Day (one row per date is allowed), so it is not a separate row.
-- If IISc corrects that date later, add it from the operator console.

-- Mark 2027 as reviewed so the operator console stops showing the warning and
-- the sync does not keep retrying the unreadable PDF.
update public.holiday_sync_log
   set status = 'ok',
       message = 'Entered by hand from the official PDF: 16 holidays (Milad-un-Nabi shares 15 Aug with Independence Day).',
       applied_at = now(),
       checked_at = now()
 where year = 2027;

select count(*) as holidays_2027 from public.holidays where holiday_date >= '2027-01-01' and holiday_date < '2028-01-01';
