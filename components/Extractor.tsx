"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { createWorker, PSM } from "tesseract.js";
import type { Contact, OcrLine } from "@/lib/types";
import { type ExtractMode, parseContacts, mergeEngineResults, contactPhoneKey, dedupeContacts } from "@/lib/parser";

const EXTRACT_MODES: { value: ExtractMode; label: string }[] = [
  { value: "auto", label: "Auto (WhatsApp + Bills / Any Document)" },
  { value: "whatsapp", label: "WhatsApp screenshots only" },
  { value: "document", label: "Bills, invoices, cards & documents" },
];

const LANGUAGES = [
  { value: "eng", label: "English" },
  { value: "eng+hin", label: "English + Hindi" },
  { value: "eng+mar", label: "English + Marathi" },
  { value: "eng+hin+mar", label: "English + Hindi + Marathi" },
];

const PAGE_SIZES = [10, 25, 50, 75, 100];
type NameMode = "fallback" | "all" | "numbered";
const NAME_MODES: { value: NameMode; label: string }[] = [
  { value: "fallback", label: "Keep real names + Default for unnamed" },
  { value: "all", label: "Use default name for all rows" },
  { value: "numbered", label: "Numbered default name (1, 2, 3…)" },
];

const isPdfFile = (f: File) => f.type === "application/pdf" || f.name.toLowerCase().endsWith(".pdf");
const isSupportedFile = (f: File) => f.type.startsWith("image/") || isPdfFile(f);

export default function Extractor() {
  const [files, setFiles] = useState<File[]>([]);
  const [rows, setRows] = useState<Contact[]>([]);
  const [defaultName, setDefaultName] = useState("STUDENT");
  const [nameMode, setNameMode] = useState<NameMode>("fallback");
  const [pageSize, setPageSize] = useState(10);
  const [currentPage, setCurrentPage] = useState(1);
  const [language, setLanguage] = useState("eng");
  const [extractMode, setExtractMode] = useState<ExtractMode>("auto");
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState("");
  const [percent, setPercent] = useState(0);
  const [geminiKey, setGeminiKey] = useState("");
  const [geminiSource, setGeminiSource] = useState<"env"|"encrypted"|"none">("none");
  const [savingKey, setSavingKey] = useState(false);
  const [useGemini, setUseGemini] = useState(true);
  const [preview, setPreview] = useState<{ url: string; isPdf: boolean } | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (typeof window !== "undefined") {
      // Remove any legacy plain-text key stored in browser localStorage.
      localStorage.removeItem("gemini_api_key");
    }
    fetch("/api/gemini")
      .then(r => (r.ok ? r.json() : null))
      .then(d => {
        if (d?.configured) setGeminiSource(d.source === "encrypted" ? "encrypted" : "env");
      })
      .catch(() => {});
  }, []);

  const geminiServerConfigured = geminiSource !== "none";
  const geminiReady = useGemini && (Boolean(geminiKey.trim()) || geminiServerConfigured);

  async function saveEncryptedKey(rawKey: string): Promise<boolean> {
    const trimmed = rawKey.trim();
    if (!trimmed) return false;
    setSavingKey(true);
    try {
      const res = await fetch("/api/gemini", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ apiKey: trimmed }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok) {
        setProgress(data?.error || "Could not encrypt and save API key.");
        return false;
      }
      setGeminiKey("");
      setGeminiSource("encrypted");
      setProgress("AI API key encrypted (AES-256-GCM) and stored only in an HttpOnly server cookie.");
      return true;
    } finally {
      setSavingKey(false);
    }
  }

  async function clearEncryptedKey() {
    setGeminiKey("");
    const res = await fetch("/api/gemini", { method: "DELETE" });
    const data = await res.json().catch(() => null);
    setGeminiSource(data?.source === "env" ? "env" : "none");
  }

  const duplicateNumbers = useMemo(() => {
    const counts = new Map<string, number>();
    rows.forEach(r => { const key = contactPhoneKey(r.phone); if (key) counts.set(key, (counts.get(key)||0)+1); });
    return new Set([...counts].filter(([,n]) => n > 1).map(([k]) => k));
  }, [rows]);
  const flagged = rows.filter(r => r.needsReview).length;

  async function preprocessForTesseract(file: File): Promise<{ image: Blob; scale: number }> {
    const bmp = await createImageBitmap(file);
    try {
      const minDim = Math.min(bmp.width, bmp.height);
      const maxDim = Math.max(bmp.width, bmp.height);
      const desiredScale = minDim < 800 ? 3 : minDim < 1400 ? 2 : 1;
      const scale = Math.max(1, Math.min(desiredScale, 4200 / Math.max(1, maxDim)));
      const canvas = document.createElement("canvas");
      canvas.width = Math.round(bmp.width * scale);
      canvas.height = Math.round(bmp.height * scale);
      const ctx = canvas.getContext("2d");
      if (!ctx) return { image: file, scale: 1 };

      ctx.fillStyle = "#ffffff";
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = "high";
      ctx.drawImage(bmp, 0, 0, canvas.width, canvas.height);

      const imgData = ctx.getImageData(0, 0, canvas.width, canvas.height);
      const data = imgData.data;
      const hist = new Uint32Array(256);
      let lumSum = 0;
      const pixelCount = data.length / 4;

      for (let i = 0; i < data.length; i += 4) {
        const lum = Math.round(0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2]);
        lumSum += lum;
        hist[lum]++;
      }
      const isDarkMode = lumSum / pixelCount < 128;

      // Percentile contrast stretch (2%..98%) keeps gray secondary names legible.
      const lowCut = Math.floor(pixelCount * 0.02);
      const highCut = Math.ceil(pixelCount * 0.98);
      let acc = 0;
      let pLow = 0;
      let pHigh = 255;
      for (let v = 0; v < 256; v++) {
        acc += hist[v];
        if (acc <= lowCut) pLow = v;
        if (acc >= highCut) { pHigh = v; break; }
      }
      const span = Math.max(1, pHigh - pLow);

      for (let i = 0; i < data.length; i += 4) {
        let lum = 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
        lum = ((lum - pLow) * 255) / span;
        lum = Math.max(0, Math.min(255, lum));
        if (isDarkMode) lum = 255 - lum;
        const v = Math.round(lum);
        data[i] = v;
        data[i + 1] = v;
        data[i + 2] = v;
      }
      ctx.putImageData(imgData, 0, 0);

      const blob = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, "image/png"));
      return blob ? { image: blob, scale } : { image: file, scale: 1 };
    } finally {
      bmp.close();
    }
  }

  async function prepareForGemini(file: File): Promise<File> {
    const bmp = await createImageBitmap(file);
    try {
      const minDim = Math.min(bmp.width, bmp.height);
      const maxDim = Math.max(bmp.width, bmp.height);
      if (minDim >= 1000) return file;
      const scale = Math.max(1, Math.min(2, 3200 / Math.max(1, maxDim)));
      if (scale <= 1.05) return file;
      const canvas = document.createElement("canvas");
      canvas.width = Math.round(bmp.width * scale);
      canvas.height = Math.round(bmp.height * scale);
      const ctx = canvas.getContext("2d");
      if (!ctx) return file;
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = "high";
      ctx.drawImage(bmp, 0, 0, canvas.width, canvas.height);
      const blob = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, "image/png"));
      return blob ? new File([blob], file.name, { type: "image/png" }) : file;
    } finally {
      bmp.close();
    }
  }

  async function geminiExtract(file: File): Promise<{ contacts: Contact[]; error?: string }> {
    try {
      const prepared = await prepareForGemini(file);
      const form = new FormData();
      form.append("file", prepared);
      form.append("mode", extractMode);
      const response = await fetch("/api/gemini", {
        method: "POST",
        body: form,
        signal: AbortSignal.timeout(100000),
      });
      const data = await response.json();
      if (!response.ok) return { contacts: [], error: data?.error || "Gemini API error" };
      return { contacts: Array.isArray(data?.contacts) ? data.contacts : [] };
    } catch (e) {
      return { contacts: [], error: e instanceof Error ? e.message : "Gemini request failed" };
    }
  }

  type QueueItem = { file?: File; directContacts?: Contact[]; label: string };

  async function pdfToQueueItems(pdfFile: File): Promise<QueueItem[]> {
    const pdfjsLib = await import("pdfjs-dist");
    pdfjsLib.GlobalWorkerOptions.workerSrc = "/pdf.worker.min.mjs";
    const data = new Uint8Array(await pdfFile.arrayBuffer());
    const pdf = await pdfjsLib.getDocument({ data }).promise;
    const items: QueueItem[] = [];
    for (let pageNum = 1; pageNum <= pdf.numPages; pageNum++) {
      const label = `${pdfFile.name} (p.${pageNum}/${pdf.numPages})`;
      setProgress(`Reading PDF ${pdfFile.name}: page ${pageNum}/${pdf.numPages}...`);
      const page = await pdf.getPage(pageNum);
      const baseViewport = page.getViewport({ scale: 1 });

      // Prefer exact native PDF text layer when available (100% lossless on digital PDFs).
      try {
        const textContent = await page.getTextContent();
        const rowBuckets = new Map<number, { x: number; str: string; w: number; h: number }[]>();
        for (const rawItem of textContent.items) {
          if (!("str" in rawItem) || !rawItem.str.trim()) continue;
          const x = rawItem.transform[4];
          const yTop = baseViewport.height - rawItem.transform[5];
          const bucket = Math.round(yTop / 4) * 4;
          const list = rowBuckets.get(bucket) || [];
          list.push({ x, str: rawItem.str, w: rawItem.width || 0, h: rawItem.height || 12 });
          rowBuckets.set(bucket, list);
        }
        const ocrLines: OcrLine[] = [...rowBuckets.entries()]
          .sort((a, b) => a[0] - b[0])
          .map(([y, parts]) => {
            parts.sort((a, b) => a.x - b.x);
            const text = parts.map(p => p.str).join(" ").replace(/\s+/g, " ").trim();
            const minX = Math.min(...parts.map(p => p.x));
            const maxX = Math.max(...parts.map(p => p.x + p.w));
            const h = Math.max(...parts.map(p => p.h));
            return {
              text,
              confidence: 100,
              bbox: { x0: Math.round(minX), y0: Math.round(y), x1: Math.round(maxX), y1: Math.round(y + h) },
            };
          });
        const digitalContacts = parseContacts(ocrLines, label, extractMode).map(c => ({
          ...c,
          notes: ["Extracted from native PDF text", ...c.notes.filter(n => n !== "Low OCR confidence")],
        }));
        if (digitalContacts.length > 0) {
          items.push({ directContacts: digitalContacts, label });
          continue;
        }
      } catch {
        // Fall through to high-res image rendering if text extraction fails.
      }

      const maxDim = Math.max(baseViewport.width, baseViewport.height);
      const scale = Math.max(1.5, Math.min(2.5, 3200 / Math.max(1, maxDim)));
      const viewport = page.getViewport({ scale });
      const canvas = document.createElement("canvas");
      canvas.width = Math.round(viewport.width);
      canvas.height = Math.round(viewport.height);
      const ctx = canvas.getContext("2d");
      if (!ctx) continue;
      ctx.fillStyle = "#ffffff";
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      await page.render({ canvasContext: ctx, canvas, viewport }).promise;
      const blob = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, "image/png"));
      if (blob) {
        items.push({ file: new File([blob], label, { type: "image/png" }), label });
      }
    }
    return items;
  }

  async function runExtraction() {
    if (!files.length || busy) return;
    setBusy(true); setRows([]); setPercent(0);
    const all: Contact[] = [];
    const workerBox: { current: Awaited<ReturnType<typeof createWorker>> | null } = { current: null };
    let fallbackNotes = 0;
    try {
      if (useGemini && geminiKey.trim()) {
        await saveEncryptedKey(geminiKey);
      }
      const queue: QueueItem[] = [];
      for (const f of files) {
        if (isPdfFile(f)) {
          const rendered = await pdfToQueueItems(f);
          queue.push(...rendered);
        } else {
          queue.push({ file: f, label: f.name });
        }
      }
      if (!queue.length) {
        setProgress("No extractable pages or images found.");
        return;
      }

      const ensureWorker = async () => {
        if (!workerBox.current) {
          const w = await createWorker(language, 1, {
            logger: m => {
              if (m.status === "recognizing text") setProgress(`Tesseract: ${Math.round(m.progress * 100)}%`);
            }
          });
          await w.setParameters({
            tessedit_pageseg_mode: PSM.SINGLE_BLOCK,
            user_defined_dpi: "300",
          });
          workerBox.current = w;
        }
        return workerBox.current;
      };

      if (!geminiReady && queue.some(q => q.file)) {
        await ensureWorker();
      }

      for (let i = 0; i < queue.length; i++) {
        const item = queue[i];
        if (item.directContacts) {
          all.push(...item.directContacts);
          setPercent(Math.round(((i + 1) / queue.length) * 100));
          continue;
        }
        const file = item.file!;
        setProgress(`Processing ${i + 1}/${queue.length}: ${file.name}${geminiReady ? " (AI Vision)" : ""}`);

        if (geminiReady) {
          const gem = await geminiExtract(file);
          if (!gem.error && gem.contacts.length > 0) {
            all.push(...gem.contacts);
            setPercent(Math.round(((i + 1) / queue.length) * 100));
            if (i < queue.length - 1) await new Promise(r => setTimeout(r, 450));
            continue;
          }
          fallbackNotes++;
          setProgress(`AI Vision unavailable (${gem.error || "no rows"}), falling back to local OCR for ${file.name}...`);
        }

        const activeWorker = await ensureWorker();
        const { image: tessInput, scale } = await preprocessForTesseract(file);
        const tess = await activeWorker.recognize(tessInput);
        const tLines: OcrLine[] = (tess.data.lines || []).map(line => ({
          text: line.text,
          confidence: Math.round(line.confidence),
          bbox: {
            x0: Math.round(line.bbox.x0 / scale),
            y0: Math.round(line.bbox.y0 / scale),
            x1: Math.round(line.bbox.x1 / scale),
            y1: Math.round(line.bbox.y1 / scale),
          }
        }));
        const tRows = parseContacts(tLines, file.name, extractMode);
        let result = tRows;
        if (tRows.length === 0 || tRows.some(r => r.confidence < 70 || r.name === "STUDENT")) {
          // Retry with SPARSE_TEXT when layout is fragmented.
          await activeWorker.setParameters({
            tessedit_pageseg_mode: PSM.SPARSE_TEXT,
            user_defined_dpi: "300",
          });
          const sparseTess = await activeWorker.recognize(tessInput);
          await activeWorker.setParameters({
            tessedit_pageseg_mode: PSM.SINGLE_BLOCK,
            user_defined_dpi: "300",
          });
          const sparseLines: OcrLine[] = (sparseTess.data.lines || []).map(line => ({
            text: line.text,
            confidence: Math.round(line.confidence),
            bbox: {
              x0: Math.round(line.bbox.x0 / scale),
              y0: Math.round(line.bbox.y0 / scale),
              x1: Math.round(line.bbox.x1 / scale),
              y1: Math.round(line.bbox.y1 / scale),
            }
          }));
          const sparseRows = parseContacts(sparseLines, file.name, extractMode);
          if (sparseRows.length) {
            result = tRows.length ? mergeEngineResults(tRows, sparseRows) : sparseRows;
          }
        }
        all.push(...result);
        setPercent(Math.round(((i + 1) / queue.length) * 100));
      }
      const { contacts: deduped, removed } = dedupeContacts(all);
      setRows(deduped);
      setCurrentPage(1);
      const dedupNote = removed > 0 ? ` (${removed} cross-screenshot duplicate/cropped row(s) auto-removed.)` : "";
      const suffix = fallbackNotes > 0 ? ` (${fallbackNotes} file(s) fell back to local OCR.)` : "";
      setProgress(`Finished: ${deduped.length} contact record(s). Please verify flagged rows against the source screenshots.${dedupNote}${suffix}`);
    } catch (e) {
      setProgress(`Extraction error: ${e instanceof Error ? e.message : "Unknown error"}`);
    } finally {
      if (workerBox.current) await workerBox.current.terminate();
      setBusy(false);
    }
  }

  const effectiveDefaultName = defaultName.trim() || "STUDENT";
  function resolveName(rawName: string, rowIndex: number): string {
    if (nameMode === "all") return effectiveDefaultName;
    if (nameMode === "numbered") return `${effectiveDefaultName} ${rowIndex + 1}`;
    const trimmed = rawName.trim();
    return !trimmed || trimmed === "STUDENT" ? effectiveDefaultName : rawName;
  }

  function updateRow(id: string, key: "name"|"phone", value: string) {
    if (key === "name" && nameMode !== "fallback") {
      setRows(old => old.map((r, idx) => r.id === id
        ? { ...r, name: value, needsReview: true, notes: [...r.notes.filter(n => n !== "Manually edited"), "Manually edited"] }
        : { ...r, name: resolveName(r.name, idx) }
      ));
      setNameMode("fallback");
      return;
    }
    setRows(old => old.map(r => r.id === id ? {
      ...r, [key]: value, needsReview: true,
      notes: [...r.notes.filter(n => n !== "Manually edited"), "Manually edited"]
    } : r));
  }
  function deleteRow(id: string) { setRows(old => old.filter(r => r.id !== id)); }
  function addRow() {
    setRows(old => {
      const next = [...old, { id: crypto.randomUUID(), name: "STUDENT", phone: "", sourceFile: "Manual entry", confidence: 100, needsReview: true, notes: ["Manually added — verify"] }];
      setCurrentPage(Math.max(1, Math.ceil(next.length / pageSize)));
      return next;
    });
  }
  const totalPages = Math.max(1, Math.ceil(rows.length / pageSize));
  const safePage = Math.min(currentPage, totalPages);
  const startIdx = (safePage - 1) * pageSize;
  const visibleRows = rows.slice(startIdx, startIdx + pageSize);
  const pageButtons = useMemo(() => {
    if (totalPages <= 7) return Array.from({ length: totalPages }, (_, i) => i + 1);
    const pages = new Set<number>([1, totalPages, safePage, safePage - 1, safePage + 1]);
    return [...pages].filter(p => p >= 1 && p <= totalPages).sort((a, b) => a - b);
  }, [totalPages, safePage]);
  function removeDuplicates() {
    const { contacts: next, removed } = dedupeContacts(rows);
    setRows(next);
    if (removed > 0) setProgress(`Removed ${removed} duplicate contact row(s).`);
  }
  async function exportXlsx() {
    if (!rows.length) return alert("Extract or add contacts first.");
    const response = await fetch("/api/export", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ defaultName: effectiveDefaultName, rows: rows.map((r, idx) => ({ name: resolveName(r.name, idx), phone: r.phone })) }) });
    if (!response.ok) return alert("Excel export failed.");
    const blob = await response.blob(); const url = URL.createObjectURL(blob);
    const a = document.createElement("a"); a.href = url; a.download = "WhatsApp_Contacts.xlsx"; a.click(); URL.revokeObjectURL(url);
  }
  function exportCsv() {
    if (!rows.length) return alert("Extract or add contacts first.");
    const quote = (s: string) => `"${s.replace(/"/g, '""')}"`;
    const lines = [["Full Name","Mobile Number"], ...rows.map((r, idx) => [resolveName(r.name, idx), r.phone])]
      .map(r => r.map(quote).join(",")).join("\r\n");
    const url = URL.createObjectURL(new Blob(["\uFEFF", lines], { type: "text/csv;charset=utf-8" }));
    const a = document.createElement("a"); a.href = url; a.download = "WhatsApp_Contacts.csv"; a.click(); URL.revokeObjectURL(url);
  }
  async function exportPdf() {
    if (!rows.length) return alert("Extract or add contacts first.");
    const { jsPDF } = await import("jspdf");
    const autoTable = (await import("jspdf-autotable")).default;
    const doc = new jsPDF({ orientation: "portrait", unit: "pt", format: "a4" });
    doc.setFontSize(16);
    doc.setTextColor(23, 107, 72);
    doc.text("WhatsApp Contacts", 40, 42);
    doc.setFontSize(10);
    doc.setTextColor(100, 116, 139);
    doc.text(`Total contacts: ${rows.length}`, 40, 60);

    const unicodeTexts = new Map<number, string>();
    const hasNonLatin1 = (s: string) => /[^\u0020-\u00FF]/.test(s);
    const body = rows.map((r, idx) => {
      const name = resolveName(r.name, idx);
      if (hasNonLatin1(name)) unicodeTexts.set(idx, name);
      return [String(idx + 1), name, r.phone];
    });

    const renderTextPng = (text: string, widthPt: number, heightPt: number): string => {
      const scale = 3;
      const c = document.createElement("canvas");
      c.width = Math.max(1, Math.round(widthPt * scale));
      c.height = Math.max(1, Math.round(heightPt * scale));
      const ctx = c.getContext("2d");
      if (!ctx) return "";
      ctx.scale(scale, scale);
      ctx.font = "10pt 'Nirmala UI', 'Segoe UI', Arial, sans-serif";
      ctx.fillStyle = "#1e293b";
      ctx.textBaseline = "middle";
      ctx.fillText(text, 4, heightPt / 2, Math.max(20, widthPt - 8));
      return c.toDataURL("image/png");
    };

    autoTable(doc, {
      startY: 74,
      head: [["#", "Full Name", "Mobile Number"]],
      body,
      theme: "grid",
      styles: { fontSize: 10, cellPadding: 6, textColor: [30, 41, 59], valign: "middle" },
      headStyles: { fillColor: [23, 107, 72], textColor: 255, fontStyle: "bold" },
      columnStyles: { 0: { cellWidth: 38 }, 1: { cellWidth: 270 }, 2: { cellWidth: 180 } },
      willDrawCell(data) {
        if (data.section === "body" && data.column.index === 1 && unicodeTexts.has(data.row.index)) {
          data.cell.text = [""];
        }
      },
      didDrawCell(data) {
        if (data.section === "body" && data.column.index === 1 && unicodeTexts.has(data.row.index)) {
          const text = unicodeTexts.get(data.row.index)!;
          const img = renderTextPng(text, data.cell.width, data.cell.height);
          if (img) doc.addImage(img, "PNG", data.cell.x, data.cell.y, data.cell.width, data.cell.height);
        }
      },
    });
    doc.save("WhatsApp_Contacts.pdf");
  }

  return <main className="mx-auto max-w-7xl px-4 py-4">
    <header className="clay-card mb-4 flex flex-wrap items-center justify-between gap-3 px-5 py-3.5">
      <div className="flex flex-wrap items-center gap-3">
        <span className="clay-pill bg-emerald-50 px-3 py-1 text-[11px] font-bold uppercase tracking-wider text-emerald-700">
          Local-first · Browser OCR
        </span>
        <div>
          <h1 className="text-xl font-extrabold tracking-tight text-slate-900 sm:text-2xl">Smart Contact Extractor</h1>
          <p className="text-xs text-slate-500">Screenshots, bills, cards & PDFs → Excel, PDF, or CSV</p>
        </div>
      </div>
      <div className="clay-pill flex items-center gap-2 bg-white px-3.5 py-1.5 text-xs font-semibold text-slate-700">
        <span className={`h-2 w-2 rounded-full ${geminiReady ? "bg-emerald-500" : "bg-amber-400"}`} />
        {geminiReady ? "AI Vision Active" : "Offline Browser OCR"}
      </div>
    </header>

    <div className="grid grid-cols-1 gap-4 lg:grid-cols-12 lg:items-start">
      <div className="space-y-4 lg:col-span-4">
        <section className="clay-card p-4">
          <div className="flex items-center gap-2.5">
            <span className="clay-pill flex h-7 w-7 shrink-0 items-center justify-center bg-emerald-100 text-xs font-extrabold text-emerald-800">1</span>
            <div>
              <h2 className="text-base font-bold text-slate-900">Upload & Extract</h2>
              <p className="text-xs text-slate-500">Images, bills, visiting cards, or PDFs</p>
            </div>
          </div>

          <div
            onDragOver={e => e.preventDefault()}
            onDrop={e => { e.preventDefault(); setFiles(old => [...old, ...Array.from(e.dataTransfer.files).filter(isSupportedFile)]); }}
            className="clay-well mt-3 border-2 border-dashed border-slate-300 px-4 py-4 text-center transition hover:border-emerald-500"
          >
            <input ref={inputRef} type="file" accept="image/*,.pdf,application/pdf" multiple className="hidden" onChange={e => setFiles(old => [...old, ...Array.from(e.target.files || []).filter(isSupportedFile)])} />
            <p className="text-sm font-bold text-slate-800">Drop files or PDFs here</p>
            <button onClick={() => inputRef.current?.click()} className="clay-btn clay-btn-dark mt-2.5 px-4 py-1.5 text-xs font-semibold">
              Choose files / PDFs
            </button>
          </div>

          {files.length > 0 && (
            <div className="mt-2.5 flex max-h-20 flex-wrap items-center gap-1.5 overflow-y-auto">
              {files.map((f, i) => (
                <span key={`${f.name}-${i}`} className="clay-pill flex items-center gap-1.5 bg-white px-2.5 py-1 text-[11px]">
                  <button
                    className="max-w-[160px] truncate font-semibold text-slate-700 underline decoration-emerald-400 underline-offset-2"
                    onClick={() => { const url = URL.createObjectURL(f); const isPdf = isPdfFile(f); setPreview(old => { if (old) URL.revokeObjectURL(old.url); return { url, isPdf }; }); }}
                  >
                    {f.name}
                  </button>
                  <button className="font-bold text-rose-500 hover:text-rose-700" onClick={() => setFiles(old => old.filter((_, j) => j !== i))}>×</button>
                </span>
              ))}
            </div>
          )}

          {preview && (
            <div className="clay-well mt-2.5 p-2.5">
              <div className="mb-1.5 flex items-center justify-between text-xs font-semibold text-slate-700">
                <span>{preview.isPdf ? "PDF preview" : "Preview"}</span>
                <button className="clay-btn clay-btn-soft px-2 py-0.5 text-[11px] font-semibold" onClick={() => { URL.revokeObjectURL(preview.url); setPreview(null); }}>Close</button>
              </div>
              {preview.isPdf
                ? <iframe src={preview.url} title="Selected PDF preview" className="h-[180px] w-full rounded-xl border bg-white" />
                : <img src={preview.url} alt="Selected file preview" className="mx-auto max-h-[180px] max-w-full rounded-xl object-contain" />}
            </div>
          )}

          <div className="clay-well mt-3 p-3">
            <div className="flex items-center justify-between gap-2">
              <label className="flex items-center gap-2 text-xs font-bold text-slate-800">
                <input
                  type="checkbox"
                  checked={useGemini}
                  onChange={e => setUseGemini(e.target.checked)}
                  className="h-3.5 w-3.5 accent-emerald-700"
                />
                High-accuracy AI Vision mode
              </label>
              <span className={`clay-pill px-2.5 py-0.5 text-[11px] font-bold ${geminiReady ? "bg-emerald-100 text-emerald-800" : "bg-slate-200/80 text-slate-700"}`}>
                {geminiReady ? (geminiSource === "encrypted" ? "Encrypted" : geminiSource === "env" ? "Ready" : "Unsaved") : "Offline OCR"}
              </span>
            </div>
            {useGemini && (
              <div className="mt-2 flex flex-wrap items-center gap-1.5">
                <input
                  type="password"
                  value={geminiKey}
                  onChange={e => setGeminiKey(e.target.value)}
                  autoComplete="off"
                  placeholder={
                    geminiSource === "encrypted"
                      ? "Encrypted key active (hidden)"
                      : geminiSource === "env"
                        ? "Server key active (hidden)"
                        : "Paste AI API key to encrypt"
                  }
                  className="clay-input min-w-0 flex-1 px-2.5 py-1.5 text-xs"
                  aria-label="AI API key"
                />
                {geminiKey.trim() && (
                  <button
                    type="button"
                    disabled={savingKey}
                    onClick={() => saveEncryptedKey(geminiKey)}
                    className="clay-btn clay-btn-primary px-2.5 py-1.5 text-[11px] font-semibold disabled:opacity-50"
                  >
                    {savingKey ? "Saving..." : "Save"}
                  </button>
                )}
                {(geminiKey || geminiSource === "encrypted") && (
                  <button
                    type="button"
                    onClick={clearEncryptedKey}
                    className="clay-btn clay-btn-soft px-2.5 py-1.5 text-[11px] font-semibold"
                  >
                    Clear
                  </button>
                )}
              </div>
            )}
          </div>

          <div className="mt-3 grid grid-cols-1 gap-2.5 sm:grid-cols-2 lg:grid-cols-1 xl:grid-cols-2">
            <label className="text-xs font-semibold text-slate-700">Source type
              <select value={extractMode} onChange={e => setExtractMode(e.target.value as ExtractMode)} className="clay-input mt-1 block w-full px-2.5 py-1.5 text-xs font-normal">
                {EXTRACT_MODES.map(m => <option key={m.value} value={m.value}>{m.label}</option>)}
              </select>
            </label>
            <label className="text-xs font-semibold text-slate-700">OCR languages
              <select value={language} onChange={e => setLanguage(e.target.value)} className="clay-input mt-1 block w-full px-2.5 py-1.5 text-xs font-normal">
                {LANGUAGES.map(l => <option key={l.value} value={l.value}>{l.label}</option>)}
              </select>
            </label>
          </div>

          <button disabled={!files.length || busy} onClick={runExtraction} className="clay-btn clay-btn-primary mt-3 w-full py-2 text-sm font-bold disabled:opacity-50">
            {busy ? `Extracting… ${percent}%` : "Extract contacts"}
          </button>

          {busy && (
            <div className="clay-well mt-2.5 h-2.5 overflow-hidden p-0.5">
              <div className="h-full rounded-full bg-gradient-to-r from-emerald-500 to-teal-500 transition-all" style={{ width: `${percent}%` }} />
            </div>
          )}
          {progress && <p className="mt-2 text-xs font-medium text-slate-600" role="status">{progress}</p>}
        </section>

        <section className="clay-card p-4">
          <div className="flex items-center gap-2.5">
            <span className="clay-pill flex h-7 w-7 shrink-0 items-center justify-center bg-amber-100 text-xs font-extrabold text-amber-800">3</span>
            <div>
              <h2 className="text-base font-bold text-slate-900">Export contacts</h2>
              <p className="text-xs text-slate-500">Default name: {effectiveDefaultName}</p>
            </div>
          </div>
          <div className="mt-2.5 grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-1 xl:grid-cols-2">
            <label className="text-xs font-semibold text-slate-700">Default name
              <input
                type="text"
                value={defaultName}
                onChange={e => setDefaultName(e.target.value)}
                placeholder="e.g. STUDENT or KJ Patil"
                className="clay-input mt-1 block w-full px-2.5 py-1.5 text-xs font-normal"
                aria-label="Default name"
              />
            </label>
            <label className="text-xs font-semibold text-slate-700">Name rule
              <select
                value={nameMode}
                onChange={e => setNameMode(e.target.value as NameMode)}
                className="clay-input mt-1 block w-full px-2.5 py-1.5 text-xs font-normal"
                aria-label="Name rule"
              >
                {NAME_MODES.map(m => <option key={m.value} value={m.value}>{m.label}</option>)}
              </select>
            </label>
          </div>
          <div className="mt-3 grid grid-cols-3 gap-2">
            <button disabled={!rows.length} onClick={exportXlsx} className="clay-btn clay-btn-primary px-2 py-2 text-xs font-bold disabled:opacity-50">Excel (.xlsx)</button>
            <button disabled={!rows.length} onClick={exportPdf} className="clay-btn clay-btn-mint px-2 py-2 text-xs font-bold disabled:opacity-50">PDF (.pdf)</button>
            <button disabled={!rows.length} onClick={exportCsv} className="clay-btn clay-btn-soft px-2 py-2 text-xs font-bold disabled:opacity-50">CSV</button>
          </div>
        </section>
      </div>

      <section className="clay-card p-4 lg:col-span-8">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2.5">
            <span className="clay-pill flex h-7 w-7 shrink-0 items-center justify-center bg-indigo-100 text-xs font-extrabold text-indigo-800">2</span>
            <div>
              <h2 className="text-base font-bold text-slate-900">Review extracted contacts</h2>
              <div className="mt-1 flex flex-wrap gap-2 text-xs">
                <span className="clay-pill bg-slate-50 px-2.5 py-0.5">Rows: <b>{rows.length}</b></span>
                <span className="clay-pill bg-amber-50 px-2.5 py-0.5">Review flags: <b className="text-amber-700">{flagged}</b></span>
                <span className="clay-pill bg-rose-50 px-2.5 py-0.5">Duplicates: <b className="text-rose-700">{duplicateNumbers.size}</b></span>
              </div>
            </div>
          </div>
          <div className="flex flex-wrap gap-2">
            <button onClick={addRow} className="clay-btn clay-btn-soft px-3 py-1.5 text-xs font-semibold">+ Add row</button>
            <button disabled={duplicateNumbers.size === 0} onClick={removeDuplicates} className="clay-btn clay-btn-amber px-3 py-1.5 text-xs font-semibold disabled:opacity-40">
              Remove duplicates{duplicateNumbers.size > 0 ? ` (${duplicateNumbers.size})` : ""}
            </button>
            <button onClick={() => setRows([])} className="clay-btn clay-btn-rose px-3 py-1.5 text-xs font-semibold">Clear</button>
          </div>
        </div>

        <div className="clay-well mt-3 max-h-[465px] overflow-auto p-1.5">
          <table className="w-full min-w-[680px] border-collapse text-left text-xs">
            <thead className="sticky top-0 z-10 bg-[#f7f9fc] shadow-[0_1px_0_#e2e8f0]">
              <tr className="text-[11px] uppercase tracking-wide text-slate-500">
                <th className="w-10 px-2.5 py-2">#</th>
                <th className="px-2 py-2">Full Name</th>
                <th className="px-2 py-2">Mobile Number</th>
                <th className="px-2 py-2">Signal</th>
                <th className="px-2 py-2">Source / notes</th>
                <th className="px-2 py-2">Action</th>
              </tr>
            </thead>
            <tbody>
              {rows.length === 0 ? (
                <tr><td colSpan={6} className="p-8 text-center text-sm text-slate-400">No contacts yet. Upload files on the left or click + Add row.</td></tr>
              ) : visibleRows.map((r, i) => {
                const dup = duplicateNumbers.has(contactPhoneKey(r.phone));
                return (
                  <tr key={r.id} className={`border-b border-slate-200/60 align-middle transition ${r.needsReview || dup ? "bg-amber-50/75" : "bg-white/75"}`}>
                    <td className="px-2.5 py-1.5 text-[11px] font-semibold text-slate-400">{startIdx + i + 1}</td>
                    <td className="p-1.5"><input value={resolveName(r.name, startIdx + i)} onChange={e => updateRow(r.id, "name", e.target.value)} className="clay-input w-full px-2.5 py-1.5 text-xs" aria-label="Full Name" /></td>
                    <td className="p-1.5"><input value={r.phone} onChange={e => updateRow(r.id, "phone", e.target.value)} className="clay-input w-full px-2.5 py-1.5 font-mono text-xs" aria-label="Mobile Number" />{dup && <span className="mt-0.5 inline-block text-[10px] font-semibold text-rose-700">Duplicate</span>}</td>
                    <td className="p-1.5 whitespace-nowrap"><span className={`clay-pill inline-block px-2.5 py-0.5 text-[11px] font-semibold ${r.confidence >= 85 ? "bg-emerald-100 text-emerald-800" : r.confidence >= 65 ? "bg-amber-100 text-amber-800" : "bg-rose-100 text-rose-800"}`}>{r.confidence}%</span></td>
                    <td className="max-w-[200px] p-1.5 text-[11px] text-slate-600"><div className="truncate font-medium text-slate-700" title={r.sourceFile}>{r.sourceFile}</div><div className="truncate" title={r.notes.join(" · ")}>{r.notes.join(" · ")}</div></td>
                    <td className="p-1.5"><button onClick={() => deleteRow(r.id)} className="clay-btn clay-btn-rose px-2.5 py-1 text-[11px] font-semibold">Delete</button></td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>

        <div className="mt-3 flex flex-wrap items-center justify-between gap-2 text-xs">
          <div className="flex flex-wrap items-center gap-2.5">
            <label className="flex items-center gap-1.5 font-semibold text-slate-600">
              Rows per page
              <select
                value={pageSize}
                onChange={e => { setPageSize(Number(e.target.value)); setCurrentPage(1); }}
                className="clay-input px-2 py-1 text-xs font-semibold text-slate-800"
                aria-label="Rows per page"
              >
                {PAGE_SIZES.map(size => <option key={size} value={size}>{size}</option>)}
              </select>
            </label>
            <span className="text-slate-500">
              {rows.length === 0 ? "0 of 0" : `${startIdx + 1}–${Math.min(startIdx + pageSize, rows.length)} of ${rows.length}`}
            </span>
          </div>

          <div className="flex flex-wrap items-center gap-1">
            <button
              type="button"
              disabled={safePage <= 1}
              onClick={() => setCurrentPage(p => Math.max(1, p - 1))}
              className="clay-btn clay-btn-soft px-2.5 py-1 text-xs font-semibold disabled:opacity-40"
            >
              Prev
            </button>
            {pageButtons.map((p, idx) => (
              <span key={p} className="flex items-center gap-1">
                {idx > 0 && p - pageButtons[idx - 1] > 1 && <span className="px-0.5 text-slate-400">…</span>}
                <button
                  type="button"
                  onClick={() => setCurrentPage(p)}
                  className={`clay-btn px-2.5 py-1 text-xs font-semibold ${p === safePage ? "clay-btn-primary" : "clay-btn-soft"}`}
                >
                  {p}
                </button>
              </span>
            ))}
            <button
              type="button"
              disabled={safePage >= totalPages}
              onClick={() => setCurrentPage(p => Math.min(totalPages, p + 1))}
              className="clay-btn clay-btn-soft px-2.5 py-1 text-xs font-semibold disabled:opacity-40"
            >
              Next
            </button>
          </div>
        </div>
        <p className="mt-2 text-[11px] text-slate-500">Verify flagged rows against the source file before exporting.</p>
      </section>
    </div>
  </main>;
}