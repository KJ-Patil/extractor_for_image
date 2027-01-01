import { NextRequest, NextResponse } from "next/server";
import {
  plausiblePhone,
  repairAndFormatPhone,
  sanitizeContactName,
  validName,
} from "@/lib/parser";
import type { Contact } from "@/lib/types";

export const runtime = "nodejs";

const GEMINI_MODEL = process.env.GEMINI_MODEL?.trim() || "gemini-3.5-flash-lite";
const GEMINI_ENDPOINT =
  `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent`;

const EXTRACTION_PROMPT = [
  "Extract every contact or group member visible in this WhatsApp screenshot.",
  "Rules:",
  "1. Pair each phone number with its saved contact name or push name (often shown after '~').",
  "2. Remove '~', emojis, decorative symbols (like '«', '™', '¢', trailing '@'), and badges ('Admin', 'Group admin', 'You'). Do NOT append About/status/bio words (like 'Education', 'Available', 'Busy', 'Hey there!') to the name.",
  "3. NEVER read circular profile avatar initials (like 'PX', 'LH', 'ED', 'LJ') or UI elements (like '< Search...') as a contact name. If no real name is shown for a phone number, set name to 'STUDENT'.",
  "4. Read every phone digit carefully, keeping leading '+' and country code (e.g. '+91 XXXXX XXXXX' for 10-digit Indian numbers starting with 6-9, '+977 XXX-XXXXXXX' for Nepal). Do not misread '+91' as '+971' or '+01', and never prepend avatar/checkbox/badge digits.",
  "5. Skip rows without a phone number, skip partially cropped/cut-off numbers at the top or bottom edge, and ignore phone numbers written inside About/status/bio subtitles.",
  "6. Set confidence 0-100 based on legibility.",
].join("\n");

async function parseRetryDelayMs(res: Response): Promise<number> {
  const retryAfterSec = Number(res.headers.get("retry-after") || 0);
  if (retryAfterSec > 0) return Math.min(62000, retryAfterSec * 1000);
  try {
    const body = await res.clone().json();
    const details = Array.isArray(body?.error?.details) ? body.error.details : [];
    for (const d of details) {
      const m = String(d?.retryDelay || "").match(/(\d+(?:\.\d+)?)s/);
      if (m) return Math.min(62000, Math.ceil(Number(m[1]) * 1000) + 500);
    }
    const msgMatch = String(body?.error?.message || "").match(/retry in\s+(\d+(?:\.\d+)?)s/i);
    if (msgMatch) return Math.min(62000, Math.ceil(Number(msgMatch[1]) * 1000) + 500);
  } catch {
    // ignore JSON parse errors on non-JSON rate-limit bodies
  }
  return 0;
}

async function fetchGeminiWithRetry(url: string, init: RequestInit, retries = 5): Promise<Response> {
  let delayMs = 2500;
  for (let attempt = 0; attempt <= retries; attempt++) {
    const res = await fetch(url, init);
    if ((res.status !== 429 && res.status !== 503) || attempt === retries) {
      return res;
    }
    const hintedMs = await parseRetryDelayMs(res);
    const waitMs = hintedMs > 0 ? hintedMs : Math.min(30000, delayMs);
    await new Promise(resolve => setTimeout(resolve, waitMs));
    delayMs *= 2;
  }
  throw new Error("Gemini retry exhausted");
}

export async function GET() {
  return NextResponse.json({
    configured: Boolean(process.env.GEMINI_API_KEY?.trim()),
    model: GEMINI_MODEL,
  });
}

export async function POST(req: NextRequest) {
  try {
    const apiKey =
      req.headers.get("x-gemini-api-key")?.trim() ||
      process.env.GEMINI_API_KEY?.trim();
    if (!apiKey) {
      return NextResponse.json({ error: "Gemini API key not configured" }, { status: 400 });
    }

    const form = await req.formData();
    const file = form.get("file");
    if (!(file instanceof File)) {
      return NextResponse.json({ error: "Missing image file" }, { status: 400 });
    }
    if (!file.type.startsWith("image/")) {
      return NextResponse.json({ error: "File must be an image" }, { status: 400 });
    }
    if (file.size > 15 * 1024 * 1024) {
      return NextResponse.json({ error: "Image too large (15 MB limit)" }, { status: 413 });
    }

    const base64 = Buffer.from(await file.arrayBuffer()).toString("base64");
    const buildBody = (useHighMediaRes: boolean) =>
      JSON.stringify({
        contents: [
          {
            parts: [
              { text: EXTRACTION_PROMPT },
              { inline_data: { mime_type: file.type, data: base64 } },
            ],
          },
        ],
        generationConfig: {
          ...(useHighMediaRes ? { mediaResolution: "MEDIA_RESOLUTION_HIGH" } : {}),
          responseMimeType: "application/json",
          responseSchema: {
            type: "OBJECT",
            properties: {
              contacts: {
                type: "ARRAY",
                items: {
                  type: "OBJECT",
                  properties: {
                    name: { type: "STRING" },
                    phone: { type: "STRING" },
                    confidence: { type: "NUMBER" },
                    rawText: { type: "STRING" },
                  },
                  required: ["name", "phone", "confidence"],
                },
              },
            },
            required: ["contacts"],
          },
        },
      });

    const reqHeaders = {
      "Content-Type": "application/json",
      "x-goog-api-key": apiKey,
    };
    let response = await fetchGeminiWithRetry(GEMINI_ENDPOINT, {
      method: "POST",
      headers: reqHeaders,
      signal: AbortSignal.timeout(95000),
      body: buildBody(true),
    });

    if (response.status === 400) {
      response = await fetchGeminiWithRetry(GEMINI_ENDPOINT, {
        method: "POST",
        headers: reqHeaders,
        signal: AbortSignal.timeout(95000),
        body: buildBody(false),
      });
    }

    if (!response.ok) {
      const errJson = await response.json().catch(() => null);
      const message =
        errJson?.error?.message || `Gemini API error (${response.status})`;
      return NextResponse.json({ error: message }, { status: response.status });
    }

    const payload = await response.json();
    const rawText = payload?.candidates?.[0]?.content?.parts?.[0]?.text;
    if (!rawText) {
      return NextResponse.json({ error: "Empty response from Gemini" }, { status: 502 });
    }

    const parsed = JSON.parse(rawText);
    const items = Array.isArray(parsed?.contacts) ? parsed.contacts : [];
    const seen = new Set<string>();
    const contacts: Contact[] = [];

    for (const item of items) {
      const rawPhone = String(item?.phone || "");
      if (!plausiblePhone(rawPhone)) continue;
      const { phone, repairedNote } = repairAndFormatPhone(rawPhone);
      const key = phone.replace(/\D/g, "");
      if (!key || seen.has(key)) continue;
      seen.add(key);

      const { name: cleanedName, hadTilde } = sanitizeContactName(String(item?.name || ""));
      const name = validName(cleanedName, hadTilde) ? cleanedName : "STUDENT";
      const confidence = Math.max(
        0,
        Math.min(100, Math.round(Number(item?.confidence ?? 95)))
      );

      const notes: string[] = [`Extracted with ${GEMINI_MODEL}`];
      if (repairedNote) notes.push(repairedNote);
      if (name === "STUDENT") notes.push("No clear name detected");
      if (confidence < 85) notes.push("Low vision confidence");
      if (key.length < 8 || key.length > 15) notes.push("Check phone formatting");

      contacts.push({
        id: crypto.randomUUID(),
        name,
        phone,
        sourceFile: file.name,
        confidence,
        needsReview:
          Boolean(repairedNote) ||
          name === "STUDENT" ||
          confidence < 85 ||
          key.length < 8 ||
          key.length > 15,
        notes,
        sourceText: item?.rawText ? String(item.rawText) : `${name} ${rawPhone}`.trim(),
      });
    }

    return NextResponse.json({ contacts });
  } catch (err) {
    const message = err instanceof Error ? err.message : "Gemini extraction failed";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
