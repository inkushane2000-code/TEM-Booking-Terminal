import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { findHolidayPdfLinks, HOLIDAY_PAGE, syncIiscHolidays } from "../_shared/iisc-holidays.ts";
import { extractPdfText } from "../_shared/pdf-text.ts";
import { aiConfigured, readAndCheck } from "../_shared/pdf-vision.ts";

const cors = { "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type" };
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { ...cors, "Content-Type": "application/json" } });

function parseISODate(value: unknown): Date | null {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const date = new Date(`${value}T00:00:00.000Z`);
  return date.toISOString().slice(0, 10) === value ? date : null;
}

function dateString(date: Date): string {
  return date.toISOString().slice(0, 10);
}

// Database errors: raised application messages (CODE: text) and a few known cases are shown; everything else is logged only.
function fail(error: { message?: string; code?: string } | null | undefined, status = 400): Response {
  const msg = error?.message ?? "";
  console.error("admin-booking error", error?.code ?? "", msg);
  if (/^[A-Z][A-Z_]+:/.test(msg)) return json({ error: msg }, status);
  if (error?.code === "23505") return json({ error: "That already exists." }, 409);
  if (error?.code === "23503") return json({ error: "A related record was not found." }, 400);
  return json({ error: "The request could not be completed." }, status);
}


// Supabase returns at most 1000 rows per request; read every page so lists never silently lose the newest rows.
// deno-lint-ignore no-explicit-any
async function selectAll(build: (from: number, to: number) => PromiseLike<{ data: any[] | null; error: any }>) {
  // deno-lint-ignore no-explicit-any
  const rows: any[] = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await build(from, from + 999);
    if (error) return { data: null, error };
    rows.push(...(data ?? []));
    if (!data || data.length < 1000) break;
  }
  return { data: rows, error: null };
}

const handler = async (request: Request): Promise<Response> => {
  if (request.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (request.method !== "POST") return json({ error: "POST required" }, 405);
  const { action, booking } = await request.json().catch(() => ({}));
  const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
  // Operators sign in with their own Supabase account (profiles.role = operator/admin).
  let authorized = false;
  let actorId: string | null = null;
  const token = (request.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "");
  if (token) {
    const { data } = await admin.auth.getUser(token);
    const user = data?.user;
    if (user && !user.is_anonymous) {
      const { data: profile } = await admin.from("profiles").select("role").eq("id", user.id).maybeSingle();
      authorized = profile?.role === "operator" || profile?.role === "admin";
      if (authorized) actorId = user.id;
    }
  }
  if (!authorized) return json({ error: "Unauthorized" }, 401);
  if (action === "verify") return json({ ok: true });
  if (action === "list") {
    const { data, error } = await selectAll((a, b) => admin
      .from("bookings")
      .select("*")
      .eq("status", "confirmed")
      .order("session_date")
      .order("slot")
      .order("id")
      .range(a, b));
    if (error) return fail(error, 400);
    return json({ bookings: data || [] });
  }
  if (action === "pi-list") {
    const [pis, aliases, bookings] = await Promise.all([
      admin.from("pis").select("id,name,status,created_at").order("name"),
      admin.from("pi_aliases").select("alias,pi_id"),
      selectAll((a, b) => admin.from("bookings").select("pi_id").eq("status", "confirmed").order("id").range(a, b)),
    ]);
    const error = pis.error || aliases.error || bookings.error;
    if (error) return fail(error, 400);
    const counts = new Map<string, number>();
    for (const row of bookings.data || []) if (row.pi_id) counts.set(row.pi_id, (counts.get(row.pi_id) || 0) + 1);
    return json({
      pis: (pis.data || []).map((pi) => ({
        ...pi,
        aliases: (aliases.data || []).filter((a) => a.pi_id === pi.id).map((a) => a.alias),
        bookings: counts.get(pi.id) || 0,
      })),
    });
  }
  if (action === "pi-save") {
    const id = typeof booking?.id === "string" ? booking.id : null;
    const name = typeof booking?.name === "string" ? booking.name.trim().replace(/\s+/g, " ") : "";
    const aliases: string[] = Array.isArray(booking?.aliases) ? booking.aliases.filter((a: unknown) => typeof a === "string" && a.trim()) : [];
    if (!name) return json({ error: "PI name is required" }, 400);
    const saved = id
      ? await admin.from("pis").update({ name, status: "active" }).eq("id", id).select("id,name").single()
      : await admin.from("pis").insert({ name, status: "active" }).select("id,name").single();
    if (saved.error) return fail(saved.error, 400);
    const piId = saved.data.id;
    // Replace this PI's spellings with the submitted list (stored normalised).
    const keys = await Promise.all(aliases.map(async (a) => (await admin.rpc("pi_key", { p_name: a })).data as string));
    const unique = [...new Set(keys.filter(Boolean))];
    const { error: delError } = await admin.from("pi_aliases").delete().eq("pi_id", piId);
    if (delError) return fail(delError, 400);
    if (unique.length) {
      const { error: aliasError } = await admin.from("pi_aliases").upsert(unique.map((alias) => ({ alias, pi_id: piId })), { onConflict: "alias" });
      if (aliasError) return fail(aliasError, 400);
    }
    // Keep every booking for this PI on the directory spelling.
    const { error: renameError } = await admin.from("bookings").update({ pi_name: name }).eq("pi_id", piId);
    if (renameError) return fail(renameError, 400);
    return json({ ok: true, id: piId });
  }
  if (action === "pi-merge") {
    const from = booking?.from, to = booking?.to;
    if (typeof from !== "string" || typeof to !== "string" || from === to) return json({ error: "Choose two different PIs" }, 400);
    const { data: target, error: targetError } = await admin.from("pis").select("id,name").eq("id", to).single();
    if (targetError || !target) return json({ error: "Target PI not found" }, 404);
    const { data: source } = await admin.from("pis").select("name").eq("id", from).single();
    const moved = await admin.from("bookings").update({ pi_id: to, pi_name: target.name }).eq("pi_id", from);
    if (moved.error) return fail(moved.error, 400);
    // Poll votes follow the lab. A poll the target already voted in keeps only the target's vote.
    const [fromVotes, toVotes] = await Promise.all([
      admin.from("poll_votes").select("id,poll_id").eq("pi_id", from),
      admin.from("poll_votes").select("poll_id").eq("pi_id", to),
    ]);
    if (!fromVotes.error && !toVotes.error) {
      const taken = new Set((toVotes.data || []).map((v) => v.poll_id));
      for (const vote of fromVotes.data || []) {
        if (taken.has(vote.poll_id)) continue;
        taken.add(vote.poll_id);
        await admin.from("poll_votes").update({ pi_id: to, voter_pi: target.name }).eq("id", vote.id);
      }
    }
    const aliasMove = await admin.from("pi_aliases").update({ pi_id: to }).eq("pi_id", from);
    if (aliasMove.error) return fail(aliasMove.error, 400);
    // The merged PI's own spelling keeps resolving to the target.
    if (source?.name) {
      const { data: key } = await admin.rpc("pi_key", { p_name: source.name });
      if (key) await admin.from("pi_aliases").upsert({ alias: key, pi_id: to }, { onConflict: "alias" });
    }
    const removed = await admin.from("pis").delete().eq("id", from);
    if (removed.error) return fail(removed.error, 400);
    return json({ ok: true });
  }
  if (action === "poll-list") {
    const [polls, options, votes, pis] = await Promise.all([
      admin.from("polls").select("*").order("created_at", { ascending: false }).limit(100),
      admin.from("poll_options").select("id,poll_id,label,position").order("position"),
      selectAll((a, b) => admin.from("poll_votes").select("poll_id,option_id,pi_id,voter_pi,voter_name,voter_email,created_at").order("created_at").order("poll_id").range(a, b)),
      admin.from("pis").select("id,name").eq("status", "active").order("name"),
    ]);
    const error = polls.error || options.error || votes.error || pis.error;
    if (error) return fail(error, 400);
    // One vote per lab: report how many labs exist and which have not voted yet.
    return json({
      pi_total: (pis.data || []).length,
      polls: (polls.data || []).map((p) => {
        const pollVotes = (votes.data || []).filter((v) => v.poll_id === p.id);
        const voted = new Set(pollVotes.map((v) => v.pi_id).filter(Boolean));
        return {
          ...p,
          options: (options.data || []).filter((o) => o.poll_id === p.id),
          votes: pollVotes,
          pending_pis: (pis.data || []).filter((pi) => !voted.has(pi.id)).map((pi) => pi.name),
        };
      }),
    });
  }
  if (action === "poll-save") {
    const question = typeof booking?.question === "string" ? booking.question.trim().replace(/\s+/g, " ") : "";
    if (question.length < 3 || question.length > 200) return json({ error: "The question must be 3 to 200 characters" }, 400);
    const description = typeof booking?.description === "string" && booking.description.trim() ? booking.description.trim() : null;
    if (description && description.length > 500) return json({ error: "The description is limited to 500 characters" }, 400);
    const seen = new Set<string>();
    const labels: string[] = [];
    for (const raw of Array.isArray(booking?.options) ? booking.options : []) {
      const label = typeof raw === "string" ? raw.trim().replace(/\s+/g, " ") : "";
      if (!label || seen.has(label.toLowerCase())) continue;
      if (label.length > 120) return json({ error: "Each option is limited to 120 characters" }, 400);
      seen.add(label.toLowerCase());
      labels.push(label);
    }
    if (labels.length < 2 || labels.length > 8) return json({ error: "Give between 2 and 8 different options" }, 400);
    let closesAt: string | null = null;
    if (booking?.closes_on) {
      if (!parseISODate(booking.closes_on)) return json({ error: "Enter a valid closing date" }, 400);
      closesAt = `${booking.closes_on}T23:59:59+05:30`;
    }
    const { data: poll, error: pollError } = await admin.from("polls")
      .insert({ question, description, users_only: booking?.users_only === true, closes_at: closesAt, created_by: actorId })
      .select("id").single();
    if (pollError) return fail(pollError, 400);
    const { error: optionError } = await admin.from("poll_options")
      .insert(labels.map((label, position) => ({ poll_id: poll.id, label, position })));
    if (optionError) {
      await admin.from("polls").delete().eq("id", poll.id);   // do not leave a poll without options
      return fail(optionError, 400);
    }
    return json({ ok: true, id: poll.id });
  }
  if (action === "poll-status") {
    if (typeof booking?.id !== "string" || !["open", "closed"].includes(booking?.status)) return json({ error: "A poll and status are required" }, 400);
    const patch: Record<string, unknown> = { status: booking.status };
    if (booking.status === "open") {
      // Reopening a poll whose closing date has passed would end it again at once; clear the date.
      const { data: current } = await admin.from("polls").select("closes_at").eq("id", booking.id).maybeSingle();
      if (current?.closes_at && new Date(current.closes_at) <= new Date()) patch.closes_at = null;
    }
    const { error } = await admin.from("polls").update(patch).eq("id", booking.id);
    if (error) return fail(error, 400);
    return json({ ok: true });
  }
  if (action === "poll-delete") {
    if (typeof booking?.id !== "string") return json({ error: "Poll ID is required" }, 400);
    const { error } = await admin.from("polls").delete().eq("id", booking.id);
    if (error) return fail(error, 400);
    return json({ ok: true });
  }
  if (action === "announcement-list") {
    const { data, error } = await admin.from("announcements").select("*").order("created_at", { ascending: false }).limit(200);
    if (error) return fail(error, 400);
    return json({ announcements: data || [] });
  }
  if (action === "announcement-save") {
    const message = typeof booking?.message === "string" ? booking.message.trim().replace(/\s+/g, " ") : "";
    if (message.length < 1 || message.length > 300) return json({ error: "The message must be 1 to 300 characters" }, 400);
    const category = ["general", "workshop", "maintenance", "important"].includes(booking?.category) ? booking.category : "general";
    let linkUrl: string | null = null;
    if (typeof booking?.link_url === "string" && booking.link_url.trim()) {
      try {
        const url = new URL(booking.link_url.trim());
        if (url.protocol !== "https:" && url.protocol !== "http:") throw new Error("protocol");
        linkUrl = url.toString();
      } catch {
        return json({ error: "The link must be a full http(s) address" }, 400);
      }
    }
    // "Show until" is a calendar date; the announcement stays up through the end of that day in India time.
    let expiresAt: string | null = null;
    if (booking?.expires_on) {
      if (!parseISODate(booking.expires_on)) return json({ error: "Enter a valid 'show until' date" }, 400);
      expiresAt = `${booking.expires_on}T23:59:59+05:30`;
    }
    const row = { message, category, link_url: linkUrl, expires_at: expiresAt, active: booking?.active !== false };
    const query = typeof booking?.id === "string"
      ? admin.from("announcements").update(row).eq("id", booking.id).select("id").single()
      : admin.from("announcements").insert({ ...row, created_by: actorId }).select("id").single();
    const { data, error } = await query;
    if (error) return fail(error, 400);
    return json({ ok: true, id: data.id });
  }
  if (action === "announcement-delete") {
    if (typeof booking?.id !== "string") return json({ error: "Announcement ID is required" }, 400);
    const { error } = await admin.from("announcements").delete().eq("id", booking.id);
    if (error) return fail(error, 400);
    return json({ ok: true });
  }
  if (action === "holiday-set") {
    const date = parseISODate(booking?.holiday_date);
    if (!date || typeof booking?.enabled !== "boolean") return json({ error: "A valid date is required" }, 400);
    if (!booking.enabled) {
      const { error } = await admin.from("holidays").delete().eq("holiday_date", booking.holiday_date);
      if (error) return fail(error, 400);
      // Remember the removal so the daily IISc sync does not add the date back.
      await admin.from("holiday_dismissals").upsert({ holiday_date: booking.holiday_date }, { onConflict: "holiday_date" });
      return json({ ok: true });
    }
    const name = typeof booking?.name === "string" ? booking.name.trim() : "";
    if (!name) return json({ error: "Holiday name is required" }, 400);
    const { error } = await admin.from("holidays").upsert({ holiday_date: booking.holiday_date, name, source: "operator" }, { onConflict: "holiday_date" });
    if (error) return fail(error, 400);
    await admin.from("holiday_dismissals").delete().eq("holiday_date", booking.holiday_date);
    // Existing bookings are kept; report them so the operator can follow up.
    const { count } = await admin.from("bookings").select("id", { count: "exact", head: true })
      .eq("status", "confirmed").eq("session_date", booking.holiday_date);
    return json({ ok: true, existingBookings: count || 0 });
  }
  if (action === "holiday-sync") {
    // "Check IISc now" in the Operator Console: re-read the PDFs even if unchanged.
    const reports = await syncIiscHolidays({ db: admin, extractPdfText, force: true, aiReader: aiConfigured() ? readAndCheck : undefined });
    return json({ reports });
  }
  if (action === "holiday-fetch-pdf") {
    // "Read IISc's list" in the Operator Console: the browser cannot fetch iisc.ac.in itself, so this hands it the published PDF.
    const year = Number(booking?.year);
    if (!Number.isInteger(year) || year < 2020 || year > 2100) return json({ error: "A valid year is required" }, 400);
    try {
      const page = await fetch(HOLIDAY_PAGE, { headers: { "User-Agent": "Mozilla/5.0 (compatible; EM-Facility-Booking/1.0)" }, signal: AbortSignal.timeout(25_000) });
      if (!page.ok) throw new Error(`HTTP ${page.status}`);
      const link = findHolidayPdfLinks(await page.text()).find((l) => l.year === year);
      if (!link) return json({ error: `IISc has not published the ${year} list yet.` }, 404);
      const pdf = await fetch(link.url, { headers: { "User-Agent": "Mozilla/5.0 (compatible; EM-Facility-Booking/1.0)" }, signal: AbortSignal.timeout(40_000) });
      if (!pdf.ok) throw new Error(`HTTP ${pdf.status}`);
      const bytes = new Uint8Array(await pdf.arrayBuffer());
      if (bytes.length > 6_000_000) return json({ error: "That PDF is larger than expected." }, 400);
      let s = ""; for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
      return json({ year, url: link.url, pdf_base64: btoa(s) });
    } catch (e) {
      console.error("holiday-fetch-pdf failed", e instanceof Error ? e.message : String(e));
      return json({ error: "Could not download the list from the IISc site: " + (e instanceof Error ? e.message : "unknown error") }, 502);
    }
  }
  if (action === "holiday-sync-status") {
    const { data, error } = await admin.from("holiday_sync_log").select("*").order("year");
    if (error) return fail(error, 400);
    return json({ log: data || [] });
  }
  if (action === "maintenance-set") {
    const sessionDate = parseISODate(booking?.session_date);
    const slot = booking?.slot;
    const instrumentId = booking?.instrument_id;
    if (!sessionDate || !Number.isInteger(slot) || slot < 0 || slot > 6
      || typeof instrumentId !== "string" || !instrumentId
      || typeof booking?.enabled !== "boolean"
      || (booking.enabled && typeof booking?.created_by !== "string")) {
      return json({ error: "A valid instrument, date, slot, and enabled state are required" }, 400);
    }

    if (!booking.enabled) {
      const { error } = await admin
        .from("maintenance_slots")
        .delete()
        .eq("instrument_id", instrumentId)
        .eq("session_date", booking.session_date)
        .eq("slot", slot);
      if (error) return fail(error, 400);
      return json({ ok: true });
    }

    const { data: existingBooking, error: bookingError } = await admin
      .from("bookings")
      .select("id")
      .eq("status", "confirmed")
      .eq("session_date", booking.session_date)
      .eq("slot", slot)
      .limit(1)
      .maybeSingle();
    if (bookingError) return fail(bookingError, 400);
    if (existingBooking) return json({ error: "A confirmed booking already exists for this slot. Cancel it before adding maintenance." }, 409);

    const { error } = await admin.from("maintenance_slots").upsert({
      instrument_id: instrumentId,
      session_date: booking.session_date,
      slot,
      created_by: booking.created_by,
    }, { onConflict: "instrument_id,session_date,slot" });
    if (error) return fail(error, error.code === "23505" ? 409 : 400);
    return json({ ok: true });
  }
  if (action === "bulk-download-forms") {
    const startDate = parseISODate(booking?.start_date);
    const endDate = parseISODate(booking?.end_date);
    if (!startDate || !endDate) return json({ error: "A valid booking week is required" }, 400);
    const expectedEnd = new Date(startDate);
    expectedEnd.setUTCDate(expectedEnd.getUTCDate() + 4);
    if (dateString(expectedEnd) !== dateString(endDate)) return json({ error: "Booking week must cover Monday through Friday" }, 400);

    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone: "Asia/Kolkata",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      weekday: "short",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    }).formatToParts(new Date());
    const local = Object.fromEntries(parts.map((part) => [part.type, part.value]));
    const today = new Date(`${local.year}-${local.month}-${local.day}T00:00:00.000Z`);
    const weekday = today.getUTCDay();
    const hour = Number(local.hour);
    const minute = Number(local.minute);
    const second = Number(local.second);
    const windowIsOpen = (weekday === 5 && hour >= 12)
      || weekday === 6
      || (weekday === 0 && (hour < 11 || (hour === 11 && minute === 0 && second === 0)));
    if (windowIsOpen) return json({ error: "Bulk form downloads are available after the booking window closes Sunday at 11:00 AM India time" }, 409);

    const cycleMonday = new Date(today);
    cycleMonday.setUTCDate(cycleMonday.getUTCDate() + (weekday === 0 ? 1 : 1 - weekday));
    const cycleStart = dateString(cycleMonday);
    const cycleEnd = new Date(cycleMonday);
    cycleEnd.setUTCDate(cycleEnd.getUTCDate() + 4);
    if (dateString(startDate) !== cycleStart || dateString(endDate) !== dateString(cycleEnd)) {
      return json({ error: "Bulk download is limited to the most recently closed booking week's forms" }, 409);
    }

    const { data: records, error: recordsError } = await admin
      .from("bookings")
      .select("booking_code,user_name,session_date,form_path")
      .eq("status", "confirmed")
      .gte("session_date", cycleStart)
      .lte("session_date", dateString(cycleEnd))
      .neq("form_path", "operator-entry")
      .neq("form_path", "expired")
      .order("session_date");
    if (recordsError) return fail(recordsError, 400);

    const uniqueForms = new Map((records || []).map((record) => [record.form_path, record]));
    const files = [];
    const missing: string[] = [];
    for (const record of uniqueForms.values()) {
      const { data, error } = await admin.storage
        .from("signed-forms")
        .createSignedUrl(record.form_path, 300, { download: true });
      if (error || !data?.signedUrl) { missing.push(record.booking_code); continue; } // one lost form must not block the whole zip
      files.push({
        signedUrl: data.signedUrl,
        userName: record.user_name,
        bookingCode: record.booking_code,
        sessionDate: record.session_date,
        originalName: record.form_path.split("/").pop() || "booking-form",
      });
    }
    return json({ files, missing });
  }
  if (action === "download-form") {
    if (!booking?.id) return json({ error: "Booking ID is required" }, 400);
    const { data: record, error: bookingError } = await admin
      .from("bookings")
      .select("form_path")
      .eq("id", booking.id)
      .eq("status", "confirmed")
      .maybeSingle();
    if (bookingError) return fail(bookingError, 400);
    if (!record || record.form_path === "operator-entry" || record.form_path === "expired") return json({ error: "No uploaded form is available for this booking" }, 404);
    const { data, error } = await admin.storage
      .from("signed-forms")
      .createSignedUrl(record.form_path, 60, { download: true });
    if (error) return fail(error, 400);
    return json({ signedUrl: data.signedUrl });
  }
  if (action === "delete") {
    if (typeof booking?.id !== "string") return json({ error: "Booking ID is required" }, 400);
    const { error } = await admin.from("bookings").update({ status: "cancelled", cancelled_at: new Date().toISOString() }).eq("id", booking.id);
    if (error) return fail(error, 400);
    return json({ ok: true });
  }
  if (action !== "upsert" || !booking?.instrument_id || !booking?.session_date) return json({ error: "Invalid booking" }, 400);
  const isStr = (v: unknown, max: number) => typeof v === "string" && v.length <= max;
  if (!parseISODate(booking.session_date)) return json({ error: "Invalid date." }, 400);
  if (booking.slot !== undefined && !(Number.isInteger(booking.slot) && booking.slot >= 0 && booking.slot <= 6)) return json({ error: "Invalid slot." }, 400);
  for (const [k, max] of [["user_name", 120], ["pi_name", 120], ["phone", 40], ["institution", 160], ["department", 160], ["specimen", 300], ["instrument_id", 40]] as const) {
    if (booking[k] !== undefined && booking[k] !== null && !isStr(booking[k], max)) return json({ error: `Invalid ${k.replace("_", " ")}.` }, 400);
  }
  if (booking.email !== undefined && !(isStr(booking.email, 200) && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(booking.email))) return json({ error: "Invalid email address." }, 400);
  if (!booking.id && !(typeof booking.user_id === "string" && /^[0-9a-f-]{36}$/i.test(booking.user_id))) return json({ error: "Invalid user." }, 400);
  // Only booking fields; editing keeps the original owner and uploaded form.
  const FIELDS = ["instrument_id", "session_date", "slot", "user_name", "pi_name", "email", "phone", "institution", "department", "specimen"];
  const payload: Record<string, unknown> = { status: "confirmed" };
  for (const k of FIELDS) if (booking[k] !== undefined) payload[k] = booking[k];
  if (!booking.id) Object.assign(payload, { user_id: booking.user_id, form_path: "operator-entry" });
  const query = booking.id
    ? admin.from("bookings").update(payload).eq("id", booking.id).select("id,booking_code,created_at").single()
    : admin.from("bookings").insert(payload).select("id,booking_code,created_at").single();
  const { data, error } = await query;
  if (error) return fail(error, 400);
  return json(data);
};

// CORS: only the facility site (and localhost for development) may call this from a browser.
const ALLOWED_ORIGINS = new Set(["https://tem-booking-page-tapo.onrender.com", ...(Deno.env.get("ALLOWED_ORIGINS") ?? "").split(",").map((s) => s.trim()).filter(Boolean)]);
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
