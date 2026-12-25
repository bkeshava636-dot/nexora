#!/usr/bin/env node
/**
 * SEM Question Paper ZIP Extractor & Subject-Name-First Matcher
 *
 * Reads the ACTUAL printed Subject Title from page 1 of each extracted PDF
 * (e.g. "DATA BASE MANAGEMENT SYSTEMS", "ANALYSIS AND DESIGN OF ALGORITHMS")
 * using zero-dependency PDF stream extraction, then matches against Nexora's
 * subjects (focusing on subject name rather than scheme-dependent course codes).
 *
 * Usage:
 *   node scripts/extract-sem-qps.mjs --dry-run --limit=2
 *   node scripts/extract-sem-qps.mjs --zip-id=152 --upload-drive --commit
 *
 * Flags:
 *   --dry-run       Inspect ZIPs and print match accuracy report without DB/Drive writes (default if --commit omitted)
 *   --limit=N       Maximum number of ZIP archives to process (default: 2)
 *   --zip-id=ID     Process only a specific semester_qps.id
 *   --upload-drive  Upload extracted PDFs to Google Drive via Nexora's Apps Script uploader
 *   --use-ocr       Use Gemini Vision OCR fallback for scanned PDFs with no selectable title (requires GEMINI_API_KEY)
 *   --commit        Insert matched papers into qp_import_queue for admin review (never auto-publishes!)
 */

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { execFileSync } from "node:child_process";

const args = process.argv.slice(2);
const hasFlag = (name) => args.includes(`--${name}`);
const getArg = (name) => {
  const found = args.find((a) => a.startsWith(`--${name}=`));
  return found ? found.slice(name.length + 3) : null;
};

const LIMIT = Math.max(1, Number(getArg("limit") || 2));
const ZIP_ID = getArg("zip-id") ? Number(getArg("zip-id")) : null;
const COMMIT = hasFlag("commit");
const UPLOAD_DRIVE = hasFlag("upload-drive");
const USE_OCR = hasFlag("use-ocr") || Boolean(process.env.GEMINI_API_KEY);
const GEMINI_API_KEY = (process.env.GEMINI_API_KEY || "").trim().replace(/^["']|["']$/g, "");
const DRY_RUN = hasFlag("dry-run") || !COMMIT;

const MAX_PDF_BYTES = 25 * 1024 * 1024; // 25 MB per PDF safety cap
const DRIVE_UPLOAD_URL =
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

function normalizeText(text) {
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

function unescapePdfString(str) {
  return str
    .replace(/\\([()\\])/g, "$1")
    .replace(/\\n/g, " ")
    .replace(/\\r/g, " ")
    .replace(/\\t/g, " ");
}

function collapseKerningSpaces(text) {
  // Fixes PDF kerning splits like "J uly 202 6" -> "July 2026", "C SE" -> "CSE", "F Undamentals" -> "Fundamentals"
  return text
    .replace(/\b(20\d)\s+(\d)\b/g, "$1$2")
    .replace(/\b([A-Za-z])\s+([A-Za-z])\s+([A-Za-z])\b/g, "$1$2$3")
    .replace(/\b([A-Z])\s+([A-Z][a-z]{2,})\b/g, (_, a, b) => a + b.toLowerCase())
    .replace(/\bJ\s+uly\b/gi, "July")
    .replace(/\bJ\s+une\b/gi, "June")
    .replace(/\bJ\s+an\b/gi, "Jan")
    .replace(/\bD\s+ec\b/gi, "Dec")
    .replace(/\bM\s+ax\b/gi, "Max")
    .replace(/\bS\s+emester\b/gi, "Semester")
    .replace(/\s+/g, " ")
    .trim();
}

function isReadableTitle(title) {
  if (!title || title.length < 4) return false;
  // Reject legacy non-Unicode font mojibake (common in Kannada Nudi/Baraha PDFs)
  if (/[¸Àø£ß]/.test(title)) return false;
  return /[a-zA-Z]{3,}/.test(title);
}

/**
 * Gemini Vision OCR fallback for scanned PDFs or PDFs with unreadable headers.
 * Called ONLY when zero-dependency text extraction returns no readable Subject Title.
 */
async function extractPdfHeaderWithGemini(fileBuf) {
  if (!GEMINI_API_KEY || fileBuf.length > 8 * 1024 * 1024) {
    return null;
  }

  const prompt =
    'Read page 1 of this engineering exam question paper PDF. Return ONLY valid JSON with keys: {"title": string|null, "semester": string|null, "examSession": string|null}. Put the exact printed Subject Name (NOT the course code) in "title".';

  const models = ["gemini-2.0-flash", "gemini-flash-latest", "gemini-1.5-flash"];
  for (const model of models) {
    try {
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(GEMINI_API_KEY)}`;
      const res = await fetch(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-goog-api-key": GEMINI_API_KEY,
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
          generationConfig: {
            temperature: 0,
            maxOutputTokens: 200,
          },
        }),
        signal: AbortSignal.timeout(15000),
      });

      if (!res.ok) continue;
      const data = await res.json();
      const text = data?.candidates?.[0]?.content?.parts?.[0]?.text || "";
      const jsonMatch = text.match(/\{[\s\S]*\}/);
      if (!jsonMatch) continue;
      const parsed = JSON.parse(jsonMatch[0]);
      if (parsed && typeof parsed.title === "string" && parsed.title.trim()) {
        return {
          title: parsed.title.trim(),
          semester: typeof parsed.semester === "string" ? parsed.semester.trim() : null,
          examSession: typeof parsed.examSession === "string" ? parsed.examSession.trim() : null,
        };
      }
    } catch {
      // Try next fallback model silently
    }
  }
  return null;
}

/**
 * Zero-dependency PDF page-1 header extractor.
 * Reads FlateDecode content streams to pull the printed Subject Title,
 * Semester, and Exam Session from BITM/VTU question papers.
 */
function extractPdfHeader(fileBuf) {
  const raw = fileBuf.toString("latin1");
  const chunks = [];
  const streamRe = /stream\r?\n([\s\S]*?)\r?\nendstream/g;
  let m;

  while ((m = streamRe.exec(raw)) && chunks.length < 12) {
    try {
      const dec = zlib.inflateSync(Buffer.from(m[1], "latin1")).toString("latin1");
      if (!dec.includes("Tj") && !dec.includes("TJ")) continue;
      const tjParts = [...dec.matchAll(/\(([^()\\]*(?:\\.[^()\\]*)*)\)\s*Tj/g)].map((x) =>
        unescapePdfString(x[1])
      );
      const tJParts = [...dec.matchAll(/\[([\s\S]*?)\]\s*TJ/g)].map((x) =>
        [...x[1].matchAll(/\(([^()\\]*(?:\\.[^()\\]*)*)\)/g)]
          .map((y) => unescapePdfString(y[1]))
          .join("")
      );
      const combined = collapseKerningSpaces([...tjParts, ...tJParts].join(" "));
      if (combined) chunks.push(combined);
    } catch {
      // Skip non-FlateDecode / image streams
    }
  }

  const fullText = collapseKerningSpaces(chunks.join(" "));
  if (!fullText) {
    return { title: null, semester: null, examSession: null, rawHeader: "" };
  }

  // Extract semester (e.g. "Fourth Semester", "1st Semester")
  const semMatch = fullText.match(
    /\b(First|Second|Third|Fourth|Fifth|Sixth|Seventh|Eighth|1st|2nd|3rd|4th|5th|6th|7th|8th)\s*(?:\/\s*(?:Second|2nd))?\s*Semester\b/i
  );
  const semester = semMatch ? semMatch[0].replace(/\s+/g, " ").trim() : null;

  // Extract exam session (e.g. "July 2026", "Dec 2025")
  const sessionMatch = fullText.match(
    /\b(Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:tember)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\s*[/\-–]?\s*(20\d{2})\b/i
  );
  const examSession = sessionMatch
    ? `${sessionMatch[1].slice(0, 3).charAt(0).toUpperCase()}${sessionMatch[1].slice(1, 3).toLowerCase()} ${sessionMatch[2]}`
    : null;

  // Extract printed Subject Title between "Examinations, <Month Year>" and "Duration:" / "Max. Marks:"
  let title = null;
  const titleMatch = fullText.match(
    /Examinations?\s*[,.-]?\s*(?:[A-Za-z]+\s*\/?\s*[A-Za-z]*\s*20\d{2})\s+([\s\S]{3,140}?)(?:\s+Duration\s*:|\s+Max\.?\s*Marks|\s+Time\s*:|\s+Note\s*:|\s+\(CBCS|\s+\(Autonomous)/i
  );
  if (titleMatch && titleMatch[1]) {
    title = titleMatch[1]
      .replace(/\([^)]*\)/g, " ")
      .replace(/\s+/g, " ")
      .replace(/^[^A-Za-z0-9]+|[^A-Za-z0-9]+$/g, "")
      .trim();
    // Convert ALL CAPS titles to clean Title Case for readability
    if (title && title === title.toUpperCase()) {
      title = title
        .toLowerCase()
        .split(" ")
        .map((w, i) =>
          i > 0 && ["and", "of", "in", "for", "to", "the", "with", "on", "a", "an"].includes(w)
            ? w
            : w.charAt(0).toUpperCase() + w.slice(1)
        )
        .join(" ");
    }
  }

  return { title: title && title.length >= 3 ? title : null, semester, examSession, rawHeader: fullText.slice(0, 260) };
}

function extractCourseCode(text) {
  const upper = String(text || "").toUpperCase();
  const m = upper.match(
    /(?:^|[\s._/-])((?:1P?B[A-Z]{2,6}\d{3}[A-Z]?(?:-\d{3}[A-Z]?)?)|(?:\d{2}[A-Z]{2,10}\d{2,3}[A-Z]?)|(?:B[A-Z]{2,6}\d{3}[A-Z]?))(?=$|[\s._/-])/
  );
  return m ? m[1] : null;
}

function extractExamSession(text, fallbackYear) {
  const m = String(text || "").match(
    /\b(jan|january|feb|february|mar|march|apr|april|may|jun|june|jul|july|aug|august|sep|september|oct|october|nov|november|dec|december)[\s._/-]*(20\d{2})\b/i
  );
  if (m) {
    const mon = m[1].slice(0, 3);
    return `${mon.charAt(0).toUpperCase()}${mon.slice(1).toLowerCase()} ${m[2]}`;
  }
  const yr = String(text || "").match(/\b(20\d{2})\b/);
  return yr ? yr[1] : fallbackYear || null;
}

function extractSemNum(text) {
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

function computeTitleScore(detectedTitle, subjectName) {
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
  // Harmonic F1-like similarity weighted slightly toward coverage of both titles
  const precision = overlap / keyA.size;
  const recall = overlap / keyB.size;
  return (2 * precision * recall) / (precision + recall);
}

function matchSubject(detectedTitle, detectedCode, semHint, subjects, aliasMap, semNumById) {
  // Priority 1: Exact learned course code alias
  if (detectedCode && aliasMap.has(detectedCode)) {
    const sid = aliasMap.get(detectedCode);
    const subj = subjects.find((s) => s.id === sid);
    if (subj) {
      return {
        suggestedSubjectId: subj.id,
        suggestedSubjectName: subj.name,
        confidence: 0.98,
        matchReason: `Exact alias match (${detectedCode})`,
        alternatives: [],
      };
    }
  }

  // Priority 2: Subject-name-first matching using REAL PDF Page-1 printed title!
  if (!detectedTitle) {
    return {
      suggestedSubjectId: null,
      suggestedSubjectName: null,
      confidence: 0,
      matchReason: "No selectable title text in PDF header (may be scanned)",
      alternatives: [],
    };
  }

  const targetSemNum = extractSemNum(semHint);
  const scored = subjects
    .map((s) => {
      let score = computeTitleScore(detectedTitle, s.name);
      const sSemNum = semNumById.get(s.semesterId) ?? null;
      if (score >= 0.45 && targetSemNum && sSemNum === targetSemNum) {
        score = Math.min(0.97, score + 0.08);
      }
      return {
        subjectId: s.id,
        subjectName: s.name,
        semesterId: s.semesterId,
        semNum: sSemNum,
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
      suggestedSubjectName: null,
      confidence: 0,
      matchReason: `No subject closely matched "${detectedTitle.slice(0, 32)}"`,
      alternatives: [],
    };
  }

  return {
    suggestedSubjectId: top.subjectId,
    suggestedSubjectName: top.subjectName,
    confidence: top.score,
    matchReason: top.reason,
    alternatives: scored.slice(0, 3).map((x) => ({
      subjectId: x.subjectId,
      subjectName: x.subjectName,
      semesterName: x.semNum ? `Sem ${x.semNum}` : "",
      branchShortName: "",
      score: x.score,
      reason: x.reason,
    })),
  };
}

function collectPdfs(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      collectPdfs(full, out);
    } else if (entry.isFile() && entry.name.toLowerCase().endsWith(".pdf")) {
      out.push(full);
    }
  }
  return out;
}

async function extractZip(zipPath, destDir) {
  fs.mkdirSync(destDir, { recursive: true });
  if (process.platform === "win32") {
    execFileSync(
      "powershell",
      [
        "-NoProfile",
        "-Command",
        `Expand-Archive -LiteralPath '${zipPath.replace(/'/g, "''")}' -DestinationPath '${destDir.replace(/'/g, "''")}' -Force`,
      ],
      { stdio: "pipe" }
    );
  } else {
    execFileSync("unzip", ["-oq", zipPath, "-d", destDir], { stdio: "pipe" });
  }
}

async function uploadPdfToDrive(filePath, fileName) {
  const fileBuffer = fs.readFileSync(filePath);
  const res = await fetch(DRIVE_UPLOAD_URL, {
    method: "POST",
    headers: { "Content-Type": "text/plain;charset=utf-8" },
    body: JSON.stringify({
      fileBase64: fileBuffer.toString("base64"),
      fileName,
      mimeType: "application/pdf",
    }),
  });
  if (!res.ok) throw new Error(`Drive upload failed with HTTP ${res.status}`);
  const data = await res.json();
  const url = data?.fileUrl || data?.url;
  if ((data?.status && data.status !== "success") || !url) {
    throw new Error(data?.message || "Drive uploader returned no URL");
  }
  return url;
}

async function main() {
  const apiBase = process.env.API_BASE_URL || "https://nexora-rp09.onrender.com";
  console.log(`Mode: ${DRY_RUN ? "DRY-RUN (no writes)" : "COMMIT"} | Limit: ${LIMIT} | Upload Drive: ${UPLOAD_DRIVE}`);

  const [qpsRes, subjectsRes, semestersRes] = await Promise.all([
    fetch(`${apiBase}/api/semester-qps`),
    fetch(`${apiBase}/api/subjects`),
    fetch(`${apiBase}/api/semesters`),
  ]);

  if (!qpsRes.ok) throw new Error(`Failed to fetch semester QPs: HTTP ${qpsRes.status}`);
  const allQps = await qpsRes.json();
  const subjects = subjectsRes.ok ? await subjectsRes.json() : [];
  const semesters = semestersRes.ok ? await semestersRes.json() : [];

  const semNumById = new Map();
  for (const s of semesters) {
    semNumById.set(s.id, extractSemNum(s.name));
  }

  const zipRows = allQps
    .filter((q) => q.resourceType === "zip" && q.downloadUrl && (!ZIP_ID || q.id === ZIP_ID))
    .slice(0, LIMIT);

  const aliasMap = new Map();
  let dbClient = null;
  if (COMMIT && process.env.DATABASE_URL) {
    const pg = await import("pg");
    dbClient = new pg.default.Client({ connectionString: process.env.DATABASE_URL });
    await dbClient.connect();
    const aliasRows = await dbClient.query("SELECT course_code, subject_id FROM subject_code_aliases");
    for (const r of aliasRows.rows) aliasMap.set(String(r.course_code).toUpperCase(), Number(r.subject_id));
  }

  console.log(`Scanning ${zipRows.length} ZIP archive(s) against ${subjects.length} subject(s)...\n`);
  const report = [];

  for (const zip of zipRows) {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "nexora-qp-"));
    const zipPath = path.join(tmpDir, `qp_${zip.id}.zip`);
    const extractDir = path.join(tmpDir, "extracted");

    try {
      console.log(`Downloading ZIP #${zip.id}: ${zip.title || zip.downloadUrl}`);
      const dl = await fetch(zip.downloadUrl);
      if (!dl.ok) {
        console.warn(`  Skipping ZIP #${zip.id} (HTTP ${dl.status})`);
        continue;
      }
      fs.writeFileSync(zipPath, Buffer.from(await dl.arrayBuffer()));
      await extractZip(zipPath, extractDir);

      const pdfPaths = collectPdfs(extractDir);
      console.log(`  Found ${pdfPaths.length} PDF(s)`);

      for (const pdfPath of pdfPaths) {
        const stat = fs.statSync(pdfPath);
        if (stat.size > MAX_PDF_BYTES) {
          console.warn(`  Skipping oversized PDF (>25MB): ${path.basename(pdfPath)}`);
          continue;
        }
        const fileName = path.basename(pdfPath);
        const fileBuf = fs.readFileSync(pdfPath);
        const sha256 = crypto.createHash("sha256").update(fileBuf).digest("hex");

        // Read REAL printed title, semester, and session from PDF page 1!
        let header = extractPdfHeader(fileBuf);
        if (!isReadableTitle(header.title) && USE_OCR && GEMINI_API_KEY) {
          const ocrHeader = await extractPdfHeaderWithGemini(fileBuf);
          if (ocrHeader?.title) {
            header = {
              title: ocrHeader.title,
              semester: ocrHeader.semester || header.semester,
              examSession: ocrHeader.examSession || header.examSession,
              rawHeader: "gemini_ocr",
            };
          }
        }
        const detectedCode = extractCourseCode(fileName);
        const detectedTitle = header.title;
        const detectedSemester = header.semester || zip.semester || null;
        const detectedExamSession =
          header.examSession || extractExamSession(`${fileName} ${zip.title}`, zip.examYear);

        const match = matchSubject(
          detectedTitle,
          detectedCode,
          detectedSemester,
          subjects,
          aliasMap,
          semNumById
        );

        let googleDriveUrl = null;
        if (UPLOAD_DRIVE && !DRY_RUN) {
          googleDriveUrl = await uploadPdfToDrive(pdfPath, fileName);
        }

        const entry = {
          sourceSemesterQpId: zip.id,
          fileName,
          sha256,
          detectedCode,
          detectedTitle,
          detectedSemester,
          detectedExamSession,
          suggestedSubjectId: match.suggestedSubjectId,
          suggestedSubjectName: match.suggestedSubjectName,
          confidence: match.confidence,
          matchReason: match.matchReason,
          googleDriveUrl,
        };
        report.push(entry);

        if (COMMIT && dbClient) {
          await dbClient.query(
            `INSERT INTO qp_import_queue
              (source_semester_qp_id, file_name, sha256, detected_code, detected_title, detected_semester, detected_exam_session, suggested_subject_id, alternative_suggestions, confidence, match_reason, google_drive_url, status)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10,$11,$12,'pending')
             ON CONFLICT (sha256) DO NOTHING`,
            [
              zip.id,
              fileName,
              sha256,
              detectedCode,
              detectedTitle || path.basename(fileName, ".pdf"),
              detectedSemester,
              detectedExamSession,
              match.suggestedSubjectId,
              JSON.stringify(match.alternatives || []),
              match.confidence,
              match.matchReason,
              googleDriveUrl,
            ]
          );
        }
      }
    } catch (err) {
      console.warn(`  Error processing ZIP #${zip.id}:`, err.message);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  if (dbClient) await dbClient.end();

  const high = report.filter((r) => r.confidence >= 0.9).length;
  const med = report.filter((r) => r.confidence >= 0.65 && r.confidence < 0.9).length;
  const low = report.filter((r) => r.confidence < 0.65).length;

  console.log(`\n=== Subject-Name-First Extraction Summary ===`);
  console.log(`Total PDFs: ${report.length} | High (>=90%): ${high} | Needs Check (65-89%): ${med} | Unmatched (<65%): ${low}`);
  if (report.length > 0) {
    console.table(
      report.slice(0, 35).map((r) => ({
        file: r.fileName.slice(0, 26),
        pdfTitle: (r.detectedTitle || "(none)").slice(0, 34),
        matchedSubject: (r.suggestedSubjectName || "-").slice(0, 30),
        conf: `${Math.round(r.confidence * 100)}%`,
      }))
    );
  }
}

main().catch((err) => {
  console.error("Fatal error:", err);
  process.exit(1);
});
