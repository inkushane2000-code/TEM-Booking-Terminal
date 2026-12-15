// Reads a SCANNED holiday-list PDF (pictures only, no text layer) with Claude, then lets the same safety checks
// as the text path decide whether to trust it. Needs the Supabase secret ANTHROPIC_API_KEY; without it every
// function here simply behaves as before (scanned PDFs go to "needs review").
import { checkHolidayList, type ParsedHoliday } from "./iisc-holidays.ts";

export const aiConfigured = () => !!Deno.env.get("ANTHROPIC_API_KEY");

export type VisionRead = {
  year: number | null;
  holidays: (ParsedHoliday & { weekday?: string })[];
  restricted: (ParsedHoliday & { weekday?: string })[];
};

const PROMPT =
  `This PDF is the official holiday list of the Indian Institute of Science (IISc) for one calendar year. ` +
  `Read it and answer with ONLY a JSON object, no other text:\n` +
  `{"year":2027,"holidays":[{"date":"YYYY-MM-DD","weekday":"Friday","name":"Republic Day"}],"restricted":[{"date":"YYYY-MM-DD","weekday":"Monday","name":"..."}]}\n` +
  `- "holidays" is the list of declared (general) holidays; "restricted" is the separate list of restricted/optional holidays if the PDF has one, otherwise [].\n` +
  `- Copy the weekday exactly as printed next to each date in the PDF (English, e.g. "Friday"); use "" if none is printed.\n` +
  `- Dates are in the year the PDF is for. Names in plain English, as printed. Do not invent entries.`;

function toBase64(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

const cleanList = (v: unknown): (ParsedHoliday & { weekday?: string })[] =>
  (Array.isArray(v) ? v : []).flatMap((x) => {
    const date = String((x as { date?: unknown })?.date ?? "");
    const name = String((x as { name?: unknown })?.name ?? "").replace(/\s+/g, " ").trim().slice(0, 120);
    const wd = String((x as { weekday?: unknown })?.weekday ?? "").trim().toLowerCase();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || new Date(date + "T00:00:00Z").toISOString().slice(0, 10) !== date || !name) return [];
    return [{ holiday_date: date, name, weekday: wd || undefined }];
  });

/** Ask Claude to read the PDF. Throws with a readable message when the call fails. */
export async function readHolidaysWithAI(bytes: Uint8Array, fetchImpl: typeof fetch = fetch): Promise<VisionRead> {
  const key = Deno.env.get("ANTHROPIC_API_KEY");
  if (!key) throw new Error("ANTHROPIC_API_KEY is not set");
  const res = await fetchImpl("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: { "x-api-key": key, "anthropic-version": "2023-06-01", "content-type": "application/json" },
    body: JSON.stringify({
      model: Deno.env.get("HOLIDAY_AI_MODEL") || "claude-sonnet-5-5",
      max_tokens: 3000,
      messages: [{ role: "user", content: [
        { type: "document", source: { type: "base64", media_type: "application/pdf", data: toBase64(bytes) } },
        { type: "text", text: PROMPT },
      ] }],
    }),
    signal: AbortSignal.timeout(90_000),
  });
  if (!res.ok) throw new Error(`AI service answered HTTP ${res.status}`);
  const body = await res.json();
  const text: string = (body?.content ?? []).map((c: { text?: string }) => c.text ?? "").join("");
  const a = text.indexOf("{"), b = text.lastIndexOf("}");
  if (a < 0 || b <= a) throw new Error("The AI answer was not readable");
  const parsed = JSON.parse(text.slice(a, b + 1));
  return { year: Number.isInteger(parsed.year) ? parsed.year : null, holidays: cleanList(parsed.holidays), restricted: cleanList(parsed.restricted) };
}

/** Read + check. ok only when the list passes every check, including date/weekday agreement. */
export async function readAndCheck(bytes: Uint8Array, expectedYear: number, fetchImpl: typeof fetch = fetch) {
  const read = await readHolidaysWithAI(bytes, fetchImpl);
  if (read.year !== null && read.year !== expectedYear) return { ok: false as const, reason: `The PDF says ${read.year}, expected ${expectedYear}.`, read };
  const verdict = checkHolidayList(read.holidays, expectedYear);
  return verdict.ok ? { ok: true as const, holidays: read.holidays.map(({ holiday_date, name }) => ({ holiday_date, name })), read } : { ok: false as const, reason: verdict.reason, read };
}
