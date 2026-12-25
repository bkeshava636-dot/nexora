#!/usr/bin/env node
/**
 * SEM Question Paper ZIP Extractor & Cross-Scheme Subject Matcher
 *
 * Usage:
 *   node scripts/extract-sem-qps.mjs --dry-run --limit=2
 *   node scripts/extract-sem-qps.mjs --zip-id=12 --upload-drive --commit
 *
 * Flags:
 *   --dry-run       Inspect ZIPs and print match accuracy report without DB/Drive writes (default if --commit omitted)
 *   --limit=N       Maximum number of ZIP archives to process (default: 2)
 *   --zip-id=ID     Process only a specific semester_qps.id
 *   --upload-drive  Upload extracted PDFs to Google Drive via Nexora's Apps Script uploader
 *   --commit        Insert matched papers into qp_import_queue for admin review (never auto-publishes!)
 */

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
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
const DRY_RUN = hasFlag("dry-run") || !COMMIT;

const MAX_PDF_BYTES = 25 * 1024 * 1024; // 25 MB per PDF safety cap
const DRIVE_UPLOAD_URL =
  process.env.GOOGLE_APPS_SCRIPT_WEBAPP_URL ||
  process.env.VITE_GOOGLE_APPS_SCRIPT_WEBAPP_URL ||
  "https://script.google.com/macros/s/AKfycby2Hc7RXsTVAromMX43c0QyoOsCJumAbDD5KzXDV6p1LuuMomBfp44KjMoTtbaO_SWFig/exec";

const ACRONYMS = {
  dsa: "data structures and applications",
  os: "operating systems",
  dbms: "database management system",
  cn: "computer networks",
  daa: "design and analysis of algorithms",
  coa: "computer organization and architecture",
  toc: "theory of computation",
  se: "software engineering",
  ai: "artificial intelligence",
  ml: "machine learning",
  dsdco: "digital system design and computer organization",
  oops: "object oriented programming",
  oop: "object oriented programming",
  em: "engineering mathematics",
};

function normalizeText(text) {
  return String(text || "")
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function extractCourseCode(text) {
  const upper = String(text || "").toUpperCase();
  // Match BITM/VTU course codes including:
  //   1-1-1BECE205-July 2026.pdf -> 1BECE205
  //   1-2-1BESC104-204B - July 2026.pdf -> 1BESC104-204B
  //   2-2-1PBPHYS102-202-July 2026.pdf -> 1PBPHYS102-202
  //   1-1-22CSAICACD43-July 2026.pdf -> 22CSAICACD43
  //   1-1-22CD42-July 2026.pdf -> 22CD42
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

function tokenSimilarity(a, b) {
  const tokensA = new Set(normalizeText(a).split(" ").filter((t) => t.length >= 2));
  const tokensB = new Set(normalizeText(b).split(" ").filter((t) => t.length >= 2));
  if (tokensA.size === 0 || tokensB.size === 0) return 0;
  let overlap = 0;
  for (const t of tokensA) {
    if (tokensB.has(t)) overlap += 1;
  }
  return overlap / Math.max(tokensA.size, tokensB.size);
}

function matchSubject(fileName, detectedCode, semHint, subjects, aliasMap) {
  // Priority 1: Exact learned course code alias
  if (detectedCode && aliasMap.has(detectedCode)) {
    const sid = aliasMap.get(detectedCode);
    const subj = subjects.find((s) => s.id === sid);
    if (subj) {
      return {
        suggestedSubjectId: subj.id,
        confidence: 0.98,
        matchReason: `Exact alias match (${detectedCode})`,
        alternatives: [],
      };
    }
  }

  // Priority 2: Filename title / acronym matching
  let baseName = path.basename(fileName, path.extname(fileName));
  if (detectedCode) baseName = baseName.replace(new RegExp(detectedCode, "ig"), " ");
  baseName = normalizeText(baseName.replace(/[_-]+/g, " "));

  const expandedTokens = baseName
    .split(" ")
    .map((tok) => ACRONYMS[tok] || tok)
    .join(" ");

  const scored = subjects
    .map((s) => {
      const normSubj = normalizeText(s.name);
      let score = tokenSimilarity(expandedTokens, normSubj);
      if (expandedTokens && normSubj && (expandedTokens.includes(normSubj) || normSubj.includes(expandedTokens))) {
        score = Math.max(score, 0.88);
      }
      if (semHint && s.semesterName && normalizeText(s.semesterName).includes(normalizeText(semHint))) {
        score = Math.min(0.95, score + 0.08);
      }
      return {
        subjectId: s.id,
        subjectName: s.name,
        semesterName: s.semesterName || "",
        branchShortName: s.branchShortName || "",
        score: Number(score.toFixed(3)),
        reason: score >= 0.9 ? "Strong title match" : score >= 0.65 ? "Fuzzy title match" : "Low similarity",
      };
    })
    .filter((s) => s.score > 0.25)
    .sort((a, b) => b.score - a.score);

  const top = scored[0];
  if (!top || top.score < 0.35) {
    return {
      suggestedSubjectId: null,
      confidence: 0,
      matchReason: detectedCode
        ? `Unknown scheme code (${detectedCode}) — assign subject once to teach alias`
        : "Could not match filename to a subject",
      alternatives: scored.slice(0, 3),
    };
  }

  return {
    suggestedSubjectId: top.subjectId,
    confidence: top.score,
    matchReason: top.reason,
    alternatives: scored.slice(0, 3),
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
      ["-NoProfile", "-Command", `Expand-Archive -LiteralPath '${zipPath.replace(/'/g, "''")}' -DestinationPath '${destDir.replace(/'/g, "''")}' -Force`],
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
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      fileName,
      mimeType: "application/pdf",
      base64: fileBuffer.toString("base64"),
    }),
  });
  if (!res.ok) {
    throw new Error(`Drive upload failed with HTTP ${res.status}`);
  }
  const data = await res.json();
  if (!data?.url && !data?.fileUrl) {
    throw new Error("Drive uploader returned no URL");
  }
  return data.url || data.fileUrl;
}

async function main() {
  const apiBase = process.env.API_BASE_URL || "https://nexora-rp09.onrender.com";
  console.log(`Mode: ${DRY_RUN ? "DRY-RUN (no writes)" : "COMMIT"} | Limit: ${LIMIT} | Upload Drive: ${UPLOAD_DRIVE}`);

  const qpsRes = await fetch(`${apiBase}/api/semester-qps`);
  if (!qpsRes.ok) throw new Error(`Failed to fetch semester QPs: HTTP ${qpsRes.status}`);
  const allQps = await qpsRes.json();
  const zipRows = allQps
    .filter((q) => q.resourceType === "zip" && q.downloadUrl && (!ZIP_ID || q.id === ZIP_ID))
    .slice(0, LIMIT);

  const subjectsRes = await fetch(`${apiBase}/api/subjects`);
  const subjects = subjectsRes.ok ? await subjectsRes.json() : [];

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
      const buf = Buffer.from(await dl.arrayBuffer());
      fs.writeFileSync(zipPath, buf);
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
        const detectedCode = extractCourseCode(fileName);
        const detectedExamSession = extractExamSession(`${fileName} ${zip.title}`, zip.examYear);
        const match = matchSubject(fileName, detectedCode, zip.semester, subjects, aliasMap);

        let googleDriveUrl = null;
        if (UPLOAD_DRIVE && !DRY_RUN) {
          googleDriveUrl = await uploadPdfToDrive(pdfPath, fileName);
        }

        const entry = {
          sourceSemesterQpId: zip.id,
          fileName,
          sha256,
          detectedCode,
          detectedExamSession,
          suggestedSubjectId: match.suggestedSubjectId,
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
              path.basename(fileName, ".pdf"),
              zip.semester || null,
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

  console.log(`\n=== Extraction Summary ===`);
  console.log(`Total PDFs: ${report.length} | High (>=90%): ${high} | Needs Check (65-89%): ${med} | Unmatched (<65%): ${low}`);
  if (report.length > 0) {
    console.table(
      report.slice(0, 25).map((r) => ({
        file: r.fileName.slice(0, 32),
        code: r.detectedCode || "-",
        session: r.detectedExamSession || "-",
        conf: `${Math.round(r.confidence * 100)}%`,
        reason: r.matchReason.slice(0, 30),
      }))
    );
  }
}

main().catch((err) => {
  console.error("Fatal error:", err);
  process.exit(1);
});
