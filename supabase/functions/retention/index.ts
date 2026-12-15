// retention: weekly clean-up of old user forms and junk uploads, with an emailed backup first.
//   1. find forms whose bookings are all older than RETENTION days (default 60) and uploads no booking uses
//   2. email every one of them to the admin (a booking list as CSV + the files, split into <=17 MB mails)
//   3. only if every backup mail was accepted: delete the files and mark the bookings' form as "expired"
// Called by pg_cron (header x-retention-secret) or by an operator from the console (Bearer token).
// A run answers at once and works in the background (EdgeRuntime.waitUntil); while files remain it starts the next
// small batch itself, so one click or one nightly call clears a backlog. Progress is in retention_log.
// Deploy with --no-verify-jwt: this function checks the secret / operator token itself.
// Secrets used: GMAIL_USER, GMAIL_APP_PASSWORD (as send-mail); optional BACKUP_EMAIL (default: GMAIL_USER).
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import nodemailer from "npm:nodemailer@6.9.16";
import { Buffer } from "node:buffer";
import { zipSync } from "https://esm.sh/fflate@0.8.2";

const cors = { "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-retention-secret" };
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { ...cors, "Content-Type": "application/json" } });

const BUCKET = "signed-forms";
const PART_BYTES = 3 * 1024 * 1024; // raw bytes per mail: small, because Edge Functions have tight memory/CPU limits
const MAX_MAILS_PER_RUN = 1; // one mail per invocation; the function starts the next batch itself
const MAX_CHAIN = 60; // safety stop for the self-started batches
const LOCK_MINUTES = 8;

type Row = { kind: string; path: string; size: number; uploaded: string | null; booking_codes: string | null; session_from: string | null; session_to: string | null; users: string | null };

const csvCell = (v: unknown) => `"${String(v ?? "").replace(/"/g, '""')}"`;
const fileLabel = (p: string) => p.split("/").pop() ?? p;
const mb = (n: number) => (n / 1048576).toFixed(1) + " MB";

// deno-lint-ignore no-explicit-any
declare const EdgeRuntime: any;

const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);

// Monthly rule (kept in step with public.retention_cutoff in supabase/retention_monthly.sql): a month's forms are
// removed on the 15th of the month after next (December -> 15 February). Returns the first day that is still kept.
function cutoffDate(): string {
  const ist = new Date(Date.now() + 5.5 * 3600000); // IST wall clock
  const back = ist.getUTCDate() >= 15 ? 1 : 2;
  return new Date(Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth() - back, 1)).toISOString().slice(0, 10);
}
async function getDays(): Promise<number> { return 0; } // unused by the database function now; kept for the log column

// Group the due files into mails of ~PART_BYTES, at most MAX_MAILS_PER_RUN of them per invocation.
function plan(all: Row[]): Row[][] {
  const parts: Row[][] = [];
  let cur: Row[] = [], size = 0;
  for (const r of all) {
    if (cur.length && size + (r.size || 0) > PART_BYTES) {
      parts.push(cur); cur = []; size = 0;
      if (parts.length >= MAX_MAILS_PER_RUN) return parts;
    }
    cur.push(r); size += r.size || 0;
  }
  if (cur.length && parts.length < MAX_MAILS_PER_RUN) parts.push(cur);
  return parts;
}

// Only one batch at a time (a stale lock older than LOCK_MINUTES is taken over).
async function takeLock(): Promise<boolean> {
  const now = Date.now();
  const { data } = await admin.from("app_config").select("value").eq("key", "retention_lock").maybeSingle();
  if (data?.value && now - Date.parse(data.value) < LOCK_MINUTES * 60000) return false;
  const { error } = await admin.from("app_config").upsert({ key: "retention_lock", value: new Date(now).toISOString() });
  return !error;
}
const dropLock = async () => { await admin.from("app_config").delete().eq("key", "retention_lock"); };

type Outcome = { progress: boolean; remaining: number };

// One batch: back up -> delete. Returns whether the chain should go on.
async function runBatch(source: "schedule" | "manual"): Promise<Outcome> {
  const days = await getDays();
  const { data: rows, error } = await admin.rpc("retention_candidates", { p_days: days, p_orphan_days: 2 });
  if (error) { console.error("retention_candidates failed", error.message); return { progress: false, remaining: 0 }; }
  const all: Row[] = rows ?? [];
  const parts = plan(all);
  const batch = parts.flat();
  const bytes = batch.reduce((n, r) => n + (r.size || 0), 0);
  const remaining = all.length - batch.length;

  const log = async (status: string, extra: { backup_mails?: number; files_deleted?: number; note?: string }) => {
    const { error: e } = await admin.from("retention_log").insert({
      source, retention_days: days, files_found: batch.length, bytes_found: bytes, status,
      backup_mails: extra.backup_mails ?? 0, files_deleted: extra.files_deleted ?? 0, note: extra.note ?? null,
    });
    if (e) console.error("retention_log insert failed", e.message);
  };
  if (!batch.length) { if (source === "manual") await log("nothing_to_do", {}); return { progress: false, remaining: 0 }; }

  const gmailUser = Deno.env.get("GMAIL_USER") ?? "";
  const gmailPass = (Deno.env.get("GMAIL_APP_PASSWORD") ?? "").replace(/\s+/g, "");
  if (!gmailUser || !gmailPass) { await log("backup_failed", { note: "Mail is not set up" }); return { progress: false, remaining }; }
  const to = (Deno.env.get("BACKUP_EMAIL") || gmailUser).trim();
  const fromName = (Deno.env.get("MAIL_FROM_NAME") ?? "Divisional EM Facility").replace(/["\r\n]/g, "");

  // ---- 1. Backup mail (nothing is deleted unless it was accepted) ----
  const csvFor = (rs: Row[]) => ["Kind,File,Size,Uploaded,Booking codes,Session from,Session to,Users"]
    .concat(rs.map((r) => [r.kind, fileLabel(r.path), mb(r.size || 0), r.uploaded ?? "", r.booking_codes ?? "", r.session_from ?? "", r.session_to ?? "", r.users ?? ""].map(csvCell).join(",")))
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
      // and the zip carries its own index.csv.
      const entries: Record<string, [Uint8Array, { level: 0 | 6 }]> = {};
      const missing: string[] = [];
      let n = 0;
      for (const r of parts[i]) {
        const dl = await admin.storage.from(BUCKET).download(r.path);
        if (dl.error || !dl.data) {
          // A file that really does not exist cannot be backed up; any other failure stops the batch before deleting anything.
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
      const attachments = [{ filename: `em-facility-backup-${stamp}-${Date.now().toString(36)}.zip`, content: Buffer.from(zip), contentType: "application/zip" }];
      const text =
        `Backup before automatic deletion.\n\n` +
        `Files in the zip: ${parts[i].length}${missing.length ? ` (${missing.length} could not be read and are not in the zip: ${missing.join(", ")})` : ""}; ${mb(bytes)}.\n` +
        `These are user forms from sessions before ${cutoffDate()} (a month\'s forms are removed on the 15th of the month after next), or uploads not used by any booking. They are deleted from storage only after this mail was accepted. The booking records stay; their form shows as removed.\n` +
        `\nThe attached zip contains the files and an index.csv listing each file with its booking codes and users. To restore a form, unzip it and upload the file again.\n` +
        (remaining > 0 ? `\n${remaining} more files are waiting; further backup mails follow.\n` : "");
      await transporter.sendMail({
        from: `"${fromName}" <${gmailUser}>`, to, subject: `[EM Facility backup] forms deleted from storage (${parts[i].length} files)`,
        text, attachments,
      });
      mails++;
    }
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    console.error("retention backup failed", msg);
    await log("backup_failed", { backup_mails: mails, note: `${stage}: ${msg}`.slice(0, 300) });
    return { progress: false, remaining };
  } finally {
    try { transporter.close(); } catch { /* ignore */ }
  }

  // ---- 2. Delete the files; only files that are really gone are marked as removed ----
  const gone: string[] = [];
  const stuck: string[] = [];
  for (let i = 0; i < batch.length; i += 50) {
    const chunk = batch.slice(i, i + 50).map((r) => r.path);
    const { data, error: rmErr } = await admin.storage.from(BUCKET).remove(chunk);
    if (rmErr) { console.error("retention remove failed", rmErr.message); }
    const removed = new Set((data ?? []).map((o: { name: string }) => o.name));
    for (const path of chunk) {
      if (removed.has(path)) { gone.push(path); continue; }
      // Not reported as removed: confirm whether it still exists before counting it.
      const folder = path.split("/").slice(0, -1).join("/");
      const { data: listed } = await admin.storage.from(BUCKET).list(folder, { search: path.split("/").pop() });
      if (!(listed ?? []).some((o: { name: string }) => o.name === path.split("/").pop())) gone.push(path);
      else stuck.push(fileLabel(path));
    }
  }
  if (gone.length) {
    const { error: finishErr } = await admin.rpc("retention_finish", { p_paths: gone });
    if (finishErr) console.error("retention_finish failed", finishErr.message);
  }
  const note = [
    stuck.length ? `${stuck.length} file(s) could not be deleted: ${stuck.join(", ").slice(0, 150)}` : "",
    remaining > 0 ? `${remaining} more waiting` : "",
  ].filter(Boolean).join(" · ") || undefined;
  await log(stuck.length && !gone.length ? "delete_failed" : "ok", { backup_mails: mails, files_deleted: gone.length, note });
  return { progress: gone.length > 0, remaining: remaining + stuck.length };
}

async function chain(source: "schedule" | "manual", depth: number, secret: string) {
  if (!(await takeLock())) return;
  let out: Outcome = { progress: false, remaining: 0 };
  try { out = await runBatch(source); }
  catch (e) { console.error("retention batch crashed", e instanceof Error ? e.message : String(e)); }
  finally { await dropLock(); }
  if (out.progress && out.remaining > 0 && depth < MAX_CHAIN) {
    // Start the next batch as a new invocation (its own time and memory budget).
    await fetch(Deno.env.get("SUPABASE_URL")! + "/functions/v1/retention", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-retention-secret": secret, "x-retention-depth": String(depth + 1), "x-retention-source": source },
      body: JSON.stringify({ action: "run" }),
    }).catch((e) => console.error("retention chain call failed", e instanceof Error ? e.message : String(e)));
  }
}

const handler = async (request: Request): Promise<Response> => {
  if (request.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (request.method !== "POST") return json({ error: "POST required" }, 405);
  const { action } = await request.json().catch(() => ({}));

  // Who is calling: the schedule or a chained batch (secret) or a signed-in operator.
  let source: "schedule" | "manual" | null = null;
  const given = request.headers.get("x-retention-secret") || "";
  const { data: secretRow } = await admin.from("app_config").select("value").eq("key", "retention_secret").maybeSingle();
  const secret = secretRow?.value ?? "";
  if (given && secret && given === secret) source = request.headers.get("x-retention-source") === "manual" ? "manual" : "schedule";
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

  const days = await getDays();
  const { data: rows, error } = await admin.rpc("retention_candidates", { p_days: days, p_orphan_days: 2 });
  if (error) {
    console.error("retention_candidates failed", error.message);
    return json({ error: "The clean-up tables are not set up yet. Run supabase/retention.sql." }, 400);
  }
  const all: Row[] = rows ?? [];
  const summary = {
    kept_from: cutoffDate(),
    found: all.length,
    bytes: all.reduce((n, r) => n + (r.size || 0), 0),
    expired_forms: all.filter((r) => r.kind === "expired_form").length,
    orphan_uploads: all.filter((r) => r.kind === "orphan_upload").length,
  };
  if (action === "preview") return json({ ok: true, preview: true, ...summary });

  // Answer now; the work continues in the background.
  const depth = parseInt(request.headers.get("x-retention-depth") ?? "0", 10) || 0;
  const work = chain(source, depth, secret);
  if (typeof EdgeRuntime !== "undefined" && EdgeRuntime?.waitUntil) EdgeRuntime.waitUntil(work); else await work;
  return json({ ok: true, started: true, ...summary });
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
