import crypto from "node:crypto";
import path from "node:path";
import zlib from "node:zlib";

export const MAX_ZIP_BYTES = 60 * 1024 * 1024; // 60 MB safety limit
export const MAX_PDF_BYTES = 25 * 1024 * 1024; // 25 MB per PDF limit

const DEFAULT_DRIVE_UPLOAD_URL =
  process.env.GOOGLE_APPS_SCRIPT_WEBAPP_URL ||
  process.env.VITE_GOOGLE_APPS_SCRIPT_WEBAPP_URL ||
  "https://script.google.com/macros/s/AKfycby2Hc7RXsTVAromMX43c0QyoOsCJumAbDD5KzXDV6p1LuuMomBfp44KjMoTtbaO_SWFig/exec";

const STOP_WORDS = new Set([
  "and",
  "of",
  "in",
  "for",
  "to",
  "the",
  "a",
  "an",
  "with",
  "using",
  "introduction",
  "principles",
  "basics",
  "fundamentals",
  "elements",
  "engineering",
]);

export interface ExtractedZipPdf {
  fileName: string;
  buffer: Buffer;
  sha256: string;
}

export type DetectedSourceType = "zip" | "pdf" | "html" | "unknown";

/**
 * Inspects file magic bytes (with Content-Type fallback) to reliably distinguish
 * real ZIP archives, direct PDF files, and HTML error/webpage responses.
 */
export function detectDownloadedFileType(
  buf: Buffer,
  contentType?: string | null,
): DetectedSourceType {
  if (buf.length >= 4) {
    // ZIP magic bytes: PK\x03\x04, PK\x05\x06 (empty zip), PK\x07\x08 (spanned)
    const sig = buf.readUInt32LE(0);
    if (sig === 0x04034b50 || sig === 0x06054b50 || sig === 0x08074b50) {
      return "zip";
    }
    // PDF magic bytes: %PDF
    if (buf[0] === 0x25 && buf[1] === 0x50 && buf[2] === 0x44 && buf[3] === 0x46) {
      return "pdf";
    }
  }

  const ct = String(contentType || "").toLowerCase();
  const headText = buf.subarray(0, Math.min(buf.length, 256)).toString("latin1").trimStart().toLowerCase();

  if (ct.includes("application/pdf")) return "pdf";
  if (ct.includes("application/zip") || ct.includes("x-zip-compressed")) return "zip";
  if (
    ct.includes("text/html") ||
    headText.startsWith("<!doctype html") ||
    headText.startsWith("<html") ||
    headText.startsWith("<!--") ||
    headText.startsWith("<head")
  ) {
    return "html";
  }

  return "unknown";
}

export function derivePdfFileName(
  downloadUrl: string,
  contentDisposition?: string | null,
  fallbackTitle?: string,
): string {
  if (contentDisposition) {
    const utf8Match = contentDisposition.match(/filename\*=UTF-8''([^;\r\n]+)/i);
    if (utf8Match?.[1]) {
      try {
        const decoded = path.basename(decodeURIComponent(utf8Match[1].trim()));
        if (decoded) return decoded.toLowerCase().endsWith(".pdf") ? decoded : `${decoded}.pdf`;
      } catch {
        // Fallback to standard filename parsing
      }
    }
    const plainMatch = contentDisposition.match(/filename="?([^";\r\n]+)"?/i);
    if (plainMatch?.[1]) {
      const cleaned = path.basename(plainMatch[1].trim());
      if (cleaned) return cleaned.toLowerCase().endsWith(".pdf") ? cleaned : `${cleaned}.pdf`;
    }
  }

  try {
    const u = new URL(downloadUrl);
    const base = path.basename(decodeURIComponent(u.pathname));
    if (base && base !== "/" && base !== ".") {
      return base.toLowerCase().endsWith(".pdf") ? base : `${base}.pdf`;
    }
  } catch {
    // Fallback below
  }

  const safeFallback = (fallbackTitle || "question-paper")
    .replace(/[^a-zA-Z0-9._-]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 80);
  return `${safeFallback || "question-paper"}.pdf`;
}

/**
 * Extracts PDF entries from a downloaded buffer, handling both real ZIP archives
 * and mislabeled direct PDF files seamlessly.
 */
export function extractPdfEntriesFromBuffer(
  buf: Buffer,
  options: {
    downloadUrl: string;
    contentType?: string | null;
    contentDisposition?: string | null;
    fallbackTitle?: string;
  },
): { detectedType: DetectedSourceType; entries: ExtractedZipPdf[]; reason?: string } {
  const detectedType = detectDownloadedFileType(buf, options.contentType);

  if (detectedType === "pdf") {
    if (buf.length < 64) {
      return { detectedType, entries: [], reason: "Downloaded PDF is unexpectedly small/empty." };
    }
    if (buf.length > MAX_PDF_BYTES) {
      return { detectedType, entries: [], reason: "Downloaded PDF exceeds the 25 MB limit." };
    }
    const fileName = derivePdfFileName(
      options.downloadUrl,
      options.contentDisposition,
      options.fallbackTitle,
    );
    const sha256 = crypto.createHash("sha256").update(buf).digest("hex");
    return {
      detectedType,
      entries: [{ fileName, buffer: buf, sha256 }],
    };
  }

  if (detectedType === "zip") {
    try {
      const entries = extractPdfEntriesFromZip(buf);
      return { detectedType, entries };
    } catch (err) {
      return {
        detectedType: "unknown",
        entries: [],
        reason: (err as Error).message || "Corrupted or invalid ZIP archive.",
      };
    }
  }

  if (detectedType === "html") {
    return {
      detectedType,
      entries: [],
      reason: "Source URL returned an HTML webpage instead of a ZIP or PDF archive.",
    };
  }

  return {
    detectedType,
    entries: [],
    reason: `Unsupported file format (Content-Type: ${options.contentType || "unknown"}).`,
  };
}

/**
 * Pure-Node ZIP extractor for .pdf files (zero external OS binary dependencies).
 * Supports STORE (method 0) and DEFLATE (method 8) using the Central Directory.
 * Immune to zip-slip because only sanitized basenames are returned in memory.
 */
export function extractPdfEntriesFromZip(zipBuf: Buffer): ExtractedZipPdf[] {
  const results: ExtractedZipPdf[] = [];

  // Find End of Central Directory (EOCD) signature 0x06054b50 from the end
  let eocdOffset = -1;
  const searchStart = Math.max(0, zipBuf.length - 65557);
  for (let i = zipBuf.length - 22; i >= searchStart; i -= 1) {
    if (zipBuf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset === -1) {
    throw new Error("Invalid ZIP archive: End of Central Directory record not found.");
  }

  const totalEntries = zipBuf.readUInt16LE(eocdOffset + 10);
  let cdOffset = zipBuf.readUInt32LE(eocdOffset + 16);

  for (let idx = 0; idx < totalEntries && cdOffset + 46 <= zipBuf.length; idx += 1) {
    if (zipBuf.readUInt32LE(cdOffset) !== 0x02014b50) break;

    const method = zipBuf.readUInt16LE(cdOffset + 10);
    const compressedSize = zipBuf.readUInt32LE(cdOffset + 20);
    const uncompressedSize = zipBuf.readUInt32LE(cdOffset + 24);
    const fileNameLen = zipBuf.readUInt16LE(cdOffset + 28);
    const extraLen = zipBuf.readUInt16LE(cdOffset + 30);
    const commentLen = zipBuf.readUInt16LE(cdOffset + 32);
    const localHeaderOffset = zipBuf.readUInt32LE(cdOffset + 42);

    const rawName = zipBuf.subarray(cdOffset + 46, cdOffset + 46 + fileNameLen).toString("utf8");
    cdOffset += 46 + fileNameLen + extraLen + commentLen;

    // Skip directories, macOS metadata, and non-PDFs
    if (rawName.endsWith("/") || rawName.includes("__MACOSX/")) continue;
    const baseName = path.basename(rawName);
    if (!baseName || baseName.startsWith(".") || !baseName.toLowerCase().endsWith(".pdf")) continue;
    if (uncompressedSize > MAX_PDF_BYTES || compressedSize > MAX_PDF_BYTES) continue;
    if (localHeaderOffset + 30 > zipBuf.length) continue;
    if (zipBuf.readUInt32LE(localHeaderOffset) !== 0x04034b50) continue;

    const localNameLen = zipBuf.readUInt16LE(localHeaderOffset + 26);
    const localExtraLen = zipBuf.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + compressedSize;
    if (dataEnd > zipBuf.length) continue;

    const compressed = zipBuf.subarray(dataStart, dataEnd);
    let pdfBuf: Buffer | null = null;
    try {
      if (method === 0) {
        pdfBuf = Buffer.from(compressed);
      } else if (method === 8) {
        pdfBuf = zlib.inflateRawSync(compressed, { maxOutputLength: MAX_PDF_BYTES });
      }
    } catch {
      continue;
    }

    if (!pdfBuf || pdfBuf.length < 64) continue;
    const sha256 = crypto.createHash("sha256").update(pdfBuf).digest("hex");
    results.push({ fileName: baseName, buffer: pdfBuf, sha256 });
  }

  return results;
}

export function normalizeText(text: string): string {
  return String(text || "")
    .toLowerCase()
    .replace(/\bdata\s+base\b/g, "database")
    .replace(/\bcomputer\s+organisation\b/g, "computer organization")
    .replace(/\bmaths\b/g, "mathematics")
    .replace(/\bprog\b/g, "programming")
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Strips NUL (\x00) bytes (common in UTF-16BE PDF text streams) and non-printable
 * control characters so PostgreSQL UTF-8 inserts never fail.
 */
export function sanitizePgText(value: string | null | undefined): string {
  return String(value ?? "")
    .replace(/\u0000/g, "")
    .replace(/[\x01-\x08\x0B\x0C\x0E-\x1F\x7F]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function unescapePdfString(str: string): string {
  return sanitizePgText(
    str
      .replace(/\\([()\\])/g, "$1")
      .replace(/\\n/g, " ")
      .replace(/\\r/g, " ")
      .replace(/\\t/g, " "),
  );
}

function collapseKerningSpaces(text: string): string {
  return text
    .replace(/\b(20\d)\s+(\d)\b/g, "$1$2")
    .replace(/\b([A-Za-z])\s+([A-Za-z])\s+([A-Za-z])\b/g, "$1$2$3")
    .replace(/\b([A-Z])\s+([A-Z][a-z]{2,})\b/g, (_, a: string, b: string) => a + b.toLowerCase())
    .replace(/\bJ\s+uly\b/gi, "July")
    .replace(/\bJ\s+une\b/gi, "June")
    .replace(/\bJ\s+an\b/gi, "Jan")
    .replace(/\bD\s+ec\b/gi, "Dec")
    .replace(/\bM\s+ax\b/gi, "Max")
    .replace(/\bS\s+emester\b/gi, "Semester")
    .replace(/\s+/g, " ")
    .trim();
}

export function isReadableTitle(title: string | null | undefined): boolean {
  if (!title || title.length < 4) return false;
  if (/[¸Àø£ß]/.test(title)) return false;
  return /[a-zA-Z]{3,}/.test(title);
}

export function extractPdfHeader(fileBuf: Buffer): {
  title: string | null;
  semester: string | null;
  examSession: string | null;
} {
  const raw = fileBuf.toString("latin1");
  const chunks: string[] = [];
  const streamRe = /stream\r?\n([\s\S]*?)\r?\nendstream/g;
  let m: RegExpExecArray | null;

  while ((m = streamRe.exec(raw)) && chunks.length < 12) {
    try {
      const dec = zlib.inflateSync(Buffer.from(m[1], "latin1")).toString("latin1");
      if (!dec.includes("Tj") && !dec.includes("TJ")) continue;
      const tjParts = [...dec.matchAll(/\(([^()\\]*(?:\\.[^()\\]*)*)\)\s*Tj/g)].map((x) =>
        unescapePdfString(x[1]),
      );
      const tJParts = [...dec.matchAll(/\[([\s\S]*?)\]\s*TJ/g)].map((x) =>
        [...x[1].matchAll(/\(([^()\\]*(?:\\.[^()\\]*)*)\)/g)]
          .map((y) => unescapePdfString(y[1]))
          .join(""),
      );
      const combined = collapseKerningSpaces([...tjParts, ...tJParts].join(" "));
      if (combined) chunks.push(combined);
    } catch {
      // Ignore non-FlateDecode / image streams
    }
  }

  const fullText = collapseKerningSpaces(chunks.join(" "));
  if (!fullText) return { title: null, semester: null, examSession: null };

  const semMatch = fullText.match(
    /\b(First|Second|Third|Fourth|Fifth|Sixth|Seventh|Eighth|1st|2nd|3rd|4th|5th|6th|7th|8th)\s*(?:\/\s*(?:Second|2nd))?\s*Semester\b/i,
  );
  const semester = semMatch ? semMatch[0].replace(/\s+/g, " ").trim() : null;

  const sessionMatch = fullText.match(
    /\b(Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:tember)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\s*[/\-–]?\s*(20\d{2})\b/i,
  );
  const examSession = sessionMatch
    ? `${sessionMatch[1].slice(0, 3).charAt(0).toUpperCase()}${sessionMatch[1].slice(1, 3).toLowerCase()} ${sessionMatch[2]}`
    : null;

  let title: string | null = null;
  const titleMatch = fullText.match(
    /Examinations?\s*[,.-]?\s*(?:[A-Za-z]+\s*\/?\s*[A-Za-z]*\s*20\d{2})\s+([\s\S]{3,140}?)(?:\s*Duration\s*:|\s*Max\.?\s*Marks|\s*Time\s*:|\s*Note\s*:|\s*\(CBCS|\s*\(Autonomous)/i,
  );
  if (titleMatch?.[1]) {
    title = sanitizePgText(titleMatch[1])
      .replace(/\([^)]*\)/g, " ")
      .replace(/\s*Duration\s*:.*$/i, "")
      .replace(/\s+/g, " ")
      .replace(/^[^A-Za-z0-9]+|[^A-Za-z0-9]+$/g, "")
      .trim();
    if (title && title === title.toUpperCase()) {
      title = title
        .toLowerCase()
        .split(" ")
        .map((w, i) =>
          i > 0 && ["and", "of", "in", "for", "to", "the", "with", "on", "a", "an"].includes(w)
            ? w
            : w.charAt(0).toUpperCase() + w.slice(1),
        )
        .join(" ");
    }
  }

  return {
    title: title && title.length >= 3 ? sanitizePgText(title) : null,
    semester: semester ? sanitizePgText(semester) : null,
    examSession: examSession ? sanitizePgText(examSession) : null,
  };
}

export async function extractPdfHeaderWithGemini(fileBuf: Buffer): Promise<{
  title: string | null;
  semester: string | null;
  examSession: string | null;
} | null> {
  const apiKey = (process.env.GEMINI_API_KEY || "").trim().replace(/^["']|["']$/g, "");
  if (!apiKey || fileBuf.length > 8 * 1024 * 1024) return null;

  const prompt =
    'Read page 1 of this engineering exam question paper PDF. Return ONLY valid JSON with keys: {"title": string|null, "semester": string|null, "examSession": string|null}. Put the exact printed Subject Name (NOT the course code) in "title".';

  const models = ["gemini-2.0-flash", "gemini-flash-latest", "gemini-1.5-flash"];
  for (const model of models) {
    try {
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(apiKey)}`;
      const res = await fetch(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-goog-api-key": apiKey,
        },
        body: JSON.stringify({
          contents: [
            {
              role: "user",
              parts: [
                { text: prompt },
                {
                  inline_data: {
                    mime_type: "application/pdf",
                    data: fileBuf.toString("base64"),
                  },
                },
              ],
            },
          ],
          generationConfig: { temperature: 0, maxOutputTokens: 200 },
        }),
        signal: AbortSignal.timeout(15000),
      });
      if (!res.ok) continue;
      const data = (await res.json()) as { candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }> };
      const text = data?.candidates?.[0]?.content?.parts?.[0]?.text || "";
      const jsonMatch = text.match(/\{[\s\S]*\}/);
      if (!jsonMatch) continue;
      const parsed = JSON.parse(jsonMatch[0]) as {
        title?: unknown;
        semester?: unknown;
        examSession?: unknown;
      };
      if (typeof parsed.title === "string" && parsed.title.trim()) {
        return {
          title: parsed.title.trim(),
          semester: typeof parsed.semester === "string" ? parsed.semester.trim() : null,
          examSession: typeof parsed.examSession === "string" ? parsed.examSession.trim() : null,
        };
      }
    } catch {
      // Try next fallback model
    }
  }
  return null;
}

export function extractCourseCode(text: string): string | null {
  const upper = String(text || "").toUpperCase();
  const m = upper.match(
    /(?:^|[\s._/-])((?:1P?B[A-Z]{2,6}\d{3}[A-Z]?(?:-\d{3}[A-Z]?)?)|(?:\d{2}[A-Z]{2,10}\d{2,3}[A-Z]?)|(?:B[A-Z]{2,6}\d{3}[A-Z]?))(?=$|[\s._/-])/,
  );
  return m ? m[1] : null;
}

export function extractExamSession(text: string, fallbackYear?: string | null): string | null {
  const m = String(text || "").match(
    /\b(jan|january|feb|february|mar|march|apr|april|may|jun|june|jul|july|aug|august|sep|september|oct|october|nov|november|dec|december)[\s._/-]*(20\d{2})\b/i,
  );
  if (m) {
    const mon = m[1].slice(0, 3);
    return `${mon.charAt(0).toUpperCase()}${mon.slice(1).toLowerCase()} ${m[2]}`;
  }
  const yr = String(text || "").match(/\b(20\d{2})\b/);
  return yr ? yr[1] : fallbackYear || null;
}

export function extractSemNum(text?: string | null): number | null {
  const t = String(text || "").toLowerCase();
  if (/\b(eighth|8th|viii)\b/.test(t)) return 8;
  if (/\b(seventh|7th|vii)\b/.test(t)) return 7;
  if (/\b(sixth|6th|vi)\b/.test(t)) return 6;
  if (/\b(fifth|5th|v)\b/.test(t)) return 5;
  if (/\b(fourth|4th|iv)\b/.test(t)) return 4;
  if (/\b(third|3rd|iii)\b/.test(t)) return 3;
  if (/\b(second|2nd|ii)\b/.test(t)) return 2;
  if (/\b(first|1st|i)\b/.test(t)) return 1;
  return null;
}

function computeTitleScore(detectedTitle: string, subjectName: string): number {
  const normA = normalizeText(detectedTitle);
  const normB = normalizeText(subjectName);
  if (!normA || !normB) return 0;
  if (normA === normB) return 1.0;
  if (normA.includes(normB) || normB.includes(normA)) {
    const ratio = Math.min(normA.length, normB.length) / Math.max(normA.length, normB.length);
    return Math.max(0.86, 0.8 + ratio * 0.18);
  }

  const rawA = normA.split(" ").filter((t) => t.length >= 2);
  const rawB = normB.split(" ").filter((t) => t.length >= 2);
  const keyA = new Set(rawA.filter((t) => !STOP_WORDS.has(t)));
  const keyB = new Set(rawB.filter((t) => !STOP_WORDS.has(t)));
  if (keyA.size === 0 || keyB.size === 0) return 0;

  let overlap = 0;
  for (const t of keyA) {
    if (keyB.has(t)) overlap += 1;
  }
  if (overlap === 0) return 0;
  const precision = overlap / keyA.size;
  const recall = overlap / keyB.size;
  return (2 * precision * recall) / (precision + recall);
}

export function matchSubjectByTitle(
  detectedTitle: string | null,
  detectedCode: string | null,
  semHint: string | null,
  subjectsList: Array<{ id: number; name: string; semesterId: number }>,
  aliasMap: Map<string, number>,
  semNumById: Map<number, number | null>,
) {
  if (detectedCode && aliasMap.has(detectedCode)) {
    const sid = aliasMap.get(detectedCode)!;
    const subj = subjectsList.find((s) => s.id === sid);
    if (subj) {
      return {
        suggestedSubjectId: subj.id,
        confidence: 0.98,
        matchReason: `Exact alias match (${detectedCode})`,
        alternatives: [],
      };
    }
  }

  if (!detectedTitle || !isReadableTitle(detectedTitle)) {
    return {
      suggestedSubjectId: null,
      confidence: 0,
      matchReason: "No readable Subject Title detected in PDF header",
      alternatives: [],
    };
  }

  const targetSemNum = extractSemNum(semHint);
  const scored = subjectsList
    .map((s) => {
      let score = computeTitleScore(detectedTitle, s.name);
      const sSemNum = semNumById.get(s.semesterId) ?? null;
      if (score >= 0.45 && targetSemNum && sSemNum === targetSemNum) {
        score = Math.min(0.97, score + 0.08);
      }
      return {
        subjectId: s.id,
        subjectName: s.name,
        semesterName: sSemNum ? `Sem ${sSemNum}` : "",
        branchShortName: "",
        score: Number(score.toFixed(3)),
        reason:
          score >= 0.9
            ? "PDF title exact/strong match"
            : score >= 0.65
            ? "PDF title fuzzy match"
            : "Low title similarity",
      };
    })
    .filter((s) => s.score >= 0.45)
    .sort((a, b) => b.score - a.score);

  const top = scored[0];
  if (!top) {
    return {
      suggestedSubjectId: null,
      confidence: 0,
      matchReason: `No subject matched "${detectedTitle.slice(0, 32)}"`,
      alternatives: [],
    };
  }

  return {
    suggestedSubjectId: top.subjectId,
    confidence: top.score,
    matchReason: top.reason,
    alternatives: scored.slice(0, 3),
  };
}

export async function uploadPdfToGoogleDrive(pdfBuf: Buffer, fileName: string): Promise<string> {
  const res = await fetch(DEFAULT_DRIVE_UPLOAD_URL, {
    method: "POST",
    headers: { "Content-Type": "text/plain;charset=utf-8" },
    body: JSON.stringify({
      fileBase64: pdfBuf.toString("base64"),
      fileName,
      mimeType: "application/pdf",
    }),
    signal: AbortSignal.timeout(45000),
  });
  if (!res.ok) {
    throw new Error(`Drive upload HTTP ${res.status}`);
  }
  const data = (await res.json()) as { status?: string; url?: string; fileUrl?: string; message?: string; error?: string };
  const url = data?.fileUrl || data?.url;
  if ((data?.status && data.status !== "success") || !url) {
    throw new Error(data?.message || data?.error || "Google Drive uploader returned no URL");
  }
  return url;
}
