"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { createWorker, PSM } from "tesseract.js";
import type { Contact, OcrLine } from "@/lib/types";
import { parseContacts, mergeEngineResults, contactPhoneKey, dedupeContacts } from "@/lib/parser";

const OCR_URL = process.env.NEXT_PUBLIC_OCR_URL || "http://127.0.0.1:8000";
const LANGUAGES = [
  { value: "eng", label: "English" },
  { value: "eng+hin", label: "English + Hindi" },
  { value: "eng+mar", label: "English + Marathi" },
  { value: "eng+hin+mar", label: "English + Hindi + Marathi" },
];

const isPdfFile = (f: File) => f.type === "application/pdf" || f.name.toLowerCase().endsWith(".pdf");
const isSupportedFile = (f: File) => f.type.startsWith("image/") || isPdfFile(f);

export default function Extractor() {
  const [files, setFiles] = useState<File[]>([]);
  const [rows, setRows] = useState<Contact[]>([]);
  const [language, setLanguage] = useState("eng");
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState("");
  const [percent, setPercent] = useState(0);
  const [paddleStatus, setPaddleStatus] = useState<"unknown"|"online"|"offline">("unknown");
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
      setProgress("Gemini API key encrypted (AES-256-GCM) and stored only in an HttpOnly server cookie.");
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

  async function checkPaddle() {
    try { const r = await fetch(`${OCR_URL}/health`, { signal: AbortSignal.timeout(1800) }); setPaddleStatus(r.ok ? "online" : "offline"); }
    catch { setPaddleStatus("offline"); }
  }

  async function paddleOcr(file: File): Promise<OcrLine[] | null> {
    try {
      const form = new FormData(); form.append("file", file);
      const response = await fetch(`${OCR_URL}/ocr`, { method: "POST", body: form, signal: AbortSignal.timeout(120000) });
      if (!response.ok) throw new Error("PaddleOCR service error");
      const data = await response.json();
      return (data.lines || []).map((line: any) => ({ text: String(line.text || ""), confidence: Math.round(Number(line.confidence || 0) * 100), bbox: line.bbox }));
    } catch { setPaddleStatus("offline"); return null; }
  }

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
        const digitalContacts = parseContacts(ocrLines, label).map(c => ({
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
        setProgress(`Processing ${i + 1}/${queue.length}: ${file.name}${geminiReady ? " (Gemini 3.5 Flash-Lite)" : ""}`);

        if (geminiReady) {
          const gem = await geminiExtract(file);
          if (!gem.error && gem.contacts.length > 0) {
            all.push(...gem.contacts);
            setPercent(Math.round(((i + 1) / queue.length) * 100));
            if (i < queue.length - 1) await new Promise(r => setTimeout(r, 450));
            continue;
          }
          fallbackNotes++;
          setProgress(`Gemini unavailable (${gem.error || "no rows"}), falling back to local OCR for ${file.name}...`);
        }

        const activeWorker = await ensureWorker();
        const [{ image: tessInput, scale }, paddle] = await Promise.all([
          preprocessForTesseract(file),
          paddleOcr(file)
        ]);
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
        const tRows = parseContacts(tLines, file.name);
        let result = tRows;
        if (paddle?.length) {
          const pRows = parseContacts(paddle, file.name);
          result = mergeEngineResults(pRows, tRows);
        } else if (tRows.length === 0 || tRows.some(r => r.confidence < 70 || r.name === "STUDENT")) {
          // Retry with SPARSE_TEXT when PaddleOCR is offline and layout is fragmented.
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
          const sparseRows = parseContacts(sparseLines, file.name);
          if (sparseRows.length) {
            result = tRows.length ? mergeEngineResults(tRows, sparseRows) : sparseRows;
          }
        }
        all.push(...result);
        setPercent(Math.round(((i + 1) / queue.length) * 100));
      }
      const { contacts: deduped, removed } = dedupeContacts(all);
      setRows(deduped);
      const dedupNote = removed > 0 ? ` (${removed} cross-screenshot duplicate/cropped row(s) auto-removed.)` : "";
      const suffix = fallbackNotes > 0 ? ` (${fallbackNotes} file(s) fell back to local OCR.)` : "";
      setProgress(`Finished: ${deduped.length} contact record(s). Please verify flagged rows against the source screenshots.${dedupNote}${suffix}`);
    } catch (e) {
      setProgress(`Extraction error: ${e instanceof Error ? e.message : "Unknown error"}`);
    } finally {
      if (workerBox.current) await workerBox.current.terminate();
      setBusy(false);
      checkPaddle();
    }
  }

  function updateRow(id: string, key: "name"|"phone", value: string) {
    setRows(old => old.map(r => r.id === id ? {
      ...r, [key]: value, needsReview: true,
      notes: [...r.notes.filter(n => n !== "Manually edited"), "Manually edited"]
    } : r));
  }
  function deleteRow(id: string) { setRows(old => old.filter(r => r.id !== id)); }
  function addRow() {
    setRows(old => [...old, { id: crypto.randomUUID(), name: "STUDENT", phone: "", sourceFile: "Manual entry", confidence: 100, needsReview: true, notes: ["Manually added — verify"] }]);
  }
  function removeDuplicates() {
    const { contacts: next, removed } = dedupeContacts(rows);
    setRows(next);
    if (removed > 0) setProgress(`Removed ${removed} duplicate contact row(s).`);
  }
  async function exportXlsx() {
    if (!rows.length) return alert("Extract or add contacts first.");
    const response = await fetch("/api/export", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ rows: rows.map(r => ({ name: r.name.trim() || "STUDENT", phone: r.phone })) }) });
    if (!response.ok) return alert("Excel export failed.");
    const blob = await response.blob(); const url = URL.createObjectURL(blob);
    const a = document.createElement("a"); a.href = url; a.download = "WhatsApp_Contacts.xlsx"; a.click(); URL.revokeObjectURL(url);
  }
  function exportCsv() {
    if (!rows.length) return alert("Extract or add contacts first.");
    const quote = (s: string) => `"${s.replace(/"/g, '""')}"`;
    const lines = [["Full Name","Mobile Number"], ...rows.map(r => [r.name.trim() || "STUDENT", r.phone])]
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
      const name = r.name.trim() || "STUDENT";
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

  return <main className="mx-auto max-w-6xl px-4 py-8">
    <header className="mb-7 flex flex-wrap items-center justify-between gap-4">
      <div><div className="text-sm font-bold uppercase tracking-wider text-emerald-700">Local-first · No database · No paid APIs</div>
        <h1 className="mt-1 text-3xl font-bold tracking-tight">WhatsApp to Excel</h1>
        <p className="mt-2 text-slate-600">Extract contacts, review uncertain records and export a clean spreadsheet.</p></div>
      <div className="rounded-xl border bg-white px-4 py-3 text-sm">
        <div className="font-semibold">PaddleOCR service</div>
        <div className="mt-1 flex items-center gap-2"><span className={`h-2 w-2 rounded-full ${paddleStatus==="online"?"bg-emerald-500":paddleStatus==="offline"?"bg-amber-500":"bg-slate-300"}`} />{paddleStatus==="online"?"Connected":paddleStatus==="offline"?"Unavailable — Tesseract fallback":"Not checked"}</div>
        <button onClick={checkPaddle} className="mt-2 text-xs font-semibold text-emerald-700 underline">Check local service</button>
      </div>
    </header>

    <section className="rounded-2xl border bg-white p-5 shadow-sm">
      <h2 className="text-lg font-bold">1. Upload screenshots or PDFs</h2>
      <p className="mt-1 text-sm text-slate-500">Select multiple WhatsApp screenshots or PDF files. Files are processed in your browser and, if enabled, sent to Gemini or your local PaddleOCR service.</p>
      <div onDragOver={e=>e.preventDefault()} onDrop={e=>{e.preventDefault();setFiles(old=>[...old,...Array.from(e.dataTransfer.files).filter(isSupportedFile)]);}}
        className="mt-4 rounded-xl border-2 border-dashed border-slate-300 bg-slate-50 p-8 text-center">
        <input ref={inputRef} type="file" accept="image/*,.pdf,application/pdf" multiple className="hidden" onChange={e=>setFiles(old=>[...old,...Array.from(e.target.files||[]).filter(isSupportedFile)])}/>
        <div className="text-3xl">🖼️</div><p className="mt-2 font-semibold">Drop screenshots or PDFs here</p><p className="text-sm text-slate-500">or choose image or PDF files from your computer</p>
        <button onClick={()=>inputRef.current?.click()} className="mt-4 rounded-lg bg-slate-900 px-4 py-2 text-sm font-semibold text-white">Choose screenshots / PDFs</button>
      </div>
      {files.length>0 && <div className="mt-4 flex flex-wrap items-center gap-2">{files.map((f,i)=><span key={`${f.name}-${i}`} className="rounded-lg bg-slate-100 px-3 py-2 text-xs"><button className="font-semibold underline" onClick={()=>{const url=URL.createObjectURL(f);const isPdf=isPdfFile(f);setPreview(old=>{if(old)URL.revokeObjectURL(old.url);return { url, isPdf };});}}>{f.name}</button> <button className="ml-2 text-rose-600" onClick={()=>setFiles(old=>old.filter((_,j)=>j!==i))}>×</button></span>)}</div>}
      {preview && <div className="mt-4 rounded-xl border bg-slate-50 p-3"><div className="mb-2 flex items-center justify-between text-sm font-semibold">{preview.isPdf ? "PDF preview" : "Screenshot preview"} <button className="text-slate-500" onClick={()=>{URL.revokeObjectURL(preview.url);setPreview(null);}}>Close</button></div>{preview.isPdf ? <iframe src={preview.url} title="Selected PDF preview" className="h-[440px] w-full rounded-lg border bg-white"/> : <img src={preview.url} alt="Selected WhatsApp screenshot preview" className="max-h-[440px] max-w-full rounded-lg object-contain"/>}</div>}
      <div className="mt-4 rounded-xl border border-slate-200 bg-slate-50 p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <label className="flex items-center gap-2 text-sm font-semibold">
            <input
              type="checkbox"
              checked={useGemini}
              onChange={e => setUseGemini(e.target.checked)}
              className="h-4 w-4 accent-emerald-700"
            />
            High-accuracy Gemini 3.5 Flash-Lite mode
          </label>
          <span className={`rounded-full px-2.5 py-0.5 text-xs font-semibold ${geminiReady ? "bg-emerald-100 text-emerald-800" : "bg-slate-200 text-slate-700"}`}>
            {geminiReady ? (geminiSource === "encrypted" ? "Ready (AES-256 encrypted)" : geminiSource === "env" ? "Ready (.env server-only)" : "Unsaved key") : "Local OCR fallback"}
          </span>
        </div>
        {useGemini && (
          <div className="mt-3 flex flex-wrap items-center gap-2">
            <input
              type="password"
              value={geminiKey}
              onChange={e => setGeminiKey(e.target.value)}
              autoComplete="off"
              placeholder={
                geminiSource === "encrypted"
                  ? "Encrypted key active in HttpOnly cookie (hidden from browser/DevTools)"
                  : geminiSource === "env"
                    ? "Using server .env key (hidden from browser/DevTools)"
                    : "Paste Gemini API key to encrypt & store server-side"
              }
              className="min-w-[280px] flex-1 rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm"
              aria-label="Gemini API key"
            />
            {geminiKey.trim() && (
              <button
                type="button"
                disabled={savingKey}
                onClick={() => saveEncryptedKey(geminiKey)}
                className="rounded-lg bg-emerald-700 px-3 py-2 text-xs font-semibold text-white disabled:opacity-50"
              >
                {savingKey ? "Encrypting..." : "Encrypt & save"}
              </button>
            )}
            {(geminiKey || geminiSource === "encrypted") && (
              <button
                type="button"
                onClick={clearEncryptedKey}
                className="rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs font-semibold text-slate-700"
              >
                Clear key
              </button>
            )}
          </div>
        )}
      </div>

      <div className="mt-4 flex flex-wrap items-end gap-3">
        <label className="text-sm font-medium">OCR languages (local fallback)
          <select value={language} onChange={e=>setLanguage(e.target.value)} className="mt-1 block rounded-lg border border-slate-300 bg-white px-3 py-2">
            {LANGUAGES.map(l=><option key={l.value} value={l.value}>{l.label}</option>)}
          </select>
        </label>
        <button disabled={!files.length||busy} onClick={runExtraction} className="rounded-lg bg-emerald-700 px-5 py-2.5 font-semibold text-white disabled:opacity-50">{busy?"Extracting…":"Extract contacts"}</button>
      </div>
      {busy && <div className="mt-4 h-2 overflow-hidden rounded-full bg-slate-100"><div className="h-full bg-emerald-600 transition-all" style={{width:`${percent}%`}}/></div>}
      {progress && <p className="mt-3 text-sm text-slate-600" role="status">{progress}</p>}
    </section>

    <section className="mt-5 rounded-2xl border bg-white p-5 shadow-sm">
      <div className="flex flex-wrap items-center justify-between gap-3"><div><h2 className="text-lg font-bold">2. Review extracted contacts</h2><p className="text-sm text-slate-500">Edit every value. Records marked for review need extra attention.</p></div>
        <div className="flex flex-wrap gap-2"><button onClick={addRow} className="rounded-lg border px-3 py-2 text-sm font-semibold">+ Add row</button><button disabled={duplicateNumbers.size===0} onClick={removeDuplicates} className="rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-sm font-semibold text-amber-800 disabled:opacity-40">Remove duplicates{duplicateNumbers.size>0?` (${duplicateNumbers.size})`:""}</button><button onClick={()=>setRows([])} className="rounded-lg border px-3 py-2 text-sm font-semibold text-rose-700">Clear</button></div></div>
      <div className="my-4 flex flex-wrap gap-4 text-sm"><span>Rows: <b>{rows.length}</b></span><span>Review flags: <b className="text-amber-700">{flagged}</b></span><span>Duplicate numbers: <b className="text-rose-700">{duplicateNumbers.size}</b></span></div>
      <div className="overflow-x-auto">
        <table className="w-full min-w-[760px] border-collapse text-left text-sm">
          <thead><tr className="border-y bg-slate-50 text-xs uppercase text-slate-500"><th className="p-3">Full Name</th><th className="p-3">Mobile Number</th><th className="p-3">OCR signal</th><th className="p-3">Source / review notes</th><th className="p-3">Action</th></tr></thead>
          <tbody>{rows.length===0?<tr><td colSpan={5} className="p-8 text-center text-slate-400">No contacts yet. Upload screenshots to begin or add a row manually.</td></tr>:rows.map(r=>{
            const dup=duplicateNumbers.has(contactPhoneKey(r.phone));
            return <tr key={r.id} className={`border-b align-top ${r.needsReview||dup?"bg-amber-50/60":""}`}>
              <td className="p-2"><input value={r.name} onChange={e=>updateRow(r.id,"name",e.target.value)} className="w-full rounded-md border border-slate-300 bg-white px-2 py-2" aria-label="Full Name"/></td>
              <td className="p-2"><input value={r.phone} onChange={e=>updateRow(r.id,"phone",e.target.value)} className="w-full rounded-md border border-slate-300 bg-white px-2 py-2 font-mono" aria-label="Mobile Number"/>{dup&&<span className="text-xs font-semibold text-rose-700">Duplicate number</span>}</td>
              <td className="p-3"><span className={`rounded-full px-2 py-1 text-xs font-semibold ${r.confidence>=85?"bg-emerald-100 text-emerald-800":r.confidence>=65?"bg-amber-100 text-amber-800":"bg-rose-100 text-rose-800"}`}>{r.confidence}% OCR confidence</span></td>
              <td className="max-w-[240px] p-3 text-xs text-slate-600"><div>{r.sourceFile}</div><div className="mt-1">{r.notes.join(" · ")}</div><div className="mt-1 italic text-slate-400">{r.sourceText}</div></td>
              <td className="p-3"><button onClick={()=>deleteRow(r.id)} className="font-semibold text-rose-700">Delete</button></td>
            </tr>
          })}</tbody>
        </table>
      </div>
      <p className="mt-3 text-xs leading-5 text-slate-500">Important: the OCR confidence shown is the engine's confidence signal, not a verified probability. Matching two engines does not guarantee correctness. Check names, digits and pairings against the original image before exporting.</p>
    </section>

    <section className="mt-5 rounded-2xl border bg-white p-5 shadow-sm">
      <h2 className="text-lg font-bold">3. Export verified contacts</h2>
      <p className="mt-1 text-sm text-slate-500">Empty names are exported as STUDENT. Phone numbers are stored as text in Excel.</p>
      <div className="mt-4 flex flex-wrap gap-3"><button disabled={!rows.length} onClick={exportXlsx} className="rounded-lg bg-emerald-700 px-5 py-3 font-semibold text-white disabled:opacity-50">Download Excel (.xlsx)</button><button disabled={!rows.length} onClick={exportPdf} className="rounded-lg border border-emerald-700 bg-emerald-50 px-5 py-3 font-semibold text-emerald-800 disabled:opacity-50">Download PDF (.pdf)</button><button disabled={!rows.length} onClick={exportCsv} className="rounded-lg border border-slate-300 px-5 py-3 font-semibold disabled:opacity-50">Download UTF-8 CSV</button></div>
    </section>
    <footer className="py-6 text-xs leading-5 text-slate-500">Local processing · No database · No paid OCR API. Initial dependency and OCR model downloads require internet. See README for setup, privacy details and OCR limitations.</footer>
  </main>;
}