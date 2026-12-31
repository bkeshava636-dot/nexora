import { Router, type IRouter } from "express";
import { and, desc, eq, gte, inArray, isNull, lt, or, sql } from "drizzle-orm";
import {
  appSettings,
  branches,
  db,
  ensureTables,
  qpImportQueue,
  resourceSubjects,
  resources,
  semesterQps,
  semesters,
  subjectCodeAliases,
  subjects,
  years,
} from "@workspace/db";
import { requireAdmin } from "../middlewares/auth";
import { handleDbError } from "../lib/db-errors";
import { logger } from "../lib/logger";
import {
  DEFAULT_COLLEGE_LIBRARY_URL,
  fetchAndParseCollegeQps,
} from "../lib/college-qp-sync";
import {
  MAX_ZIP_BYTES,
  detectDownloadedFileType,
  extractCourseCode,
  extractExamSession,
  extractPdfEntriesFromBuffer,
  extractPdfHeader,
  extractPdfHeaderWithGemini,
  extractSemNum,
  isReadableTitle,
  matchSubjectByTitle,
  sanitizePgText,
  uploadPdfToGoogleDrive,
} from "../lib/qp-zip-scanner";

const router: IRouter = Router();
let isScanningZip = false;
let scanLockStartedAt = 0;
const SCAN_LOCK_STALE_MS = 2 * 60 * 1000; // Auto-release stale lock after 2 minutes

function acquireScanLock(): boolean {
  if (isScanningZip && Date.now() - scanLockStartedAt < SCAN_LOCK_STALE_MS) {
    return false;
  }
  isScanningZip = true;
  scanLockStartedAt = Date.now();
  return true;
}

const SCANNED_SOURCES_SETTING_KEY = "qp_import_scanned_source_ids";

async function getScannedSourceIds(): Promise<Set<number>> {
  try {
    const [row] = await db
      .select({ value: appSettings.value })
      .from(appSettings)
      .where(eq(appSettings.key, SCANNED_SOURCES_SETTING_KEY));
    if (!row?.value) return new Set();
    const parsed = JSON.parse(row.value);
    if (!Array.isArray(parsed)) return new Set();
    return new Set(parsed.map(Number).filter((n) => Number.isInteger(n) && n > 0));
  } catch {
    return new Set();
  }
}

async function markSourceScanned(sourceId: number): Promise<void> {
  if (!Number.isInteger(sourceId) || sourceId <= 0) return;
  try {
    const current = await getScannedSourceIds();
    if (current.has(sourceId)) return;
    current.add(sourceId);
    const serialized = JSON.stringify([...current].sort((a, b) => a - b));
    await db
      .insert(appSettings)
      .values({
        key: SCANNED_SOURCES_SETTING_KEY,
        value: serialized,
        updatedAt: new Date(),
      })
      .onConflictDoUpdate({
        target: appSettings.key,
        set: { value: serialized, updatedAt: new Date() },
      });
  } catch (err) {
    logger.warn({ err, sourceId }, "Failed to persist scanned source id");
  }
}

async function unmarkSourceScanned(sourceId: number): Promise<void> {
  if (!Number.isInteger(sourceId) || sourceId <= 0) return;
  try {
    const current = await getScannedSourceIds();
    if (!current.delete(sourceId)) return;
    const serialized = JSON.stringify([...current].sort((a, b) => a - b));
    await db
      .insert(appSettings)
      .values({
        key: SCANNED_SOURCES_SETTING_KEY,
        value: serialized,
        updatedAt: new Date(),
      })
      .onConflictDoUpdate({
        target: appSettings.key,
        set: { value: serialized, updatedAt: new Date() },
      });
  } catch (err) {
    logger.warn({ err, sourceId }, "Failed to unmark scanned source id");
  }
}

function releaseScanLock(): void {
  isScanningZip = false;
  scanLockStartedAt = 0;
}

function normalizeSubjectName(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9\s]/g, " ").replace(/\s+/g, " ").trim();
}

function extractSemKey(name: string): string {
  const n = name.toLowerCase();
  if (n.includes("c cycle") || n.includes("c-cycle") || n.includes("chem")) return "1";
  if (n.includes("p cycle") || n.includes("p-cycle") || n.includes("phy")) return "2";
  const m = n.match(/([1-8])/);
  return m ? m[1] : n.trim();
}

/**
 * Builds a clean resource title WITHOUT scheme codes (per user preference).
 * Example: "Data Structures and Applications — Jan 2024"
 */
function buildCleanPyqTitle(subjectName: string, examSession?: string | null): string {
  const cleanSession = examSession?.trim();
  if (cleanSession) {
    return `${subjectName} — ${cleanSession}`;
  }
  return `${subjectName} Question Paper`;
}

/**
 * Finds other subject IDs that represent the exact same common subject across
 * multiple branches in the same semester. If the subject is branch-specific,
 * returns an empty array so it is NOT linked to unrelated branches.
 */
async function findCommonBranchSubjectIds(primarySubjectId: number): Promise<number[]> {
  const [allSubjects, allSemesters, allYears, allBranches] = await Promise.all([
    db.select().from(subjects),
    db.select().from(semesters),
    db.select().from(years),
    db.select().from(branches).where(eq(branches.isActive, true)),
  ]);

  const branchSet = new Set(allBranches.map((b) => b.id));
  const yearMap = new Map(allYears.map((y) => [y.id, y]));
  const semMap = new Map(allSemesters.map((s) => [s.id, s]));

  const primary = allSubjects.find((s) => s.id === primarySubjectId);
  if (!primary) return [];

  const primarySem = semMap.get(primary.semesterId);
  if (!primarySem) return [];

  const targetName = normalizeSubjectName(primary.name);
  const targetSemKey = extractSemKey(primarySem.name);
  const primaryYear = yearMap.get(primarySem.yearId);
  const primaryBranchId = primaryYear?.branchId;

  const matchedIds: number[] = [];
  const seenBranches = new Set<number>();
  if (primaryBranchId) seenBranches.add(primaryBranchId);

  for (const s of allSubjects) {
    if (s.id === primarySubjectId) continue;
    const sSem = semMap.get(s.semesterId);
    if (!sSem) continue;
    const sYear = yearMap.get(sSem.yearId);
    if (!sYear || !branchSet.has(sYear.branchId)) continue;
    if (extractSemKey(sSem.name) !== targetSemKey) continue;
    if (normalizeSubjectName(s.name) !== targetName) continue;
    if (seenBranches.has(sYear.branchId)) continue;

    seenBranches.add(sYear.branchId);
    matchedIds.push(s.id);
  }

  // Only auto-link when it is genuinely shared with at least one other branch
  return matchedIds;
}

async function approveQueueItem(
  itemId: number,
  overrideSubjectId?: number,
  overrideDriveUrl?: string,
  overrideTitle?: string,
  overrideLinkedSubjectIds?: number[],
) {
  const [item] = await db.select().from(qpImportQueue).where(eq(qpImportQueue.id, itemId));
  if (!item) {
    return { error: "not_found" as const, message: "Queue item not found." };
  }
  if (item.status === "approved") {
    return { error: "already_approved" as const, message: "Item is already approved." };
  }

  const subjectId = overrideSubjectId ?? item.suggestedSubjectId;
  if (!subjectId) {
    return { error: "missing_subject" as const, message: "Please select a subject before approving." };
  }

  const googleDriveUrl = (overrideDriveUrl ?? item.googleDriveUrl ?? "").trim();
  if (!googleDriveUrl) {
    return {
      error: "missing_url" as const,
      message: "Google Drive URL is required before publishing this PYQ.",
    };
  }

  const [subject] = await db.select().from(subjects).where(eq(subjects.id, subjectId));
  if (!subject) {
    return { error: "invalid_subject" as const, message: "Selected subject does not exist." };
  }

  const additionalIds = Array.isArray(overrideLinkedSubjectIds)
    ? overrideLinkedSubjectIds.filter((n) => Number.isInteger(n) && n > 0 && n !== subjectId)
    : await findCommonBranchSubjectIds(subjectId);
  const allLinkedSubjectIds = [...new Set([subjectId, ...additionalIds])];
  const commonSubjectIds = allLinkedSubjectIds.filter((id) => id !== subjectId);
  const title = (overrideTitle?.trim() || buildCleanPyqTitle(subject.name, item.detectedExamSession)).slice(0, 200);

  const created = await db.transaction(async (tx) => {
    const [resource] = await tx
      .insert(resources)
      .values({
        subjectId,
        title,
        description:
          commonSubjectIds.length > 0
            ? `Official semester question paper (linked across ${allLinkedSubjectIds.length} common branches).`
            : "Official semester question paper.",
        resourceType: "Previous year paper",
        googleDriveUrl,
        isVerified: true,
        isFeatured: false,
      })
      .returning();

    for (const sid of allLinkedSubjectIds) {
      await tx
        .insert(resourceSubjects)
        .values({ resourceId: resource.id, subjectId: sid })
        .onConflictDoNothing();
    }

    // Learn course code mapping for future ZIP extractions
    if (item.detectedCode && item.detectedCode.trim().length >= 4) {
      const normalizedCode = item.detectedCode.trim().toUpperCase();
      await tx
        .insert(subjectCodeAliases)
        .values({
          subjectId,
          courseCode: normalizedCode,
          source: "admin",
        })
        .onConflictDoUpdate({
          target: subjectCodeAliases.courseCode,
          set: { subjectId, source: "admin" },
        });
    }

    await tx
      .update(qpImportQueue)
      .set({
        status: "approved",
        suggestedSubjectId: subjectId,
        googleDriveUrl,
        publishedResourceId: resource.id,
        updatedAt: new Date(),
      })
      .where(eq(qpImportQueue.id, itemId));

    return resource;
  });

  return {
    resource: created,
    linkedSubjectIds: allLinkedSubjectIds,
    commonBranchesLinked: commonSubjectIds.length,
  };
}

// GET /api/admin/qp-import
router.get("/admin/qp-import", requireAdmin, async (req, res) => {
  try {
    const status = typeof req.query.status === "string" ? req.query.status : "pending";
    const tier = typeof req.query.tier === "string" ? req.query.tier : "all";
    const filterYear = typeof req.query.year === "string" && req.query.year !== "all" ? Number(req.query.year) : null;
    const filterSem = typeof req.query.semester === "string" && req.query.semester !== "all" ? Number(req.query.semester) : null;
    const filterBranch = typeof req.query.branch === "string" && req.query.branch !== "all" ? req.query.branch.trim().toUpperCase() : null;

    const conditions = [];
    if (status && status !== "all") {
      conditions.push(eq(qpImportQueue.status, status));
    }
    if (tier === "high") {
      conditions.push(gte(qpImportQueue.confidence, "0.900"));
    } else if (tier === "medium") {
      conditions.push(and(gte(qpImportQueue.confidence, "0.650"), lt(qpImportQueue.confidence, "0.900")));
    } else if (tier === "low") {
      conditions.push(lt(qpImportQueue.confidence, "0.650"));
    }

    const where = conditions.length > 0 ? and(...conditions) : undefined;
    const [rows, allZips, allSubjects, allSemesters, allYears, allBranches, countArr] = await Promise.all([
      db
        .select()
        .from(qpImportQueue)
        .where(where)
        .orderBy(desc(qpImportQueue.confidence), desc(qpImportQueue.createdAt))
        .limit(500),
      db.select().from(semesterQps),
      db.select().from(subjects),
      db.select().from(semesters),
      db.select().from(years),
      db.select().from(branches).where(eq(branches.isActive, true)),
      db
        .select({
          pending: sql<number>`count(*) filter (where ${qpImportQueue.status} = 'pending')::int`,
          high: sql<number>`count(*) filter (where ${qpImportQueue.status} = 'pending' and ${qpImportQueue.confidence} >= 0.900)::int`,
          medium: sql<number>`count(*) filter (where ${qpImportQueue.status} = 'pending' and ${qpImportQueue.confidence} >= 0.650 and ${qpImportQueue.confidence} < 0.900)::int`,
          low: sql<number>`count(*) filter (where ${qpImportQueue.status} = 'pending' and ${qpImportQueue.confidence} < 0.650)::int`,
          approved: sql<number>`count(*) filter (where ${qpImportQueue.status} = 'approved')::int`,
          skipped: sql<number>`count(*) filter (where ${qpImportQueue.status} = 'skipped')::int`,
          missingDrive: sql<number>`count(*) filter (where ${qpImportQueue.status} = 'pending' and (${qpImportQueue.googleDriveUrl} is null or ${qpImportQueue.googleDriveUrl} = ''))::int`,
        })
        .from(qpImportQueue),
    ]);

    const zipMap = new Map(allZips.map((z) => [z.id, z]));
    const branchMap = new Map(allBranches.map((b) => [b.id, b]));
    const yearMap = new Map(allYears.map((y) => [y.id, y]));
    const semMap = new Map(allSemesters.map((s) => [s.id, s]));

    const subjectsMeta = allSubjects
      .map((s) => {
        const sem = semMap.get(s.semesterId);
        const yr = sem ? yearMap.get(sem.yearId) : undefined;
        const br = yr ? branchMap.get(yr.branchId) : undefined;
        const semNum = sem ? extractSemNum(sem.name) : null;
        const yearNum = semNum ? Math.ceil(semNum / 2) : null;
        return {
          id: s.id,
          name: s.name,
          semesterId: s.semesterId,
          semesterName: sem?.name || "",
          semNum,
          yearNum,
          branchShortName: br?.shortName || "",
          branchName: br?.name || "",
        };
      })
      .sort((a, b) => a.name.localeCompare(b.name));

    const subjectMetaMap = new Map(subjectsMeta.map((s) => [s.id, s]));

    const enriched = rows
      .map((item) => {
        const zip = item.sourceSemesterQpId ? zipMap.get(item.sourceSemesterQpId) : undefined;
        const subjMeta = item.suggestedSubjectId ? subjectMetaMap.get(item.suggestedSubjectId) : undefined;
        const semNum = subjMeta?.semNum ?? extractSemNum(item.detectedSemester) ?? extractSemNum(zip?.semester);
        const yearNum = subjMeta?.yearNum ?? (semNum ? Math.ceil(semNum / 2) : null);
        const branchLabel = subjMeta?.branchShortName || zip?.department || "";
        return {
          ...item,
          sourceDepartment: zip?.department || "",
          sourceSemester: zip?.semester || item.detectedSemester || "",
          sourceYearNum: yearNum,
          sourceSemNum: semNum,
          sourceBranchLabel: branchLabel,
        };
      })
      .filter((item) => {
        if (filterYear && item.sourceYearNum !== filterYear) return false;
        if (filterSem && item.sourceSemNum !== filterSem) return false;
        if (filterBranch) {
          const hay = `${item.sourceBranchLabel} ${item.sourceDepartment}`.toUpperCase();
          if (!hay.includes(filterBranch)) return false;
        }
        return true;
      });

    res.json({
      items: enriched,
      counts: countArr[0] || {
        pending: 0,
        high: 0,
        medium: 0,
        low: 0,
        approved: 0,
        skipped: 0,
        missingDrive: 0,
      },
      subjectsMeta,
      branches: allBranches.map((b) => ({ id: b.id, name: b.name, shortName: b.shortName })),
    });
  } catch (err: unknown) {
    const pgErr = (err as { cause?: { code?: string }; code?: string })?.cause || (err as { code?: string });
    if (pgErr?.code === "42P01") {
      await ensureTables();
      res.json({
        items: [],
        counts: { pending: 0, high: 0, medium: 0, low: 0, approved: 0, skipped: 0, missingDrive: 0 },
        subjectsMeta: [],
        branches: [],
      });
      return;
    }
    if (!handleDbError(err, res)) throw err;
  }
});

// POST /api/admin/qp-import/retry-uploads (Batched Drive upload recovery — never times out)
router.post("/admin/qp-import/retry-uploads", requireAdmin, async (req, res) => {
  if (!acquireScanLock()) {
    res.status(409).json({
      error: "scan_in_progress",
      message: "A scan/upload job is already running. Please wait a moment.",
    });
    return;
  }

  const maxItems = Math.min(Math.max(1, Number(req.body?.maxItems) || 10), 25);
  const tier = typeof req.body?.tier === "string" ? req.body.tier : "all";
  const targetIds = Array.isArray(req.body?.ids)
    ? req.body.ids.map(Number).filter((n: number) => Number.isInteger(n) && n > 0)
    : [];

  try {
    const conditions = [
      eq(qpImportQueue.status, "pending"),
      or(isNull(qpImportQueue.googleDriveUrl), eq(qpImportQueue.googleDriveUrl, "")),
    ];
    if (targetIds.length > 0) {
      conditions.push(inArray(qpImportQueue.id, targetIds));
    } else if (tier === "high") {
      conditions.push(gte(qpImportQueue.confidence, "0.900"));
    } else if (tier === "medium") {
      conditions.push(and(gte(qpImportQueue.confidence, "0.650"), lt(qpImportQueue.confidence, "0.900")));
    } else if (tier === "low") {
      conditions.push(lt(qpImportQueue.confidence, "0.650"));
    }

    const allMissing = await db
      .select()
      .from(qpImportQueue)
      .where(and(...conditions))
      .orderBy(desc(qpImportQueue.confidence), desc(qpImportQueue.id));

    if (allMissing.length === 0) {
      res.json({ fixed: 0, failed: 0, remaining: 0, errors: [] });
      return;
    }

    // Prioritize a single ZIP per batch for fast, low-memory execution on Render
    const batch = allMissing.slice(0, maxItems);
    const byZip = new Map<number, typeof batch>();
    for (const item of batch) {
      if (!item.sourceSemesterQpId) continue;
      const list = byZip.get(item.sourceSemesterQpId) || [];
      list.push(item);
      byZip.set(item.sourceSemesterQpId, list);
    }

    let fixed = 0;
    let failed = 0;
    const errors: string[] = [];

    for (const [zipId, items] of byZip.entries()) {
      const [zip] = await db.select().from(semesterQps).where(eq(semesterQps.id, zipId));
      if (!zip?.downloadUrl) {
        failed += items.length;
        continue;
      }

      const dl = await fetch(zip.downloadUrl, { signal: AbortSignal.timeout(45000) });
      if (!dl.ok) {
        errors.push(`Source #${zipId}: download HTTP ${dl.status}`);
        failed += items.length;
        continue;
      }

      const rawBuf = Buffer.from(await dl.arrayBuffer());
      const { entries: extracted, reason } = extractPdfEntriesFromBuffer(rawBuf, {
        downloadUrl: zip.downloadUrl,
        contentType: dl.headers.get("content-type"),
        contentDisposition: dl.headers.get("content-disposition"),
        fallbackTitle: zip.title,
      });
      if (extracted.length === 0 && reason) {
        errors.push(`Source #${zipId}: ${reason}`);
        failed += items.length;
        continue;
      }
      const pdfByHash = new Map(extracted.map((p) => [p.sha256, p]));

      for (const item of items) {
        const pdf = pdfByHash.get(item.sha256);
        if (!pdf) {
          failed += 1;
          continue;
        }
        try {
          const url = await uploadPdfToGoogleDrive(pdf.buffer, pdf.fileName);
          await db
            .update(qpImportQueue)
            .set({ googleDriveUrl: url, updatedAt: new Date() })
            .where(eq(qpImportQueue.id, item.id));
          fixed += 1;
        } catch (uploadErr) {
          failed += 1;
          if (errors.length < 5) {
            errors.push(`${item.fileName}: ${(uploadErr as Error).message}`);
          }
        }
      }
    }

    res.json({
      fixed,
      failed,
      remaining: Math.max(0, allMissing.length - fixed),
      errors,
    });
  } catch (err) {
    logger.error({ err }, "Failed retrying Drive uploads");
    res.status(500).json({ error: "retry_failed", message: (err as Error).message });
  } finally {
    releaseScanLock();
  }
});

// POST /api/admin/qp-import/:id/approve
router.post("/admin/qp-import/:id/approve", requireAdmin, async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) {
    res.status(400).json({ error: "invalid_request", message: "Invalid queue item id." });
    return;
  }

  try {
    const result = await approveQueueItem(
      id,
      req.body?.subjectId ? Number(req.body.subjectId) : undefined,
      typeof req.body?.googleDriveUrl === "string" ? req.body.googleDriveUrl : undefined,
      typeof req.body?.title === "string" ? req.body.title : undefined,
      Array.isArray(req.body?.linkedSubjectIds)
        ? req.body.linkedSubjectIds.map(Number).filter((n: number) => Number.isInteger(n) && n > 0)
        : undefined,
    );

    if ("error" in result) {
      const code = result.error === "not_found" ? 404 : 400;
      res.status(code).json(result);
      return;
    }

    res.json(result);
  } catch (err) {
    logger.error({ err, id }, "Failed to approve QP import item");
    if (!handleDbError(err, res)) throw err;
  }
});

// POST /api/admin/qp-import/bulk-approve (Supports optional per-item subjectId, googleDriveUrl & linkedSubjectIds overrides)
router.post("/admin/qp-import/bulk-approve", requireAdmin, async (req, res) => {
  type BulkEntry = { id: number; subjectId?: number; googleDriveUrl?: string; linkedSubjectIds?: number[] };
  let entries: BulkEntry[] = [];

  if (Array.isArray(req.body?.items)) {
    entries = req.body.items
      .map((entry: unknown) => {
        const e = entry as {
          id?: unknown;
          subjectId?: unknown;
          googleDriveUrl?: unknown;
          linkedSubjectIds?: unknown;
        };
        return {
          id: Number(e?.id),
          subjectId: e?.subjectId ? Number(e.subjectId) : undefined,
          googleDriveUrl: typeof e?.googleDriveUrl === "string" ? e.googleDriveUrl : undefined,
          linkedSubjectIds: Array.isArray(e?.linkedSubjectIds)
            ? e.linkedSubjectIds.map(Number).filter((n: number) => Number.isInteger(n) && n > 0)
            : undefined,
        };
      })
      .filter((e: BulkEntry) => Number.isInteger(e.id) && e.id > 0);
  } else if (Array.isArray(req.body?.ids)) {
    entries = req.body.ids
      .map(Number)
      .filter((n: number) => Number.isInteger(n) && n > 0)
      .map((id: number) => ({ id }));
  }

  if (entries.length === 0) {
    res.status(400).json({ error: "invalid_request", message: "Provide at least one item to approve." });
    return;
  }

  const approved: number[] = [];
  const failed: Array<{ id: number; message: string }> = [];

  for (const entry of entries.slice(0, 100)) {
    try {
      const result = await approveQueueItem(
        entry.id,
        entry.subjectId,
        entry.googleDriveUrl,
        undefined,
        entry.linkedSubjectIds,
      );
      if ("error" in result) {
        failed.push({ id: entry.id, message: result.message });
      } else {
        approved.push(entry.id);
      }
    } catch (err) {
      failed.push({ id: entry.id, message: (err as Error).message || "Unexpected error" });
    }
  }

  res.json({ approvedCount: approved.length, approved, failed });
});

// POST /api/admin/qp-import/:id/skip
router.post("/admin/qp-import/:id/skip", requireAdmin, async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) {
    res.status(400).json({ error: "invalid_request", message: "Invalid queue item id." });
    return;
  }

  try {
    const [updated] = await db
      .update(qpImportQueue)
      .set({ status: "skipped", updatedAt: new Date() })
      .where(eq(qpImportQueue.id, id))
      .returning();

    if (!updated) {
      res.status(404).json({ error: "not_found", message: "Queue item not found." });
      return;
    }

    res.json(updated);
  } catch (err) {
    if (!handleDbError(err, res)) throw err;
  }
});

// POST /api/admin/qp-import/check-bitm-sync (Read-only coverage check against live BITM library page)
router.post("/admin/qp-import/check-bitm-sync", requireAdmin, async (_req, res) => {
  try {
    await ensureTables();
    const [bitmItems, dbZips, queueCounts, scannedSourceIds] = await Promise.all([
      fetchAndParseCollegeQps(DEFAULT_COLLEGE_LIBRARY_URL),
      db.select().from(semesterQps).where(eq(semesterQps.resourceType, "zip")),
      db
        .select({
          sourceSemesterQpId: qpImportQueue.sourceSemesterQpId,
          count: sql<number>`count(*)::int`,
        })
        .from(qpImportQueue)
        .groupBy(qpImportQueue.sourceSemesterQpId),
      getScannedSourceIds(),
    ]);

    const normUrl = (u: string) => u.trim().toLowerCase().replace(/^http:\/\//, "https://").replace(/\/+$/, "");

    const bitmZips = bitmItems.filter((item) => item.resourceType === "zip" && item.downloadUrl);
    const dbByUrl = new Map(dbZips.map((z) => [normUrl(z.downloadUrl), z]));
    const countByZipId = new Map<number, number>();
    for (const row of queueCounts) {
      if (row.sourceSemesterQpId) countByZipId.set(row.sourceSemesterQpId, Number(row.count || 0));
    }

    const missingFromDb: Array<{ title: string; examYear: string; semester: string; department: string; downloadUrl: string }> = [];
    const scannedOnBitm: number[] = [];
    const unscannedInDb: Array<{ id: number; title: string; examYear: string; semester: string; department: string }> = [];

    const seenBitmUrls = new Set<string>();
    for (const item of bitmZips) {
      const key = normUrl(item.downloadUrl);
      if (seenBitmUrls.has(key)) continue;
      seenBitmUrls.add(key);

      const dbRow = dbByUrl.get(key);
      if (!dbRow) {
        missingFromDb.push({
          title: item.title,
          examYear: item.examYear,
          semester: item.semester,
          department: item.department,
          downloadUrl: item.downloadUrl,
        });
      } else {
        const qCount = countByZipId.get(dbRow.id) || 0;
        if (qCount > 0 || scannedSourceIds.has(dbRow.id)) {
          scannedOnBitm.push(dbRow.id);
        }
      }
    }

    for (const z of dbZips) {
      if ((countByZipId.get(z.id) || 0) === 0 && !scannedSourceIds.has(z.id)) {
        unscannedInDb.push({
          id: z.id,
          title: z.title || `${z.examYear} • ${z.semester} • ${z.department}`,
          examYear: z.examYear,
          semester: z.semester,
          department: z.department,
        });
      }
    }

    res.json({
      sourceUrl: DEFAULT_COLLEGE_LIBRARY_URL,
      totalOnBitm: seenBitmUrls.size,
      presentInDb: seenBitmUrls.size - missingFromDb.length,
      totalDbZips: dbZips.length,
      scannedDbZips: dbZips.length - unscannedInDb.length,
      scannedOnBitm: scannedOnBitm.length,
      missingFromDb,
      unscannedInDb,
      checkedAt: new Date().toISOString(),
    });
  } catch (err) {
    logger.error({ err }, "Failed checking BITM library sync");
    res.status(502).json({
      error: "bitm_check_failed",
      message: (err as Error).message || "Could not reach BITM library page right now.",
    });
  }
});

// GET /api/admin/qp-import/zips (Lists official ZIP and direct PDF sources available to scan)
router.get("/admin/qp-import/zips", requireAdmin, async (_req, res) => {
  try {
    await ensureTables();
    const [sources, queueCounts, scannedSourceIds] = await Promise.all([
      db
        .select()
        .from(semesterQps)
        .where(inArray(semesterQps.resourceType, ["zip", "pdf"]))
        .orderBy(desc(semesterQps.examYear), desc(semesterQps.id)),
      db
        .select({
          sourceSemesterQpId: qpImportQueue.sourceSemesterQpId,
          count: sql<number>`count(*)::int`,
        })
        .from(qpImportQueue)
        .groupBy(qpImportQueue.sourceSemesterQpId),
      getScannedSourceIds(),
    ]);

    const countMap = new Map<number, number>();
    for (const row of queueCounts) {
      if (row.sourceSemesterQpId) countMap.set(row.sourceSemesterQpId, Number(row.count || 0));
    }

    res.json(
      sources.map((z) => {
        const queuedCount = countMap.get(z.id) || 0;
        return {
          id: z.id,
          title: z.title || `${z.examYear} • ${z.semester} • ${z.department}`,
          examYear: z.examYear,
          semester: z.semester,
          department: z.department,
          downloadUrl: z.downloadUrl,
          resourceType: z.resourceType === "pdf" ? "pdf" : "zip",
          queuedCount,
          isScanned: queuedCount > 0 || scannedSourceIds.has(z.id),
        };
      }),
    );
  } catch (err) {
    if (!handleDbError(err, res)) throw err;
  }
});

// PUT /api/admin/qp-import/sources/:id (Replace a source URL/type and optionally re-queue for scanning)
router.put("/admin/qp-import/sources/:id", requireAdmin, async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) {
    res.status(400).json({ error: "invalid_request", message: "Invalid source id." });
    return;
  }

  const rawUrl = typeof req.body?.downloadUrl === "string" ? req.body.downloadUrl.trim() : "";
  if (!rawUrl || (!rawUrl.startsWith("https://") && !rawUrl.startsWith("http://"))) {
    res.status(400).json({
      error: "invalid_url",
      message: "Please provide a valid http:// or https:// download URL.",
    });
    return;
  }

  try {
    await ensureTables();
    const [existing] = await db.select().from(semesterQps).where(eq(semesterQps.id, id));
    if (!existing) {
      res.status(404).json({ error: "not_found", message: "Source record not found." });
      return;
    }

    const cleanPath = (() => {
      try {
        return new URL(rawUrl).pathname.toLowerCase();
      } catch {
        return rawUrl.toLowerCase().split("?")[0].split("#")[0];
      }
    })();

    const requestedType = req.body?.resourceType;
    const nextType: "zip" | "pdf" =
      requestedType === "pdf" || requestedType === "zip"
        ? requestedType
        : cleanPath.endsWith(".pdf")
        ? "pdf"
        : existing.resourceType === "pdf"
        ? "pdf"
        : "zip";

    const nextTitle =
      typeof req.body?.title === "string" && req.body.title.trim()
        ? sanitizePgText(req.body.title).slice(0, 200)
        : existing.title;

    const [updated] = await db
      .update(semesterQps)
      .set({
        downloadUrl: rawUrl,
        resourceType: nextType,
        title: nextTitle,
      })
      .where(eq(semesterQps.id, id))
      .returning();

    if (req.body?.resetScanned !== false) {
      await unmarkSourceScanned(id);
    }

    res.json({
      id: updated.id,
      title: updated.title,
      examYear: updated.examYear,
      semester: updated.semester,
      department: updated.department,
      downloadUrl: updated.downloadUrl,
      resourceType: updated.resourceType === "pdf" ? "pdf" : "zip",
    });
  } catch (err) {
    logger.error({ err, id }, "Failed to replace source URL");
    if (!handleDbError(err, res)) throw err;
  }
});

// POST /api/admin/qp-import/normalize-sources
// Detects mislabeled ZIP rows (direct PDFs vs non-QP HTML pages), fixes PDF resource_type='pdf',
// and removes non-QP HTML webpage links (e.g. faculty-list, VTU model question paper page).
router.post("/admin/qp-import/normalize-sources", requireAdmin, async (_req, res) => {
  if (!acquireScanLock()) {
    res.status(409).json({
      error: "scan_in_progress",
      message: "A scan job is currently running. Please wait a moment and try again.",
    });
    return;
  }

  try {
    await ensureTables();
    const rows = await db
      .select()
      .from(semesterQps)
      .where(eq(semesterQps.resourceType, "zip"));

    const reclassifiedToPdf: Array<{ id: number; title: string; downloadUrl: string }> = [];
    const removedHtml: Array<{ id: number; title: string; downloadUrl: string; reason: string }> = [];
    const unreachable: Array<{ id: number; title: string; status: string }> = [];
    let confirmedZips = 0;

    for (const row of rows) {
      const url = (row.downloadUrl || "").trim();
      const lowerUrl = url.toLowerCase();

      // Immediately remove known non-QP HTML pages
      if (
        lowerUrl.includes("/academics/faculty-list") ||
        lowerUrl.includes("vtu.ac.in/model-question-paper")
      ) {
        await db.delete(semesterQps).where(eq(semesterQps.id, row.id));
        removedHtml.push({
          id: row.id,
          title: row.title || url,
          downloadUrl: url,
          reason: "Non-QP webpage removed",
        });
        continue;
      }

      // Fast URL extension check for .pdf files hosted inside /zip/ folders
      let cleanPath = "";
      try {
        cleanPath = new URL(url).pathname.toLowerCase();
      } catch {
        cleanPath = lowerUrl.split("?")[0].split("#")[0];
      }

      if (cleanPath.endsWith(".pdf")) {
        await db
          .update(semesterQps)
          .set({ resourceType: "pdf" })
          .where(eq(semesterQps.id, row.id));
        reclassifiedToPdf.push({
          id: row.id,
          title: row.title || url,
          downloadUrl: url,
        });
        continue;
      }

      // Lightweight range-byte / HEAD probe (no full file download)
      try {
        const probe = await fetch(url, {
          method: "GET",
          headers: { Range: "bytes=0-127" },
          signal: AbortSignal.timeout(12000),
        });
        if (!probe.ok && probe.status !== 206) {
          unreachable.push({ id: row.id, title: row.title || url, status: `HTTP ${probe.status}` });
          continue;
        }
        const chunk = Buffer.from(await probe.arrayBuffer());
        const detected = detectDownloadedFileType(chunk, probe.headers.get("content-type"));

        if (detected === "pdf") {
          await db
            .update(semesterQps)
            .set({ resourceType: "pdf" })
            .where(eq(semesterQps.id, row.id));
          reclassifiedToPdf.push({
            id: row.id,
            title: row.title || url,
            downloadUrl: url,
          });
        } else if (detected === "html") {
          await db.delete(semesterQps).where(eq(semesterQps.id, row.id));
          removedHtml.push({
            id: row.id,
            title: row.title || url,
            downloadUrl: url,
            reason: "Returned text/html webpage instead of ZIP/PDF",
          });
        } else {
          confirmedZips += 1;
        }
      } catch (probeErr) {
        unreachable.push({
          id: row.id,
          title: row.title || url,
          status: (probeErr as Error).message || "Network error",
        });
      }
    }

    res.json({
      checked: rows.length,
      confirmedZips,
      reclassifiedToPdf,
      removedHtml,
      unreachable,
    });
  } catch (err) {
    logger.error({ err }, "Failed to normalize semester QP sources");
    res.status(500).json({
      error: "normalize_failed",
      message: (err as Error).message || "Failed to normalize sources.",
    });
  } finally {
    releaseScanLock();
  }
});

// POST /api/admin/qp-import/scan-zip (One-click server-side extraction of 1 ZIP or direct PDF)
router.post("/admin/qp-import/scan-zip", requireAdmin, async (req, res) => {
  if (!acquireScanLock()) {
    res.status(409).json({
      error: "scan_in_progress",
      message: "Another scan is currently running. Please wait a moment and try again.",
    });
    return;
  }

  const semesterQpId = Number(req.body?.semesterQpId);
  const uploadToDrive = req.body?.uploadToDrive !== false;

  if (!Number.isInteger(semesterQpId) || semesterQpId <= 0) {
    releaseScanLock();
    res.status(400).json({ error: "invalid_request", message: "Valid semesterQpId is required." });
    return;
  }

  try {
    await ensureTables();
    const [zip] = await db.select().from(semesterQps).where(eq(semesterQps.id, semesterQpId));
    if (!zip || !zip.downloadUrl) {
      res.status(404).json({ error: "not_found", message: "Source record not found." });
      return;
    }

    const dl = await fetch(zip.downloadUrl, { signal: AbortSignal.timeout(45000) });
    if (!dl.ok) {
      res.status(502).json({
        error: "download_failed",
        message: `Could not download source file (HTTP ${dl.status}).`,
      });
      return;
    }

    const rawBuf = Buffer.from(await dl.arrayBuffer());
    if (rawBuf.length > MAX_ZIP_BYTES) {
      res.status(413).json({
        error: "zip_too_large",
        message: "Archive exceeds the 60 MB server limit. Use the CLI script for this file.",
      });
      return;
    }

    const { detectedType, entries: extractedPdfs, reason } = extractPdfEntriesFromBuffer(rawBuf, {
      downloadUrl: zip.downloadUrl,
      contentType: dl.headers.get("content-type"),
      contentDisposition: dl.headers.get("content-disposition"),
      fallbackTitle: zip.title,
    });

    // Self-heal DB resource_type when a direct PDF was mislabeled as zip
    if (detectedType === "pdf" && zip.resourceType !== "pdf") {
      await db
        .update(semesterQps)
        .set({ resourceType: "pdf" })
        .where(eq(semesterQps.id, zip.id));
    }

    // Gracefully skip non-QP HTML links or unsupported formats instead of throwing HTTP 500
    if (detectedType === "html" || (extractedPdfs.length === 0 && reason)) {
      await markSourceScanned(zip.id);
      res.json({
        zipId: zip.id,
        title: zip.title || `${zip.examYear} • ${zip.semester} • ${zip.department}`,
        detectedType,
        skipped: true,
        skippedReason: reason || "Source is not a downloadable ZIP or PDF.",
        pdfsFound: 0,
        queuedNew: 0,
        skippedDuplicate: 0,
        highConfidence: 0,
        needsCheck: 0,
        unmatched: 0,
        uploadedToDrive: 0,
        uploadErrors: [],
      });
      return;
    }
    const [allSubjects, allSemesters, aliasRows, existingHashes] = await Promise.all([
      db.select({ id: subjects.id, name: subjects.name, semesterId: subjects.semesterId }).from(subjects),
      db.select({ id: semesters.id, name: semesters.name }).from(semesters),
      db.select({ courseCode: subjectCodeAliases.courseCode, subjectId: subjectCodeAliases.subjectId }).from(subjectCodeAliases),
      db.select({ sha256: qpImportQueue.sha256 }).from(qpImportQueue),
    ]);

    const semNumById = new Map(allSemesters.map((s) => [s.id, extractSemNum(s.name)]));
    const aliasMap = new Map(aliasRows.map((a) => [a.courseCode.toUpperCase(), a.subjectId]));
    const existingSet = new Set(existingHashes.map((h) => h.sha256));

    let queuedNew = 0;
    let skippedDuplicate = 0;
    let highConfidence = 0;
    let needsCheck = 0;
    let unmatched = 0;
    let uploadedToDrive = 0;
    const uploadErrors: string[] = [];

    for (const pdf of extractedPdfs) {
      if (existingSet.has(pdf.sha256)) {
        skippedDuplicate += 1;
        continue;
      }

      let header = extractPdfHeader(pdf.buffer);
      if (!isReadableTitle(header.title) && process.env.GEMINI_API_KEY) {
        const ocrHeader = await extractPdfHeaderWithGemini(pdf.buffer);
        if (ocrHeader?.title) {
          header = {
            title: ocrHeader.title,
            semester: ocrHeader.semester || header.semester,
            examSession: ocrHeader.examSession || header.examSession,
          };
        }
      }

      const cleanFileName = sanitizePgText(pdf.fileName) || "question-paper.pdf";
      const detectedCode = extractCourseCode(cleanFileName);
      const detectedTitle =
        sanitizePgText(header.title) || cleanFileName.replace(/\.pdf$/i, "");
      const detectedSemester = sanitizePgText(header.semester || zip.semester) || null;
      const detectedExamSession =
        sanitizePgText(
          header.examSession || extractExamSession(`${cleanFileName} ${zip.title}`, zip.examYear),
        ) || null;

      const match = matchSubjectByTitle(
        sanitizePgText(header.title) || null,
        detectedCode,
        detectedSemester,
        allSubjects,
        aliasMap,
        semNumById,
      );

      let googleDriveUrl: string | null = null;
      if (uploadToDrive) {
        try {
          googleDriveUrl = await uploadPdfToGoogleDrive(pdf.buffer, cleanFileName);
          uploadedToDrive += 1;
        } catch (uploadErr) {
          uploadErrors.push(`${cleanFileName}: ${(uploadErr as Error).message}`);
        }
      }

      try {
        await db
          .insert(qpImportQueue)
          .values({
            sourceSemesterQpId: zip.id,
            fileName: cleanFileName,
            sha256: pdf.sha256,
            detectedCode: detectedCode ? sanitizePgText(detectedCode) : null,
            detectedTitle,
            detectedSemester,
            detectedExamSession,
            suggestedSubjectId: match.suggestedSubjectId,
            alternativeSuggestions: match.alternatives,
            confidence: match.confidence.toFixed(3),
            matchReason: sanitizePgText(match.matchReason) || "Unmatched",
            googleDriveUrl: googleDriveUrl ? sanitizePgText(googleDriveUrl) : null,
            status: "pending",
          })
          .onConflictDoNothing();

        existingSet.add(pdf.sha256);
        queuedNew += 1;
        if (match.confidence >= 0.9) highConfidence += 1;
        else if (match.confidence >= 0.65) needsCheck += 1;
        else unmatched += 1;
      } catch (insertErr) {
        const pgMsg =
          (insertErr as { cause?: { message?: string }; message?: string })?.cause?.message ||
          (insertErr as Error).message;
        logger.error({ err: insertErr, fileName: cleanFileName, zipId: zip.id }, "Failed inserting PDF into qp_import_queue");
        uploadErrors.push(`${cleanFileName}: DB insert failed (${pgMsg})`);
      }
    }

    // Persist scanned status even when all PDFs were duplicates (queuedNew === 0)
    await markSourceScanned(zip.id);

    res.json({
      zipId: zip.id,
      title: zip.title || `${zip.examYear} • ${zip.semester} • ${zip.department}`,
      detectedType,
      pdfsFound: extractedPdfs.length,
      queuedNew,
      skippedDuplicate,
      highConfidence,
      needsCheck,
      unmatched,
      uploadedToDrive,
      uploadErrors: uploadErrors.slice(0, 5),
    });
  } catch (err) {
    logger.error({ err, semesterQpId }, "Failed to scan official ZIP");
    res.status(500).json({
      error: "scan_failed",
      message: (err as Error).message || "Failed to scan ZIP file.",
    });
  } finally {
    releaseScanLock();
  }
});

// GET /api/admin/subject-code-aliases
router.get("/admin/subject-code-aliases", requireAdmin, async (_req, res) => {
  try {
    const aliases = await db
      .select()
      .from(subjectCodeAliases)
      .orderBy(desc(subjectCodeAliases.createdAt));

    const subjectIds = [...new Set(aliases.map((a) => a.subjectId))];
    const subjectRows =
      subjectIds.length > 0
        ? await db.select().from(subjects).where(inArray(subjects.id, subjectIds))
        : [];
    const subjectNameMap = new Map(subjectRows.map((s) => [s.id, s.name]));

    res.json(
      aliases.map((a) => ({
        ...a,
        subjectName: subjectNameMap.get(a.subjectId) || `Subject #${a.subjectId}`,
      })),
    );
  } catch (err) {
    if (!handleDbError(err, res)) throw err;
  }
});

// DELETE /api/admin/subject-code-aliases/:id
router.delete("/admin/subject-code-aliases/:id", requireAdmin, async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) {
    res.status(400).json({ error: "invalid_request", message: "Invalid alias id." });
    return;
  }

  try {
    await db.delete(subjectCodeAliases).where(eq(subjectCodeAliases.id, id));
    res.status(204).end();
  } catch (err) {
    if (!handleDbError(err, res)) throw err;
  }
});

export default router;
