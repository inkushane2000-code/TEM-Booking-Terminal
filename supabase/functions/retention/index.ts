// retention: weekly clean-up of old user forms and junk uploads, with an emailed backup first.
//   1. find forms whose bookings are all older than RETENTION days (default 60) and uploads no booking uses
//   2. email every one of them to the admin (a booking list as CSV + the files, split into <=17 MB mails)
//   3. only if every backup mail was accepted: delete the files and mark the bookings' form as "expired"
// Called by pg_cron (header x-retention-secret) or by an operator from the console (Bearer token).
// Deploy with --no-verify-jwt: this function checks the secret / operator token itself.
// Secrets used: GMAIL_USER, GMAIL_APP_PASSWORD (as send-mail); optional BACKUP_EMAIL (default: GMAIL_USER).
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import nodemailer from "npm:nodemailer@6.9.16";
import { Buffer } from "node:buffer";
import { zipSync } from "https://esm.sh/fflate@0.8.2";

const cors = { "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-retention-secret" };
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { ...cors, "Content-Type": "application/json" } });

const BUCKET = "signed-forms";
const PART_BYTES = 5 * 1024 * 1024; // raw bytes per mail: small, because Edge Functions have tight memory/CPU limits
const MAX_MAILS_PER_RUN = 2; // per call; the console button calls again until nothing is left, the schedule runs daily

type Row = { kind: string; path: string; size: number; uploaded: string | null; booking_codes: string | null; session_from: string | null; session_to: string | null; users: string | null };

const csvCell = (v: unknown) => `"${String(v ?? "").replace(/"/g, '""')}"`;
const fileLabel = (p: string) => p.split("/").pop() ?? p;
const mb = (n: number) => (n / 1048576).toFixed(1) + " MB";

const handler = async (request: Request): Promise<Response> => {
  if (request.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (request.method !== "POST") return json({ error: "POST required" }, 405);
  const { action } = await request.json().catch(() => ({}));
  const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);

  // Who is calling: the schedule (secret) or a signed-in operator.
  let source: "schedule" | "manual" | null = null;
  const given = request.headers.get("x-retention-secret") || "";
  if (given) {
    const { data } = await admin.from("app_config").select("value").eq("key", "retention_secret").maybeSingle();
    if (data?.value && given === data.value) source = "schedule";
  }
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
  if (action !== "preview" && action !== "run") return json({ error: "Unknown action" }, 400);

  const { data: cfg } = await admin.from("app_config").select("value").eq("key", "retention_days").maybeSingle();
  const days = Math.min(Math.max(parseInt(cfg?.value ?? "60", 10) || 60, 30), 3650);

  const { data: rows, error } = await admin.rpc("retention_candidates", { p_days: days, p_orphan_days: 2 });
  if (error) {
    console.error("retention_candidates failed", error.message);
    return json({ error: "The clean-up tables are not set up yet. Run supabase/retention.sql." }, 400);
  }
  const all: Row[] = rows ?? [];
  // Group into mails of ~PART_BYTES, at most MAX_MAILS_PER_RUN of them per call.
  const parts: Row[][] = [];
  {
    let cur: Row[] = [], size = 0;
    for (const r of all) {
      if (cur.length && size + (r.size || 0) > PART_BYTES) {
        parts.push(cur); cur = []; size = 0;
        if (parts.length >= MAX_MAILS_PER_RUN) break;
      }
      cur.push(r); size += r.size || 0;
    }
    if (cur.length && parts.length < MAX_MAILS_PER_RUN) parts.push(cur);
  }
  const batch = parts.flat();
  const bytes = batch.reduce((n, r) => n + (r.size || 0), 0);
  const summary = {
    retention_days: days,
    found: all.length,
    this_run: batch.length,
    remaining: all.length - batch.length,
    bytes,
    expired_forms: batch.filter((r) => r.kind === "expired_form").length,
    orphan_uploads: batch.filter((r) => r.kind === "orphan_upload").length,
  };
  if (action === "preview") return json({ ok: true, preview: true, ...summary });

  const log = async (status: string, extra: { backup_mails?: number; files_deleted?: number; note?: string }) => {
    const { error: e } = await admin.from("retention_log").insert({
      source, retention_days: days, files_found: batch.length, bytes_found: bytes, status,
      backup_mails: extra.backup_mails ?? 0, files_deleted: extra.files_deleted ?? 0, note: extra.note ?? null,
    });
    if (e) console.error("retention_log insert failed", e.message);
  };
  if (!batch.length) { await log("nothing_to_do", {}); return json({ ok: true, ...summary, deleted: 0, mails: 0 }); }

  const gmailUser = Deno.env.get("GMAIL_USER") ?? "";
  const gmailPass = (Deno.env.get("GMAIL_APP_PASSWORD") ?? "").replace(/\s+/g, "");
  if (!gmailUser || !gmailPass) { await log("backup_failed", { note: "Mail is not set up" }); return json({ error: "Mail is not set up, so nothing was deleted." }, 503); }
  const to = (Deno.env.get("BACKUP_EMAIL") || gmailUser).trim();
  const fromName = (Deno.env.get("MAIL_FROM_NAME") ?? "Divisional EM Facility").replace(/["\r\n]/g, "");

  // ---- 1. Backup mails (nothing is deleted unless all of them are accepted) ----
  const csvFor = (rows: Row[]) => ["Kind,File,Size,Uploaded,Booking codes,Session from,Session to,Users"]
    .concat(rows.map((r) => [r.kind, fileLabel(r.path), mb(r.size || 0), r.uploaded ?? "", r.booking_codes ?? "", r.session_from ?? "", r.session_to ?? "", r.users ?? ""].map(csvCell).join(",")))
    .join("\n");
  const stamp = new Date().toISOString().slice(0, 10);

  // nodemailer streams attachments efficiently; the denomailer library wrote every 75-character line as a separate
  // call, which exceeded the Edge Function CPU limit (HTTP 546) even for 5 MB.
  const transporter = nodemailer.createTransport({ host: "smtp.gmail.com", port: 465, secure: true, auth: { user: gmailUser, pass: gmailPass },
    connectionTimeout: 20000, greetingTimeout: 20000, socketTimeout: 60000, dnsTimeout: 10000 });
  let stage = "start";
  let mails = 0;
  try {
    stage = "smtp-verify";
    await transporter.verify();
    for (let i = 0; i < parts.length; i++) {
      stage = `download part ${i + 1}`;
      // One zip per mail: the files are PDFs/photos (already compressed), so they are stored as they are,
      // and the zip carries its own index.csv. The zip keeps each mail to a single tidy attachment.
      const entries: Record<string, [Uint8Array, { level: 0 | 6 }]> = {};
      const missing: string[] = [];
      let n = 0;
      for (const r of parts[i]) {
        const dl = await admin.storage.from(BUCKET).download(r.path);
        if (dl.error || !dl.data) {
          // A file that really does not exist cannot be backed up; any other failure stops the run before deleting anything.
          if (/not found|does not exist|404/i.test(String(dl.error?.message ?? "") + String((dl.error as { statusCode?: string } | null)?.statusCode ?? ""))) { missing.push(fileLabel(r.path)); continue; }
          throw new Error(`Could not read ${fileLabel(r.path)} for the backup: ${dl.error?.message ?? "no data"}`);
        }
        n++;
        const name = `${String(n).padStart(2, "0")}-${(r.booking_codes ?? "unattached").split(",")[0].trim()}-${fileLabel(r.path).replace(/^[0-9a-f-]{36}-/, "")}`.replace(/[\\/:*?"<>|]/g, "_").slice(0, 120);
        entries[name] = [new Uint8Array(await dl.data.arrayBuffer()), { level: 0 }];
      }
      entries["index.csv"] = [new TextEncoder().encode(csvFor(parts[i])), { level: 6 }];
      stage = `zip part ${i + 1}`;
      const zip = zipSync(entries);
      stage = `send part ${i + 1}`;
      const attachments = [{ filename: `em-facility-backup-${stamp}-part${i + 1}of${parts.length}.zip`, content: Buffer.from(zip), contentType: "application/zip" }];
      const text =
        `Backup before automatic deletion (part ${i + 1} of ${parts.length}).\n\n` +
        `Files in the zip: ${parts[i].length}${missing.length ? ` (${missing.length} could not be read and are not in the zip: ${missing.join(", ")})` : ""}\n` +
        `Run summary: ${summary.expired_forms} user forms older than ${days} days after their session, and ${summary.orphan_uploads} uploads not used by any booking; ${mb(bytes)} in total.\n` +
        `The files are deleted from storage only after every part of this backup has been sent. The booking records stay; their form shows as removed.\n` +
        `\nThe attached zip contains the files and an index.csv listing each file with its booking codes and users. To restore a form, unzip it and upload the file again.\n`;
      await transporter.sendMail({
        from: `"${fromName}" <${gmailUser}>`, to, subject: `[EM Facility backup] forms to be deleted (${i + 1}/${parts.length})`,
        text, attachments,
      });
      mails++;
    }
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    console.error("retention backup failed", msg);
    await log("backup_failed", { backup_mails: mails, note: `${stage}: ${msg}`.slice(0, 300) });
    return json({ error: `The backup mail could not be sent (${stage}), so nothing was deleted.` }, 502);
  } finally {
    try { transporter.close(); } catch { /* ignore */ }
  }

  // ---- 2. Delete the files, then mark the bookings ----
  const paths = batch.map((r) => r.path);
  let deleted = 0;
  for (let i = 0; i < paths.length; i += 50) {
    const chunk = paths.slice(i, i + 50);
    const { data, error: rmErr } = await admin.storage.from(BUCKET).remove(chunk);
    if (rmErr) { console.error("retention remove failed", rmErr.message); await log("delete_failed", { backup_mails: mails, files_deleted: deleted, note: rmErr.message.slice(0, 300) }); return json({ error: "The backup was sent but some files could not be deleted.", deleted }, 500); }
    deleted += (data ?? []).length;
  }
  const { error: finishErr } = await admin.rpc("retention_finish", { p_paths: paths });
  if (finishErr) console.error("retention_finish failed", finishErr.message);
  await log("ok", { backup_mails: mails, files_deleted: deleted, note: all.length > batch.length ? `${all.length - batch.length} more waiting for the next run` : undefined });
  return json({ ok: true, ...summary, mails, deleted });
};

// CORS: only the facility site (and localhost for development) may call this from a browser.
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
