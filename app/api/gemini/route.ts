import { NextRequest, NextResponse } from "next/server";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  type ExtractMode,
  plausiblePhone,
  repairAndFormatPhone,
  sanitizeContactName,
  validName,
} from "@/lib/parser";
import type { Contact } from "@/lib/types";

export const runtime = "nodejs";

const COOKIE_NAME = "gemini_key_enc";
const CIPHER_PATH = path.join(process.cwd(), ".env.cipher");
const globalForCipher = globalThis as typeof globalThis & { __geminiCipherKey?: Buffer };

function getServerCipherKey(): Buffer {
  if (globalForCipher.__geminiCipherKey) return globalForCipher.__geminiCipherKey;
  const envSecret = process.env.KEY_ENCRYPTION_SECRET?.trim();
  if (envSecret) {
    globalForCipher.__geminiCipherKey = crypto.createHash("sha256").update(envSecret).digest();
    return globalForCipher.__geminiCipherKey;
  }
  try {
    if (fs.existsSync(CIPHER_PATH)) {
      const hex = fs.readFileSync(CIPHER_PATH, "utf8").trim();
      if (/^[0-9a-f]{64}$/i.test(hex)) {
        globalForCipher.__geminiCipherKey = Buffer.from(hex, "hex");
        return globalForCipher.__geminiCipherKey;
      }
    }
    const generated = crypto.randomBytes(32);
    fs.writeFileSync(CIPHER_PATH, generated.toString("hex"), { mode: 0o600 });
    globalForCipher.__geminiCipherKey = generated;
    return generated;
  } catch {
    globalForCipher.__geminiCipherKey = crypto.randomBytes(32);
    return globalForCipher.__geminiCipherKey;
  }
}

function encryptApiKey(plain: string): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", getServerCipherKey(), iv);
  const encrypted = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${iv.toString("base64url")}.${tag.toString("base64url")}.${encrypted.toString("base64url")}`;
}

function decryptApiKey(token: string): string | null {
  try {
    const parts = token.split(".");
    if (parts.length !== 3) return null;
    const iv = Buffer.from(parts[0], "base64url");
    const tag = Buffer.from(parts[1], "base64url");
    const data = Buffer.from(parts[2], "base64url");
    const decipher = crypto.createDecipheriv("aes-256-gcm", getServerCipherKey(), iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(data), decipher.final()]).toString("utf8").trim() || null;
  } catch {
    return null;
  }
}

function resolveKeyStatus(req: NextRequest): { apiKey: string | null; source: "env" | "encrypted" | "none" } {
  const cookieToken = req.cookies.get(COOKIE_NAME)?.value;
  if (cookieToken) {
    const decrypted = decryptApiKey(cookieToken);
    if (decrypted) return { apiKey: decrypted, source: "encrypted" };
  }
  const envKey = process.env.GEMINI_API_KEY?.trim();
  if (envKey) return { apiKey: envKey, source: "env" };
  return { apiKey: null, source: "none" };
}

const GEMINI_MODEL = process.env.GEMINI_MODEL?.trim() || "gemini-3.5-flash-lite";
const GEMINI_ENDPOINT =
  `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent`;

const WHATSAPP_RULES = [
  "1. Pair each phone number with its saved contact name or push name (often shown after '~').",
  "2. Remove '~', emojis, decorative symbols (like '«', '™', '¢', trailing '@'), and badges ('Admin', 'Group admin', 'You'). Do NOT append About/status/bio words (like 'Education', 'Available', 'Busy', 'Hey there!') to the name.",
  "3. NEVER read circular profile avatar initials (like 'PX', 'LH', 'ED', 'LJ') or UI elements (like '< Search...') as a contact name. If no real name is shown for a phone number, set name to 'STUDENT'.",
  "4. Read every phone digit carefully, keeping leading '+' and country code (e.g. '+91 XXXXX XXXXX' for 10-digit Indian numbers starting with 6-9, '+977 XXX-XXXXXXX' for Nepal). Do not misread '+91' as '+971' or '+01', and never prepend avatar/checkbox/badge digits.",
  "5. Skip rows without a phone number, skip partially cropped/cut-off numbers at the top or bottom edge, and ignore phone numbers written inside About/status/bio subtitles.",
  "6. Set confidence 0-100 based on legibility.",
].join("\n");

const DOCUMENT_RULES = [
  "1. Trace every phone/mobile/landline/WhatsApp contact number visible anywhere in this document (bill, invoice, receipt, visiting card, form, flyer, letterhead, handwritten note, or table).",
  "2. Pair each number with its associated person, customer, patient, student, vendor, shop, or company name (for example near 'Name:', 'Customer:', 'Bill To:', 'From:', 'Contact:', header store name, or signature). If no name is associated with a number, set name to 'STUDENT'.",
  "3. Remove labels like 'Ph:', 'Mob:', 'Tel:', 'Contact:', emojis, and decorative symbols from the name.",
  "4. STRICTLY IGNORE non-phone numbers such as invoice/bill/receipt numbers, GSTIN/TIN/PAN/CIN, HSN/SAC, order IDs, transaction/UTR IDs, dates, prices/totals/tax amounts, quantities, PIN/ZIP codes, bank account numbers, and barcodes.",
  "5. Preserve exact phone digits including leading '+' or country code (e.g. '+91 XXXXX XXXXX' for 10-digit Indian mobile numbers starting with 6-9).",
  "6. Set confidence 0-100 based on legibility.",
].join("\n");

function buildExtractionPrompt(mode: ExtractMode): string {
  if (mode === "whatsapp") {
    return `Extract every contact or group member visible in this WhatsApp screenshot.\nRules:\n${WHATSAPP_RULES}`;
  }
  if (mode === "document") {
    return `Trace and extract every phone contact visible in this document, bill, invoice, card, or image.\nRules:\n${DOCUMENT_RULES}`;
  }
  return [
    "First identify whether this image is a WhatsApp screen or a general document (bill, invoice, receipt, visiting card, form, flyer, note, or table).",
    "If it is a WhatsApp screen, follow these strict WhatsApp rules:",
    WHATSAPP_RULES,
    "Otherwise (if it is a bill, invoice, receipt, card, form, or any other document), follow these document rules:",
    DOCUMENT_RULES,
  ].join("\n");
}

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

export async function GET(req: NextRequest) {
  const { apiKey, source } = resolveKeyStatus(req);
  return NextResponse.json({
    configured: Boolean(apiKey),
    source,
    model: GEMINI_MODEL,
  });
}

export async function PUT(req: NextRequest) {
  try {
    const body = await req.json().catch(() => null);
    const rawKey = typeof body?.apiKey === "string" ? body.apiKey.trim() : "";
    if (rawKey.length < 10) {
      return NextResponse.json({ error: "Invalid Gemini API key" }, { status: 400 });
    }
    const encrypted = encryptApiKey(rawKey);
    const res = NextResponse.json({ configured: true, source: "encrypted", model: GEMINI_MODEL });
    res.cookies.set(COOKIE_NAME, encrypted, {
      httpOnly: true,
      sameSite: "strict",
      secure: req.nextUrl.protocol === "https:",
      path: "/",
      maxAge: 60 * 60 * 24 * 30,
    });
    return res;
  } catch {
    return NextResponse.json({ error: "Failed to encrypt API key" }, { status: 500 });
  }
}

export async function DELETE(req: NextRequest) {
  const envConfigured = Boolean(process.env.GEMINI_API_KEY?.trim());
  const res = NextResponse.json({
    configured: envConfigured,
    source: envConfigured ? "env" : "none",
    model: GEMINI_MODEL,
  });
  res.cookies.set(COOKIE_NAME, "", {
    httpOnly: true,
    sameSite: "strict",
    secure: req.nextUrl.protocol === "https:",
    path: "/",
    maxAge: 0,
  });
  return res;
}

export async function POST(req: NextRequest) {
  try {
    const { apiKey: storedKey } = resolveKeyStatus(req);
    const apiKey = req.headers.get("x-gemini-api-key")?.trim() || storedKey;
    if (!apiKey) {
      return NextResponse.json({ error: "Gemini API key not configured" }, { status: 400 });
    }

    const form = await req.formData();
    const file = form.get("file");
    const rawMode = String(form.get("mode") || "auto");
    const mode: ExtractMode = rawMode === "whatsapp" || rawMode === "document" ? rawMode : "auto";
    if (!(file instanceof File)) {
      return NextResponse.json({ error: "Missing image file" }, { status: 400 });
    }
    if (!file.type.startsWith("image/")) {
      return NextResponse.json({ error: "File must be an image" }, { status: 400 });
    }
    if (file.size > 15 * 1024 * 1024) {
      return NextResponse.json({ error: "Image too large (15 MB limit)" }, { status: 413 });
    }

    const prompt = buildExtractionPrompt(mode);
    const base64 = Buffer.from(await file.arrayBuffer()).toString("base64");
    const buildBody = (useHighMediaRes: boolean) =>
      JSON.stringify({
        contents: [
          {
            parts: [
              { text: prompt },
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
      const name = validName(cleanedName, hadTilde, mode !== "whatsapp") ? cleanedName : "STUDENT";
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
