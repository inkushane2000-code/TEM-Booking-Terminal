// watchdog: checks that every automated job and mail is working, and emails the admin when something is wrong.
//   - database checks (schedules, confirmation / reminder mails, backup + clean-up, holiday sync) come from public.watchdog_checks()
//   - plus: can the facility Gmail log in, and is the public site answering
//   - result goes to watchdog_log (shown in Operator Console > Mail); problems are emailed (same problem set at most once per 20 h);
//     on Monday mornings a short "all running" mail is sent as a sign of life.
// Called by pg_cron (header x-watchdog-secret) or by an operator from the console (Bearer token). Deploy with --no-verify-jwt.
// Secrets used: GMAIL_USER, GMAIL_APP_PASSWORD; optional BACKUP_EMAIL (default GMAIL_USER), MAIL_FROM_NAME.
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import nodemailer from "npm:nodemailer@6.9.16";

const cors = { "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-watchdog-secret" };
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { ...cors, "Content-Type": "application/json" } });
const SITE = "https://tem-booking-page-tapo.onrender.com/";
const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);

type Check = { key: string; label: string; status: "ok" | "warn" | "fail"; detail: string };

const handler = async (request: Request): Promise<Response> => {
  if (request.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (request.method !== "POST") return json({ error: "POST required" }, 405);

  let source: "schedule" | "manual" | null = null;
  const given = request.headers.get("x-watchdog-secret") || "";
  const { data: secretRow } = await admin.from("app_config").select("value").eq("key", "watchdog_secret").maybeSingle();
  if (given && secretRow?.value && given === secretRow.value) source = "schedule";
  if (!source) {
    const token = (request.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "");
    if (token) {
      const { data } = await admin.auth.getUser(token);
      const user = data?.user;
      if (user && !user.is_anonymous) {
        const { data: profile } = await admin.from("profiles").select("role").eq("id", user.id).maybeSingle();
        if (profile?.role === "operator" || profile?.role === "admin") source = "manual";
      }
    }
  }
  if (!source) return json({ error: "Unauthorized" }, 401);

  // ---- database checks ----
  const { data: dbChecks, error } = await admin.rpc("watchdog_checks");
  if (error) return json({ error: "The watchdog tables are not set up yet. Run supabase/watchdog.sql." }, 400);
  const checks: Check[] = (dbChecks ?? []) as Check[];

  // ---- Gmail login ----
  const gmailUser = Deno.env.get("GMAIL_USER") ?? "";
  const gmailPass = (Deno.env.get("GMAIL_APP_PASSWORD") ?? "").replace(/\s+/g, "");
  const transporter = gmailUser && gmailPass
    ? nodemailer.createTransport({ host: "smtp.gmail.com", port: 465, secure: true, auth: { user: gmailUser, pass: gmailPass }, connectionTimeout: 15000, greetingTimeout: 15000, socketTimeout: 30000 })
    : null;
  let smtpOk = false;
  if (!transporter) checks.push({ key: "gmail", label: "Facility Gmail", status: "fail", detail: "mail is not set up" });
  else {
    try { await transporter.verify(); smtpOk = true; checks.push({ key: "gmail", label: "Facility Gmail login", status: "ok", detail: "can sign in and send" }); }
    catch (e) { checks.push({ key: "gmail", label: "Facility Gmail login", status: "fail", detail: String(e instanceof Error ? e.message : e).slice(0, 150) }); }
  }

  // ---- public site ----
  try {
    const res = await fetch(SITE, { signal: AbortSignal.timeout(30000), headers: { "User-Agent": "em-facility-watchdog" } });
    checks.push({ key: "site", label: "Public booking site", status: res.ok ? "ok" : "fail", detail: res.ok ? "answering" : `HTTP ${res.status}` });
  } catch (e) {
    checks.push({ key: "site", label: "Public booking site", status: "fail", detail: String(e instanceof Error ? e.message : e).slice(0, 100) });
  }

  const fails = checks.filter((c) => c.status === "fail");
  const warns = checks.filter((c) => c.status === "warn");
  const status = fails.length ? "fail" : warns.length ? "warn" : "ok";
  const signature = fails.map((c) => c.key + ":" + c.detail).sort().join("|");

  // ---- decide whether to email ----
  const ist = new Date(Date.now() + 5.5 * 3600000);
  const mondayMorning = source === "schedule" && ist.getUTCDay() === 1 && ist.getUTCHours() < 12;
  let emailed = false, note: string | undefined;
  let sendMail = false;
  if (fails.length && source === "schedule") {
    const { data: prev } = await admin.from("watchdog_log").select("checks,emailed,ran_at").eq("emailed", true).gte("ran_at", new Date(Date.now() - 20 * 3600000).toISOString()).order("ran_at", { ascending: false }).limit(1);
    const prevSig = prev?.[0] ? ((prev[0].checks as Check[]) ?? []).filter((c) => c.status === "fail").map((c) => c.key + ":" + c.detail).sort().join("|") : null;
    sendMail = prevSig !== signature;
  } else if (mondayMorning) sendMail = true;

  if (sendMail) {
    if (!transporter || !smtpOk) note = "could not email the alert (Gmail login is failing); see the Operator Console";
    else {
      const to = (Deno.env.get("BACKUP_EMAIL") || gmailUser).trim();
      const fromName = (Deno.env.get("MAIL_FROM_NAME") ?? "Divisional EM Facility").replace(/["\r\n]/g, "");
      const line = (c: Check) => `  [${c.status === "ok" ? "OK" : c.status === "warn" ? "CHECK" : "PROBLEM"}] ${c.label}: ${c.detail}`;
      const text = (fails.length
        ? `The automatic check found ${fails.length} problem${fails.length === 1 ? "" : "s"}:\n\n${fails.map(line).join("\n")}\n\n`
        : `Weekly sign of life: every automatic job is running.\n\n`) +
        (warns.length ? `Worth a look:\n${warns.map(line).join("\n")}\n\n` : "") +
        `All checks:\n${checks.map(line).join("\n")}\n\nOpen Operator Console > Mail to see the history and to run the check again.`;
      try {
        await transporter.sendMail({ from: `"${fromName}" <${gmailUser}>`, to, subject: fails.length ? `[EM Facility check] ${fails.length} problem${fails.length === 1 ? "" : "s"}` : `[EM Facility check] all running`, text });
        emailed = true;
      } catch (e) { note = "alert mail failed: " + String(e instanceof Error ? e.message : e).slice(0, 120); }
    }
  }
  try { transporter?.close(); } catch { /* ignore */ }

  await admin.from("watchdog_log").insert({ source, status, checks, emailed, note: note ?? null });
  await admin.from("watchdog_log").delete().lt("ran_at", new Date(Date.now() - 90 * 86400000).toISOString());
  return json({ ok: true, status, emailed, checks, note });
};

const ALLOWED_ORIGINS = new Set(["https://tem-booking-page-tapo.onrender.com", ...(Deno.env.get("ALLOWED_ORIGINS") ?? "").split(",").map((x) => x.trim()).filter(Boolean)]);
const originAllowed = (o: string) => ALLOWED_ORIGINS.has(o) || /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(o);
Deno.serve(async (request) => {
  const res = await handler(request);
  const origin = request.headers.get("Origin") ?? "";
  const headers = new Headers(res.headers);
  if (origin && originAllowed(origin)) headers.set("Access-Control-Allow-Origin", origin);
  headers.set("Vary", "Origin");
  return new Response(res.body, { status: res.status, headers });
});
