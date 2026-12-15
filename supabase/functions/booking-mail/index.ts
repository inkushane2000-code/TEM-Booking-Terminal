// booking-mail: confirmation, cancellation and reminder mails to the people who book.
// Secrets: GMAIL_USER, GMAIL_APP_PASSWORD (same as send-mail). Optional MAIL_FROM_NAME, MAIL_REPLY_TO.
// Callers:
//   - a student's browser (anonymous sign-in token): action "confirm" {ids} / "cancel" {id}.
//     Only the booker's own rows are used, mail goes only to the email saved on that booking,
//     and each booking gets each mail at most once.
//   - the nightly schedule (x-mail-secret header): action "remind" = mail for sessions tomorrow (IST).
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import nodemailer from "npm:nodemailer@6.9.16";

const cors = { "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-mail-secret" };
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { ...cors, "Content-Type": "application/json" } });

const SITE = (Deno.env.get("SITE_URL") || "https://tem-booking-page-tapo.onrender.com").replace(/\/+$/, "");
const SLOT_LABELS = ["9:30 AM – 10:30 AM", "10:30 AM – 11:30 AM", "11:30 AM – 12:30 PM", "2:00 PM – 3:00 PM", "3:00 PM – 4:00 PM", "4:00 PM – 5:00 PM", "12:30 PM – 1:30 PM"];
const SLOT_ORDER = [0, 1, 2, 6, 3, 4, 5];
const MAX_REMINDER_MAILS = 120; // per run; Gmail allows ~500 a day and broadcasts share it
const EMAIL_RE = /^[^\s@,;<>"]+@[^\s@,;<>"]+\.[^\s@,;<>"]+$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const esc = (s: unknown) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const niceDate = (iso: string) => new Date(iso + "T00:00:00Z").toLocaleDateString("en-GB", { weekday: "long", day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });
const slotRank = (s: number) => SLOT_ORDER.indexOf(s);

type Row = { id: string; booking_code: string; user_name: string; email: string; instrument_id: string; session_date: string; slot: number };


// ---- calendar file (.ics): opens in Google/Apple/Outlook calendars. Times are sent in UTC so every app agrees. ----
const SLOT_START_MIN = [570, 630, 690, 840, 900, 960, 750]; // minutes after midnight IST, same index as SLOT_LABELS
const icsText = (v: string) => v.replace(/\\/g, "\\\\").replace(/;/g, "\\;").replace(/,/g, "\\,").replace(/\r?\n/g, "\\n");
const fold = (line: string) => { const out: string[] = []; let l = line; while (l.length > 73) { out.push(l.slice(0, 73)); l = " " + l.slice(73); } out.push(l); return out.join("\r\n"); };
const icsStamp = (d: Date) => d.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
function slotUtc(dateIso: string, slot: number, plusMin = 0): Date {
  const [y, m, d] = dateIso.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d, 0, (SLOT_START_MIN[slot] ?? 570) - 330 + plusMin)); // IST = UTC+5:30
}
function buildIcs(rows: Row[], names: Record<string, string>, cancel: boolean): string {
  const now = icsStamp(new Date());
  const events = rows.map((r) => [
    "BEGIN:VEVENT",
    `UID:${r.booking_code}@em-facility.iisc.ac.in`,
    `DTSTAMP:${now}`,
    `DTSTART:${icsStamp(slotUtc(r.session_date, r.slot))}`,
    `DTEND:${icsStamp(slotUtc(r.session_date, r.slot, 60))}`,
    `SUMMARY:${icsText("EM Facility: " + (names[r.instrument_id] ?? r.instrument_id))}`,
    `LOCATION:${icsText("Divisional Electron Microscopy Facility, Division of Biological Sciences, IISc Bengaluru")}`,
    `DESCRIPTION:${icsText("Booking " + r.booking_code + ". Manage or cancel at " + SITE)}`,
    `STATUS:${cancel ? "CANCELLED" : "CONFIRMED"}`,
    `SEQUENCE:${cancel ? 1 : 0}`,
    ...(cancel ? [] : ["BEGIN:VALARM", "ACTION:DISPLAY", "DESCRIPTION:EM Facility session in 30 minutes", "TRIGGER:-PT30M", "END:VALARM"]),
    "END:VEVENT",
  ].map(fold).join("\r\n"));
  return ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//IISc Divisional EM Facility//Booking//EN", "CALSCALE:GREGORIAN", `METHOD:${cancel ? "CANCEL" : "PUBLISH"}`, ...events, "END:VCALENDAR"].join("\r\n") + "\r\n";
}

function wrap(title: string, intro: string, rows: Row[], names: Record<string, string>, outro: string) {
  const list = [...rows].sort((a, b) => a.session_date.localeCompare(b.session_date) || slotRank(a.slot) - slotRank(b.slot));
  const items = list.map((r) =>
    `<tr><td style="padding:8px 12px;border-bottom:1px solid #e6e9f2">${esc(niceDate(r.session_date))}</td>` +
    `<td style="padding:8px 12px;border-bottom:1px solid #e6e9f2">${esc(SLOT_LABELS[r.slot] ?? "")} IST</td>` +
    `<td style="padding:8px 12px;border-bottom:1px solid #e6e9f2">${esc(names[r.instrument_id] ?? r.instrument_id)}</td>` +
    `<td style="padding:8px 12px;border-bottom:1px solid #e6e9f2;color:#5a6380">${esc(r.booking_code)}</td></tr>`).join("");
  const html = `<div style="font-family:Arial,Helvetica,sans-serif;font-size:15px;line-height:1.55;color:#1c2333;max-width:640px">` +
    `<h2 style="font-size:18px;margin:0 0 12px">${esc(title)}</h2><p>Hello ${esc(list[0]?.user_name || "")},</p><p>${intro}</p>` +
    `<table style="border-collapse:collapse;font-size:14px;margin:12px 0"><tr style="background:#f3f5fb;text-align:left"><th style="padding:8px 12px">Date</th><th style="padding:8px 12px">Time</th><th style="padding:8px 12px">Instrument</th><th style="padding:8px 12px">Booking</th></tr>${items}</table>` +
    `<p>${outro}</p><hr style="border:none;border-top:1px solid #dfe3ee;margin:24px 0 12px">` +
    `<div style="font-size:12.5px;color:#5a6380">Divisional Electron Microscopy Facility · Division of Biological Sciences · Indian Institute of Science, Bengaluru</div></div>`;
  const text = `${title}\n\nHello ${list[0]?.user_name || ""},\n\n${intro.replace(/<[^>]+>/g, "")}\n\n` +
    list.map((r) => `- ${niceDate(r.session_date)}, ${SLOT_LABELS[r.slot] ?? ""} IST, ${names[r.instrument_id] ?? r.instrument_id} (${r.booking_code})`).join("\n") +
    `\n\n${outro.replace(/<[^>]+>/g, "")}\n\nDivisional Electron Microscopy Facility, IISc`;
  return { html, text };
}

const handler = async (request: Request): Promise<Response> => {
  if (request.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (request.method !== "POST") return json({ error: "POST required" }, 405);
  const body = await request.json().catch(() => ({}));
  const action = body?.action;
  const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);

  const gmailUser = Deno.env.get("GMAIL_USER") ?? "";
  const gmailPass = (Deno.env.get("GMAIL_APP_PASSWORD") ?? "").replace(/\s+/g, "");
  if (!gmailUser || !gmailPass) return json({ error: "Mail is not set up." }, 503);

  // Who is calling?
  let userId: string | null = null;
  let isSchedule = false;
  const secret = request.headers.get("x-mail-secret");
  if (secret) {
    const { data } = await admin.from("app_config").select("value").eq("key", "mail_secret").maybeSingle();
    if (data?.value && secret === data.value) isSchedule = true;
  }
  if (!isSchedule) {
    const token = (request.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "");
    if (token) {
      const { data } = await admin.auth.getUser(token);
      if (data?.user) userId = data.user.id;
    }
  }
  if (!isSchedule && !userId) return json({ error: "Unauthorized" }, 401);

  const { data: inst } = await admin.from("instruments").select("id,name");
  const names: Record<string, string> = Object.fromEntries((inst || []).map((i) => [i.id, i.name]));

  // Pick the bookings and the stamp column for this action.
  let rows: Row[] = [];
  let col = "";
  const cols = "id,booking_code,user_name,email,instrument_id,session_date,slot,status";
  if (action === "confirm") {
    const ids = Array.isArray(body.ids) ? body.ids.filter((x: unknown) => typeof x === "string" && UUID_RE.test(x)).slice(0, 7) : [];
    if (!userId || !ids.length) return json({ error: "Nothing to send." }, 400);
    col = "confirm_mail_at";
    const { data } = await admin.from("bookings").select(cols).in("id", ids).eq("user_id", userId).neq("status", "cancelled").is(col, null);
    rows = (data || []) as Row[];
  } else if (action === "cancel") {
    if (!userId || typeof body.id !== "string" || !UUID_RE.test(body.id)) return json({ error: "Nothing to send." }, 400);
    col = "cancel_mail_at";
    const { data } = await admin.from("bookings").select(cols).eq("id", body.id).eq("user_id", userId).eq("status", "cancelled").is(col, null);
    rows = (data || []) as Row[];
  } else if (action === "remind") {
    if (!isSchedule) return json({ error: "Unauthorized" }, 401);
    col = "remind_mail_at";
    const tomorrow = new Date(Date.now() + 5.5 * 3600 * 1000 + 24 * 3600 * 1000).toISOString().slice(0, 10); // IST date + 1
    const target = typeof body.date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(body.date) ? body.date : tomorrow;
    const { data } = await admin.from("bookings").select(cols).eq("session_date", target).neq("status", "cancelled").is(col, null);
    rows = (data || []) as Row[];
  } else if (action === "sweep") {
    // Self-repair: bookings whose confirmation mail never went out (the student closed the page, or the mail service was down).
    // Runs every 10 minutes from the schedule; only upcoming sessions booked 10 minutes to 3 days ago, never operator-entered ones.
    if (!isSchedule) return json({ error: "Unauthorized" }, 401);
    col = "confirm_mail_at";
    const today = new Date(Date.now() + 5.5 * 3600 * 1000).toISOString().slice(0, 10);
    const { data } = await admin.from("bookings").select(cols).eq("status", "confirmed").is(col, null).gte("session_date", today)
      .neq("form_path", "operator-entry")
      .lte("created_at", new Date(Date.now() - 10 * 60000).toISOString()).gte("created_at", new Date(Date.now() - 3 * 86400000).toISOString()).limit(200);
    rows = (data || []) as Row[];
  } else return json({ error: "Unknown action" }, 400);

  rows = rows.filter((r) => EMAIL_RE.test(String(r.email || "").trim()));
  if (!rows.length) return json({ ok: true, sent: 0 });

  // One mail per email address.
  const groups = new Map<string, Row[]>();
  for (const r of rows) { const k = r.email.trim().toLowerCase(); groups.set(k, [...(groups.get(k) || []), r]); }

  const fromName = (Deno.env.get("MAIL_FROM_NAME") ?? "Divisional EM Facility").replace(/["\r\n]/g, "");
  const replyTo = Deno.env.get("MAIL_REPLY_TO") || gmailUser;
  const transporter = nodemailer.createTransport({ host: "smtp.gmail.com", port: 465, secure: true, auth: { user: gmailUser, pass: gmailPass },
    connectionTimeout: 20000, greetingTimeout: 20000, socketTimeout: 40000, dnsTimeout: 10000, pool: true, maxConnections: 3, maxMessages: 50 });
  let sent = 0, failed = 0, lastError = "";
  try {
    const started = Date.now();
    for (const [to, group] of groups) {
      if (sent >= MAX_REMINDER_MAILS) break;
      if (Date.now() - started > 100_000) break; // stay inside the function's time limit; the retry run picks up the rest
      // Claim the rows first (only those still unstamped), so two overlapping runs or a double click never mail twice.
      const { data: claimed, error: claimErr } = await admin.from("bookings").update({ [col]: new Date().toISOString() }).in("id", group.map((r) => r.id)).is(col, null).select("id");
      if (claimErr || !claimed?.length) continue;
      const taken = new Set(claimed.map((c: { id: string }) => c.id));
      const list = group.filter((r) => taken.has(r.id));
      let subject: string, content: { html: string; text: string };
      let attachments: { filename: string; content: string; contentType: string }[] = [];
      const manage = `You can see or cancel bookings at <a href="${SITE}">${SITE}</a>. Replies to this mail reach the facility.`;
      if (action === "confirm" || action === "sweep") {
        subject = list.length > 1 ? "Your EM Facility bookings are confirmed" : "Your EM Facility booking is confirmed";
        content = wrap("Booking confirmed", "Your booking at the Divisional EM Facility is confirmed:", list, names,
          `Please bring your signed form's original if the facility asked for it, and arrive a few minutes early. If you cannot come, please cancel on the booking page so someone else can use the slot. The attached calendar file (booking.ics) adds the session to your calendar: open it on your phone or computer. ${manage}`);
        attachments = [{ filename: "booking.ics", content: buildIcs(list, names, false), contentType: "text/calendar; charset=utf-8; method=PUBLISH" }];
      } else if (action === "cancel") {
        subject = "Your EM Facility booking was cancelled";
        content = wrap("Booking cancelled", "This booking has been cancelled and the slot is open again:", list, names, `If this was a mistake, please book again on the site. Open the attached calendar file (cancelled.ics) to remove the session from your calendar. ${manage}`);
        attachments = [{ filename: "cancelled.ics", content: buildIcs(list, names, true), contentType: "text/calendar; charset=utf-8; method=CANCEL" }];
      } else {
        subject = list.length > 1 ? "Reminder: EM Facility sessions tomorrow" : "Reminder: your EM Facility session is tomorrow";
        content = wrap("Session reminder", "This is a reminder of your session at the Divisional EM Facility tomorrow:", list, names,
          `Please arrive a few minutes early. If you cannot come, please cancel on the booking page so someone else can use the slot. ${manage}`);
      }
      try {
        await transporter.sendMail({ from: `${fromName} <${gmailUser}>`, to, replyTo, subject, text: content.text, html: content.html, attachments });
        sent++;
      } catch (e) {
        failed++;
        // The mail did not go: give the rows back so the next run tries again.
        await admin.from("bookings").update({ [col]: null }).in("id", list.map((r) => r.id));
        lastError = e instanceof Error ? e.message : String(e);
        console.error("booking-mail send failed", lastError);
        if (/quota|limit|rate|too many|550|421|452|535|auth|credential/i.test(lastError)) break;
      }
    }
  } finally {
    try { transporter.close(); } catch { /* ignore */ }
  }
  return json({ ok: failed === 0, sent, failed });
};

const ALLOWED_ORIGINS = new Set([SITE, ...(Deno.env.get("ALLOWED_ORIGINS") ?? "").split(",").map((x) => x.trim()).filter(Boolean)]);
const originAllowed = (o: string) => ALLOWED_ORIGINS.has(o) || /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(o);
Deno.serve(async (request) => {
  let res: Response;
  try { res = await handler(request); }
  catch (e) { console.error("unhandled error", e instanceof Error ? e.message : String(e)); res = new Response(JSON.stringify({ error: "The service had an internal error. Please try again." }), { status: 500, headers: { "Content-Type": "application/json" } }); }
  const origin = request.headers.get("Origin") ?? "";
  const headers = new Headers(res.headers);
  if (origin && originAllowed(origin)) headers.set("Access-Control-Allow-Origin", origin);
  headers.set("Vary", "Origin");
  return new Response(res.body, { status: res.status, headers });
});
