// data-backup: a weekly emailed copy of the facility's data (bookings, PIs, holidays, settings), so it can be rebuilt if the
// database is ever damaged. The uploaded forms are handled by `retention`; this covers everything else.
//   - reads each table with the service role, writes one CSV per table into a zip with a restore note
//   - emails the zip to the admin; logs the run in data_backup_log (the watchdog checks it, Operator Console > System shows it)
// Called by pg_cron (header x-backup-secret) or by an operator from the console (Bearer token). Deploy with --no-verify-jwt.
// Secrets used: GMAIL_USER, GMAIL_APP_PASSWORD; optional BACKUP_EMAIL (default GMAIL_USER), MAIL_FROM_NAME.
// Never included: app_config (secrets), the Super User PIN and its attempt tables.
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import nodemailer from "npm:nodemailer@6.9.16";
import { Buffer } from "node:buffer";
import { zipSync } from "https://esm.sh/fflate@0.8.2";

const cors = { "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-backup-secret" };
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { ...cors, "Content-Type": "application/json" } });
const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);

const TABLES = [
  "bookings", "instruments", "pis", "pi_aliases", "holidays", "holiday_dismissals", "maintenance_slots", "super_users",
  "mail_recipients", "announcements", "polls", "poll_options", "poll_votes", "profiles", "booking_audit_logs",
];
const PAGE = 1000;
// Tables with an id column are read in a fixed order, so paging stays stable even while rows are being written.
const HAS_ID = new Set(["bookings", "booking_audit_logs", "mail_recipients", "poll_votes", "announcements", "polls", "poll_options", "pis", "profiles", "super_users", "instruments", "maintenance_slots"]);

const cell = (v: unknown) => {
  if (v === null || v === undefined) return "";
  const s = typeof v === "object" ? JSON.stringify(v) : String(v);
  return `"${s.replace(/"/g, '""')}"`;
};
function toCsv(rows: Record<string, unknown>[]): string {
  if (!rows.length) return "";
  const cols = [...new Set(rows.flatMap((r) => Object.keys(r)))];
  return [cols.map(cell).join(",")].concat(rows.map((r) => cols.map((c) => cell(r[c])).join(","))).join("\n");
}

async function readTable(name: string): Promise<{ rows: Record<string, unknown>[]; skipped?: string }> {
  const all: Record<string, unknown>[] = [];
  for (let from = 0; ; from += PAGE) {
    const q = admin.from(name).select("*");
    const { data, error } = await (HAS_ID.has(name) ? q.order("id") : q).range(from, from + PAGE - 1);
    if (error) {
      // a table this project never created is skipped; anything else is a real failure
      if (error.code === "42P01" || /does not exist|schema cache/i.test(error.message)) return { rows: [], skipped: "table not present" };
      throw new Error(`${name}: ${error.message}`);
    }
    all.push(...((data ?? []) as Record<string, unknown>[]));
    if (!data || data.length < PAGE) break;
  }
  return { rows: all };
}

async function runBackup(source: "schedule" | "manual") {
  const counts: Record<string, number> = {};
  const log = async (status: "ok" | "failed", bytes: number, note?: string) => {
    const { error } = await admin.from("data_backup_log").insert({ source, status, tables: counts, bytes, note: note ?? null });
    if (error) console.error("data_backup_log insert failed", error.message);
  };
  try {
    const gmailUser = Deno.env.get("GMAIL_USER") ?? "";
    const gmailPass = (Deno.env.get("GMAIL_APP_PASSWORD") ?? "").replace(/\s+/g, "");
    if (!gmailUser || !gmailPass) throw new Error("Mail is not set up");
    const to = (Deno.env.get("BACKUP_EMAIL") || gmailUser).trim();
    const fromName = (Deno.env.get("MAIL_FROM_NAME") ?? "Divisional EM Facility").replace(/["\r\n]/g, "");

    const files: Record<string, [Uint8Array, { level: 0 | 6 }]> = {};
    const enc = new TextEncoder();
    const skipped: string[] = [];
    for (const t of TABLES) {
      const { rows, skipped: why } = await readTable(t);
      if (why) { skipped.push(t); continue; }
      counts[t] = rows.length;
      files[`${t}.csv`] = [enc.encode("﻿" + toCsv(rows)), { level: 6 }];
    }
    const stamp = new Date(Date.now() + 5.5 * 3600000).toISOString().slice(0, 10);
    const manifest = ["table,rows"].concat(Object.entries(counts).map(([k, v]) => `${k},${v}`)).join("\n");
    files["manifest.csv"] = [enc.encode(manifest), { level: 6 }];
    files["README.txt"] = [enc.encode(
      `EM Facility data backup, ${stamp} (IST)\n\nOne CSV file per table. manifest.csv lists the row counts.\n` +
      `To restore: in the Supabase dashboard open Table Editor, choose the table, and use "Import data from CSV".\n` +
      `Restore in this order so references resolve: instruments, pis, pi_aliases, holidays, maintenance_slots, super_users, bookings, then the rest.\n` +
      `This file contains personal details (names, emails, phone numbers). Keep it private.\n` +
      `Not included: app secrets, the Super User PIN, and the uploaded forms (those are backed up separately by the clean-up mails).\n`), { level: 6 }];
    const zip = zipSync(files);
    if (zip.length > 20 * 1024 * 1024) throw new Error("The backup is larger than a mail can carry; ask for a storage-based backup");

    const transporter = nodemailer.createTransport({ host: "smtp.gmail.com", port: 465, secure: true, auth: { user: gmailUser, pass: gmailPass },
      connectionTimeout: 20000, greetingTimeout: 20000, socketTimeout: 60000, dnsTimeout: 10000 });
    try {
      await transporter.sendMail({
        from: `"${fromName}" <${gmailUser}>`, to, subject: `[EM Facility backup] data copy ${stamp}`,
        text: `Weekly copy of the facility data (${counts.bookings ?? 0} bookings, ${counts.pis ?? 0} PIs, ${counts.holidays ?? 0} holidays) is attached as a zip of CSV files.\n\n` +
          `Keep it somewhere safe; it contains personal details. It is only needed if the database is ever damaged. The README inside explains how to restore it.\n` +
          (skipped.length ? `\nTables not present and skipped: ${skipped.join(", ")}.\n` : ""),
        attachments: [{ filename: `em-facility-data-${stamp}.zip`, content: Buffer.from(zip), contentType: "application/zip" }],
      });
    } finally { try { transporter.close(); } catch { /* ignore */ } }
    await log("ok", zip.length, skipped.length ? `skipped: ${skipped.join(", ")}` : undefined);
    return { ok: true, tables: counts, bytes: zip.length };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    console.error("data-backup failed", msg);
    await log("failed", 0, msg.slice(0, 300));
    return { ok: false, error: msg };
  }
}

const handler = async (request: Request): Promise<Response> => {
  if (request.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (request.method !== "POST") return json({ error: "POST required" }, 405);
  let source: "schedule" | "manual" | null = null;
  const given = request.headers.get("x-backup-secret") || "";
  const { data: secretRow } = await admin.from("app_config").select("value").eq("key", "backup_secret").maybeSingle();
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
  const { error } = await admin.from("data_backup_log").select("id").limit(1);
  if (error) return json({ error: "The backup tables are not set up yet. Run supabase/data_backup.sql." }, 400);
  const result = await runBackup(source);
  return json(result, result.ok ? 200 : 502);
};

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
