import type { Contact, OcrLine } from "./types";

export type ExtractMode = "auto" | "whatsapp" | "document";

const PHONE_RE = /(?:\+\s?\d{1,3}[\s().-]*)?(?:\d[\s().-]*){8,14}\d/g;
const NOISE_RE = /^(?:admin|group admin|you|available|busy|at work|sleeping|urgent calls only|hey there!? i am using whatsapp\.?|yesterday|today|online|typing\.{0,3}|participants?|members?|education|\d{1,2}:\d{2}\s*(?:am|pm)?|\d{1,3}%|[45]g|lte|wi-?fi)$/i;
const DOC_NON_PHONE_LABEL_RE = /\b(?:invoice|bill\s*(?:no|num|#)|receipt|order\s*(?:no|id|#)|gstin?|tin|pan\b|hsn|sac|ifsc|a\/c|acct|account\s*(?:no|num)|card\s*(?:no|num)|txn|utr|ref(?:erence)?\s*(?:no|id)|pin\s*code|zip|qty|mrp|total|sub\s*total|tax|cgst|sgst|igst|amount|date|time|reg\.?\s*no)\b/i;
const digits = (s: string) => s.replace(/\D/g, "");
const tail10 = (d: string) => (d.length >= 10 ? d.slice(-10) : "");

function fixOcrDigitConfusions(text: string): string {
  // Replace O/o and I/l only when adjacent to digits inside phone-like runs.
  return text
    .replace(/(\d)[Oo](?=[\d\s()-])/g, "$10")
    .replace(/([\s+-])[Oo](?=\d)/g, "$10")
    .replace(/(\d)[Il|](?=[\d\s()-])/g, "$11")
    .replace(/([\s+-])[Il|](?=\d)/g, "$11");
}

function stripLeadingArtifactDigit(raw: string): { text: string; stripped: boolean } {
  const trimmed = raw.trim();
  if (trimmed.startsWith("+")) return { text: trimmed, stripped: false };
  const match = trimmed.match(/^(\d)\s+(.+)$/);
  if (!match) return { text: trimmed, stripped: false };
  const [, lead, rest] = match;
  const restDigits = digits(rest);
  // Only 1 and 7 are valid 1-digit E.164 country codes (11 digits total).
  // A stray digit like "2 49178452 06549" comes from circular WhatsApp avatars.
  if (restDigits.length >= 10 && (restDigits.length >= 11 || (lead !== "1" && lead !== "7"))) {
    return { text: rest, stripped: true };
  }
  return { text: trimmed, stripped: false };
}

export function plausiblePhone(raw: string): boolean {
  const d = digits(raw);
  return d.length >= 8 && d.length <= 15;
}

export function repairAndFormatPhone(raw: string): { phone: string; repairedNote?: string } {
  let compact = raw.trim().replace(/[^\d+]/g, "");
  if (compact.startsWith("00")) compact = `+${compact.slice(2)}`;
  // Keep '+' only at index 0.
  compact = compact.startsWith("+")
    ? `+${compact.slice(1).replace(/\+/g, "")}`
    : compact.replace(/\+/g, "");

  const d = digits(compact);
  let repairedNote: string | undefined;

  // UAE (+971) has 9 national digits; +971 followed by a 10-digit Indian mobile is a +91 OCR misread.
  if (/^971[6-9]\d{9}$/.test(d)) {
    compact = `+91${d.slice(3)}`;
    repairedNote = "Repaired +971→+91 on 10-digit mobile — verify";
  } else if (/^01[6-9]\d{9}$/.test(d)) {
    // '0' cannot start an E.164 country code; +01 + 10 digits is a +91 OCR misread.
    compact = `+91${d.slice(2)}`;
    repairedNote = "Repaired invalid +01→+91 prefix — verify";
  } else if (/^91[6-9]\d{9}$/.test(d) && !compact.startsWith("+")) {
    compact = `+${d}`;
  } else if (/^977\d{10}$/.test(d) && !compact.startsWith("+")) {
    compact = `+${d}`;
  }

  const normalizedDigits = digits(compact);
  if (/^\+?91[6-9]\d{9}$/.test(compact) && normalizedDigits.length === 12) {
    return {
      phone: `+91 ${normalizedDigits.slice(2, 7)} ${normalizedDigits.slice(7)}`,
      repairedNote,
    };
  }
  if (/^\+?977\d{10}$/.test(compact) && normalizedDigits.length === 13) {
    return {
      phone: `+977 ${normalizedDigits.slice(3, 6)}-${normalizedDigits.slice(6)}`,
      repairedNote,
    };
  }
  return { phone: compact, repairedNote };
}

export function normalizePhone(raw: string): string {
  return repairAndFormatPhone(raw).phone;
}

function linePhones(text: string): string[] {
  const fixed = fixOcrDigitConfusions(text);
  return [...fixed.matchAll(PHONE_RE)].map(m => m[0]).filter(plausiblePhone);
}

function hasBalancedParens(text: string): boolean {
  let depth = 0;
  for (const ch of text) {
    if (ch === "(") depth++;
    else if (ch === ")") {
      depth--;
      if (depth < 0) return false;
    }
  }
  return depth === 0;
}

export function sanitizeContactName(text: string): { name: string; hadTilde: boolean } {
  let s = text
    .replace(PHONE_RE, " ")
    .replace(/\b(?:group\s+admin|admin)\b/gi, " ")
    .replace(/\b(?:ph(?:one)?|mob(?:ile)?|tel(?:ephone)?|contact|whatsapp|call|customer|client|bill\s*to|billed\s*to|sold\s*by|vendor|name)\s*[:.-]?\s*/gi, " ")
    .trim();

  // Strip avatar OCR junk before WhatsApp push-name tilde (e.g. "TA) ~ Ciza", "« ~bhagi", "40 ~ swati").
  let hadTilde = false;
  const tildeMatch = s.match(/^.{0,12}?[~∼～]\s*(.+)$/);
  if (tildeMatch) {
    s = tildeMatch[1];
    hadTilde = true;
  }

  s = s.replace(/[\uFE0E\uFE0F\u200D]/gu, "");
  if (/\p{L}/u.test(s)) {
    s = s.replace(/\p{Extended_Pictographic}/gu, "");
  }

  s = s
    .replace(/^[\s«»™®©¢•|·,:;–—&@+<>[\]{}]+/, "")
    .replace(/[\s«»™®©¢•|·,:;–—&@<>[\]{}]+$/, "")
    .replace(/^\d\s+(?=\p{L})/u, "")
    .replace(/\s+/g, " ")
    .trim();

  return { name: s, hadTilde };
}

export function validName(text: string, hadTilde = false, allowShortName = false): boolean {
  if (!text || NOISE_RE.test(text) || DOC_NON_PHONE_LABEL_RE.test(text)) return false;
  if (/\bsearch\.{0,3}$/i.test(text)) return false;
  if (/[<>€£¢]/.test(text) || !hasBalancedParens(text)) return false;
  const letters = [...text].filter(c => /\p{L}/u.test(c)).length;
  if (letters < 2) return false;
  // Two- or three-letter non-tilde tokens without underscores are almost always avatar initials (PX, LH, (iy), Sip).
  if (!allowShortName && !hadTilde && letters < 4 && !text.includes("_")) return false;
  return true;
}

function id() {
  return typeof crypto !== "undefined" && "randomUUID" in crypto
    ? crypto.randomUUID()
    : `${Date.now()}-${Math.random()}`;
}

function findNearbyName(lines: OcrLine[], idx: number, allowShortName = false): { name: string; confidence: number } | null {
  const target = lines[idx];
  const tb = target.bbox;
  if (!tb) {
    for (const offset of [-1, -2, 1]) {
      const cand = lines[idx + offset];
      if (!cand || linePhones(cand.text).length) continue;
      const { name, hadTilde } = sanitizeContactName(cand.text);
      if (validName(name, hadTilde, allowShortName)) return { name, confidence: cand.confidence };
    }
    return null;
  }

  const lineH = Math.max(14, tb.y1 - tb.y0);
  const tMidY = (tb.y0 + tb.y1) / 2;
  let best: { name: string; confidence: number; score: number } | null = null;

  for (let j = 0; j < lines.length; j++) {
    if (j === idx) continue;
    const cand = lines[j];
    if (!cand.bbox || linePhones(cand.text).length) continue;
    const { name, hadTilde } = sanitizeContactName(cand.text);
    if (!validName(name, hadTilde, allowShortName)) continue;

    const cb = cand.bbox;
    const cMidY = (cb.y0 + cb.y1) / 2;
    const dy = cMidY - tMidY;
    const sameRow = Math.abs(dy) <= lineH * 0.85;
    const above = dy < 0 && tb.y0 - cb.y1 <= lineH * (allowShortName ? 4.5 : 2.2);
    const below = dy > 0 && cb.y0 - tb.y1 <= lineH * 1.1 && cb.x0 <= tb.x1;
    if (!sameRow && !above && !below) continue;

    // Never steal a text line that sits on the same horizontal row as another phone line.
    if (!sameRow) {
      const ownedByOtherPhone = lines.some((other, k) => {
        if (k === idx || !other.bbox || !linePhones(other.text).length) return false;
        const ob = other.bbox;
        const oMidY = (ob.y0 + ob.y1) / 2;
        const oH = Math.max(14, ob.y1 - ob.y0);
        return Math.abs(cMidY - oMidY) <= oH * 0.85;
      });
      if (ownedByOtherPhone) continue;
    }

    const dx = Math.abs(cb.x0 - tb.x0);
    // Prefer same-row push names (~ Name) and closely aligned lines above over lines below.
    const score = sameRow
      ? Math.abs(dy) * 0.5 + (cb.x0 > tb.x0 ? 0 : 15)
      : (above ? Math.abs(dy) : Math.abs(dy) + 12) + dx * 0.15;

    if (!best || score < best.score) {
      best = { name, confidence: cand.confidence, score };
    }
  }
  return best ? { name: best.name, confidence: best.confidence } : null;
}

/**
 * Parses OCR lines into contact records using spatial bounding-box pairing
 * and phone artifact cleanup, keeping uncertain records flagged for review.
 */
export function parseContacts(lines: OcrLine[], fileName: string, mode: ExtractMode = "whatsapp"): Contact[] {
  const output: Contact[] = [];
  const used = new Set<string>();
  const allowShortName = mode === "document";
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (mode !== "whatsapp" && DOC_NON_PHONE_LABEL_RE.test(line.text) && !/\b(?:ph|mob|tel|phone|contact|whatsapp)\b/i.test(line.text)) {
      continue;
    }
    const phones = linePhones(line.text);
    if (!phones.length) continue;
    const inline = sanitizeContactName(line.text);
    let name = inline.name;
    let confidence = line.confidence;
    if (!validName(name, inline.hadTilde, allowShortName)) {
      const nearby = findNearbyName(lines, i, allowShortName);
      if (nearby) {
        name = nearby.name;
        confidence = Math.min(confidence, nearby.confidence);
      } else {
        name = "STUDENT";
        confidence = Math.min(confidence, 55);
      }
    }
    for (const rawMatch of phones) {
      const { text: deartifacted, stripped } = stripLeadingArtifactDigit(rawMatch);
      const { phone, repairedNote } = repairAndFormatPhone(deartifacted);
      const key = digits(phone);
      if (used.has(key)) continue;
      used.add(key);
      const notes: string[] = [];
      if (stripped) notes.push("Removed stray leading OCR digit — verify");
      if (repairedNote) notes.push(repairedNote);
      if (name === "STUDENT") notes.push("No clear name detected");
      if (confidence < 80) notes.push("Low OCR confidence");
      if (key.length < 8 || key.length > 15) notes.push("Check phone formatting");
      output.push({
        id: id(), name, phone, sourceFile: fileName,
        confidence: Math.round(confidence), needsReview: notes.length > 0 || confidence < 85,
        notes, sourceText: line.text
      });
    }
  }
  return output;
}

function pickBetterPhone(a: Contact, b: Contact): string {
  const score = (c: Contact) => {
    const d = digits(c.phone);
    let s = c.confidence;
    if (c.phone.startsWith("+")) s += 8;
    if (d.length >= 10 && d.length <= 13) s += 6;
    if (c.notes.some(n => n.startsWith("Removed stray"))) s -= 10;
    return s;
  };
  return score(b) > score(a) ? b.phone : a.phone;
}

function pickBetterName(a: Contact, b: Contact): { name: string; sameName: boolean } {
  const aValid = a.name !== "STUDENT";
  const bValid = b.name !== "STUDENT";
  if (aValid && bValid) {
    const sameName = a.name.trim().toLocaleLowerCase() === b.name.trim().toLocaleLowerCase();
    return { name: b.confidence > a.confidence ? b.name : a.name, sameName };
  }
  if (bValid) return { name: b.name, sameName: false };
  return { name: a.name, sameName: aValid === bValid };
}

export function mergeEngineResults(primary: Contact[], secondary: Contact[]): Contact[] {
  const secondByExact = new Map<string, Contact>();
  const secondByTail = new Map<string, Contact>();
  const tailCounts = new Map<string, number>();

  for (const c of secondary) {
    const d = digits(c.phone);
    if (!d) continue;
    secondByExact.set(d, c);
    const t = tail10(d);
    if (t) tailCounts.set(t, (tailCounts.get(t) || 0) + 1);
  }
  for (const c of secondary) {
    const t = tail10(digits(c.phone));
    if (t && tailCounts.get(t) === 1) secondByTail.set(t, c);
  }

  const matchedSecondaryIds = new Set<string>();
  const merged = primary.map(c => {
    const d = digits(c.phone);
    const other = secondByExact.get(d) ?? (tailCounts.get(tail10(d)) === 1 ? secondByTail.get(tail10(d)) : undefined);
    if (!other) {
      return { ...c, needsReview: true, notes: [...c.notes, "Not independently confirmed by second OCR engine"] };
    }
    matchedSecondaryIds.add(other.id);
    const { name, sameName } = pickBetterName(c, other);
    const phone = pickBetterPhone(c, other);
    const exactDigitsMatch = digits(c.phone) === digits(other.phone);
    const baseConf = Math.max(c.confidence, Math.round((c.confidence + other.confidence) / 2));
    const boosted = Math.min(99, baseConf + (sameName ? 6 : 0) + (exactDigitsMatch ? 4 : 0));
    const filteredNotes = c.notes.filter(n => {
      if (n === "No clear name detected" && name !== "STUDENT") return false;
      if (n === "Low OCR confidence" && boosted >= 85) return false;
      if (n.startsWith("Removed stray") && phone === other.phone && !other.notes.some(on => on.startsWith("Removed stray"))) return false;
      return true;
    });
    const agreementNote = sameName
      ? "Name/number also found by second OCR engine"
      : name !== c.name
        ? "Name filled from higher-confidence OCR engine"
        : "OCR engines disagree on name";
    return {
      ...c,
      name,
      phone,
      confidence: boosted,
      needsReview: (c.needsReview && other.needsReview) || !sameName || !exactDigitsMatch || boosted < 85,
      notes: [...filteredNotes, agreementNote]
    };
  });

  const extras = secondary
    .filter(c => !matchedSecondaryIds.has(c.id))
    .map(c => ({
      ...c,
      needsReview: true,
      confidence: Math.min(75, c.confidence),
      notes: [...c.notes, "Found only by second OCR engine; verify against screenshot"]
    }));

  return [...merged, ...extras];
}

export function contactPhoneKey(phone: string): string {
  const trimmed = phone.trim();
  const d = digits(trimmed);
  if (!d) return "";
  if (!trimmed.startsWith("+") && d.length === 10 && /^[6-9]/.test(d)) return `91${d}`;
  return d;
}

function contactRank(r: Contact): number {
  return (
    (r.name.trim() && r.name !== "STUDENT" ? 1000 : 0) +
    (r.phone.trim().startsWith("+") ? 50 : 0) +
    (r.needsReview ? 0 : 25) +
    r.confidence
  );
}

export function dedupeContacts(rows: Contact[]): { contacts: Contact[]; removed: number } {
  const bestByKey = new Map<string, number>();
  rows.forEach((r, idx) => {
    const key = contactPhoneKey(r.phone);
    if (!key) return;
    const prevIdx = bestByKey.get(key);
    if (prevIdx === undefined) {
      bestByKey.set(key, idx);
      return;
    }
    if (contactRank(r) > contactRank(rows[prevIdx])) {
      bestByKey.set(key, idx);
    }
  });

  const keep = new Set(bestByKey.values());
  const deduped = rows.filter((r, idx) => !contactPhoneKey(r.phone) || keep.has(idx));

  // Drop cropped edge stubs (8-11 digits that are a strict prefix of a longer number in the batch).
  const allKeys = deduped.map(r => contactPhoneKey(r.phone));
  const filtered = deduped.filter((r, idx) => {
    const key = allKeys[idx];
    if (key.length < 8 || key.length > 11) return true;
    return !allKeys.some((other, j) => j !== idx && other.length > key.length && other.startsWith(key));
  });

  return { contacts: flagNearDuplicates(filtered), removed: rows.length - filtered.length };
}

function flagNearDuplicates(rows: Contact[]): Contact[] {
  const NEAR_NOTE = "Possible 1-digit OCR mismatch with another row — verify";
  const keys = rows.map(r => contactPhoneKey(r.phone));
  return rows.map((r, i) => {
    const a = keys[i];
    if (a.length < 10) return r;
    const hasNearMatch = keys.some((b, j) => {
      if (i === j || b.length !== a.length) return false;
      let diff = 0;
      for (let k = 0; k < a.length; k++) {
        if (a[k] !== b[k] && ++diff > 1) return false;
      }
      return diff === 1;
    });
    if (!hasNearMatch) return r;
    const notes = r.notes.includes(NEAR_NOTE) ? r.notes : [...r.notes, NEAR_NOTE];
    return { ...r, needsReview: true, notes };
  });
}
