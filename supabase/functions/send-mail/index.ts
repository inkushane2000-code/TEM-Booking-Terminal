// send-mail: operators broadcast a notification to the facility mailing list through Gmail.
// Secrets (set with `supabase secrets set`, never in the browser):
//   GMAIL_USER          the Gmail / Google Workspace address that sends the mail
//   GMAIL_APP_PASSWORD  a 16-character Google "App password" for that address
//   MAIL_FROM_NAME      optional display name (default "Divisional EM Facility")
//   MAIL_REPLY_TO       optional reply-to address (default: GMAIL_USER)
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { SMTPClient } from "https://deno.land/x/denomailer@1.6.0/mod.ts";

const cors = { "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type" };
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { ...cors, "Content-Type": "application/json" } });

const BATCH = 40; // recipients per message (sent as BCC so nobody sees the others)
const MAX_RECIPIENTS = 400; // per send
const DAILY_LIMIT = 450; // Gmail allows ~500 messages a day on a normal account; stay under it across all sends
const MIN_GAP_SECONDS = 60; // minimum time between two broadcasts (stops double clicks and loops)
const EMAIL_RE = /^[^\s@,;<>"]+@[^\s@,;<>"]+\.[^\s@,;<>"]+$/;

const escapeHtml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

function toHtml(body: string): string {
  const safe = escapeHtml(body).replace(/(https?:\/\/[^\s<]+)/g, '<a href="$1">$1</a>').replace(/\r?\n/g, "<br>");
  return `<div style="font-family:Arial,Helvetica,sans-serif;font-size:15px;line-height:1.55;color:#1c2333;max-width:640px">${safe}` +
    `<hr style="border:none;border-top:1px solid #dfe3ee;margin:24px 0 12px">` +
    `<div style="font-size:12.5px;color:#5a6380">Divisional Electron Microscopy Facility · Division of Biological Sciences · Indian Institute of Science, Bengaluru</div></div>`;
}

const handler = async (request: Request): Promise<Response> => {
  if (request.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (request.method !== "POST") return json({ error: "POST required" }, 405);
  const { action, subject, body } = await request.json().catch(() => ({}));
  const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);

  // Operators only: a signed-in, non-anonymous user whose profile role is operator/admin.
  const token = (request.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "");
  let actor: { id: string; email: string | null } | null = null;
  if (token) {
    const { data } = await admin.auth.getUser(token);
    const user = data?.user;
    if (user && !user.is_anonymous) {
      const { data: profile } = await admin.from("profiles").select("role").eq("id", user.id).maybeSingle();
      if (profile?.role === "operator" || profile?.role === "admin") actor = { id: user.id, email: user.email ?? null };
    }
  }
  if (!actor) return json({ error: "Unauthorized" }, 401);

  const gmailUser = Deno.env.get("GMAIL_USER") ?? "";
  const gmailPass = (Deno.env.get("GMAIL_APP_PASSWORD") ?? "").replace(/\s+/g, "");
  const configured = !!gmailUser && !!gmailPass;
  if (action === "status") return json({ configured, from: configured ? gmailUser : null });
  if (action !== "send" && action !== "test") return json({ error: "Unknown action" }, 400);
  if (!configured) return json({ error: "Mail is not set up yet. Add the GMAIL_USER and GMAIL_APP_PASSWORD secrets (see supabase/MAIL_SETUP.md)." }, 503);

  const subj = typeof subject === "string" ? subject.trim() : "";
  const text = typeof body === "string" ? body.trim() : "";
  if (/[\r\n]/.test(subj)) return json({ error: "The subject must be a single line." }, 400);
  if (!subj || subj.length > 150) return json({ error: "Enter a subject (up to 150 characters)." }, 400);
  if (!text || text.length > 10000) return json({ error: "Enter a message (up to 10,000 characters)." }, 400);

  let recipients: string[];
  if (action === "test") {
    if (!actor.email) return json({ error: "Your operator account has no email address to send the test to." }, 400);
    recipients = [actor.email];
  } else {
    const { data, error } = await admin.from("mail_recipients").select("email").eq("active", true).eq("selected", true).order("created_at");
    if (error) {
      console.error("send-mail list error", error.message);
      return json({ error: /mail_recipients|selected/i.test(error.message) ? "The mailing tables are not set up yet. Run supabase/mailing.sql and supabase/mail_pi_list.sql." : "Could not read the mailing list." }, 400);
    }
    recipients = [...new Set((data || []).map((r) => String(r.email).trim().toLowerCase()).filter((e) => EMAIL_RE.test(e)))];
    if (!recipients.length) return json({ error: "No recipients are ticked. Tick at least one person in the mailing list." }, 400);
    if (recipients.length > MAX_RECIPIENTS) return json({ error: `The list has ${recipients.length} recipients; the limit is ${MAX_RECIPIENTS} per send.` }, 400);
  }

  // Cumulative guard: Gmail's daily quota is shared by every send, tests included.
  {
    const since = new Date(Date.now() - 24 * 3600 * 1000).toISOString();
    const { data: recent, error: recentError } = await admin.from("mail_log").select("recipients,kind,created_at").gte("created_at", since);
    if (recentError) { console.error("send-mail log read failed", recentError.message); return json({ error: "Could not check today's sending total. Try again shortly." }, 500); }
    let usedToday = (recent || []).reduce((n, r) => n + (r.recipients || 0), 0);
    // Gmail's quota is shared with the booking mails (confirmation, cancellation, reminder); count those too (an upper bound: one mail can cover several bookings).
    for (const col of ["confirm_mail_at", "cancel_mail_at", "remind_mail_at"]) {
      const { count } = await admin.from("bookings").select("id", { count: "exact", head: true }).gte(col, since);
      usedToday += count || 0;
    }
    if (usedToday + recipients.length > DAILY_LIMIT) {
      return json({ error: `Gmail's daily limit would be exceeded: ${usedToday} already sent in the last 24 hours, and this send adds ${recipients.length} (limit ${DAILY_LIMIT}). Untick some people or wait.` }, 429);
    }
    if (action === "send") {
      const last = (recent || []).filter((r) => r.kind === "broadcast").map((r) => Date.parse(r.created_at)).sort((a, b) => b - a)[0];
      if (last && Date.now() - last < MIN_GAP_SECONDS * 1000) return json({ error: "A message was sent a moment ago. Wait a minute before sending another." }, 429);
    }
  }

  const fromName = (Deno.env.get("MAIL_FROM_NAME") ?? "Divisional EM Facility").replace(/["\r\n]/g, "");
  const replyTo = Deno.env.get("MAIL_REPLY_TO") || gmailUser;
  const client = new SMTPClient({ connection: { hostname: "smtp.gmail.com", port: 465, tls: true, auth: { username: gmailUser, password: gmailPass } } });
  let sent = 0, failed = 0, lastError = "";
  try {
    for (let i = 0; i < recipients.length; i += BATCH) {
      const batch = recipients.slice(i, i + BATCH);
      try {
        await client.send({
          from: `${fromName} <${gmailUser}>`,
          to: action === "test" ? batch : [gmailUser],
          bcc: action === "test" ? undefined : batch,
          replyTo,
          subject: subj,
          content: text,
          html: toHtml(text),
        });
        sent += batch.length;
      } catch (e) {
        failed += batch.length;
        lastError = e instanceof Error ? e.message : String(e);
        console.error("send-mail batch failed", lastError);
        // Stop on quota / rate / auth errors; retrying the remaining batches only makes it worse.
        if (/quota|limit|rate|too many|550|421|452|535|auth|credential/i.test(lastError)) {
          failed += recipients.length - i - batch.length;
          break;
        }
      }
    }
  } finally {
    try { await client.close(); } catch { /* ignore */ }
  }

  const { error: logError } = await admin.from("mail_log").insert({
    subject: subj, body: text, recipients: sent, failed, kind: action === "test" ? "test" : "broadcast",
    sent_by: actor.id, sent_by_email: actor.email,
  });
  if (logError) console.error("send-mail log insert failed", logError.message);
  if (!sent) return json({ error: /auth|535|credential|password/i.test(lastError) ? "Gmail rejected the sign-in. Check GMAIL_USER and the App password." : "Could not send. Gmail did not accept the message; see the Supabase function logs." }, 502);
  return json({ ok: true, sent, failed });
};

// CORS: only the facility site (and localhost for development) may call this from a browser.
const ALLOWED_ORIGINS = new Set(["https://tem-booking-page-tapo.onrender.com", ...(Deno.env.get("ALLOWED_ORIGINS") ?? "").split(",").map((x) => x.trim()).filter(Boolean)]);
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
