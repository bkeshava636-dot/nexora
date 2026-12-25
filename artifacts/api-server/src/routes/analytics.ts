import { Router, type IRouter } from "express";
import crypto from "crypto";
import { eq } from "drizzle-orm";
import { db, appSettings, siteVisits, ensureTables, pool } from "@workspace/db";
import { logger } from "../lib/logger";
import { requireAdmin } from "../middlewares/auth";

const router: IRouter = Router();

const TOTAL_VISITS_KEY = "total_site_visits";
const BASELINE_SEED_VISITS = 0;

// Filter out automated crawlers, headless browsers, uptime monitors, and ad-verification bots
const BOT_UA_PATTERN =
  /bot|crawl|spider|slurp|mediapartners|adsbot|bingpreview|facebookexternalhit|whatsapp|telegrambot|twitterbot|discordbot|linkedinbot|slackbot|headlesschrome|puppeteer|playwright|phantomjs|selenium|webdriver|curl\/|wget\/|python-requests|axios\/|node-fetch|go-http-client|uptimerobot|pingdom|betterstack|lighthouse|pagespeed|gtmetrix/i;

function isAutomatedTraffic(userAgent: string | null): boolean {
  if (!userAgent || userAgent.trim().length === 0) return true;
  return BOT_UA_PATTERN.test(userAgent);
}

async function getStoredTotalVisits(): Promise<number> {
  try {
    let storedVal = 0;
    try {
      const [record] = await db
        .select()
        .from(appSettings)
        .where(eq(appSettings.key, TOTAL_VISITS_KEY));

      if (record && record.value) {
        const parsed = parseInt(record.value, 10);
        if (!isNaN(parsed) && parsed >= 0) {
          storedVal = parsed;
        }
      }
    } catch {
      // Non-fatal, fallback to site_visits query
    }

    const client = await pool.connect();
    try {
      const countRes = await client.query('SELECT COUNT(*)::int AS count FROM site_visits');
      const totalLoggedVisits = countRes.rows[0]?.count || 0;
      const trueTotal = Math.max(storedVal, totalLoggedVisits, BASELINE_SEED_VISITS);

      // Keep app_settings in sync with the real all-time count if it fell behind
      if (trueTotal > storedVal) {
        await client.query(
          `INSERT INTO app_settings (key, value, updated_at)
           VALUES ($1, $2, now())
           ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
          [TOTAL_VISITS_KEY, trueTotal.toString()]
        );
      }

      return trueTotal;
    } finally {
      client.release();
    }
  } catch (err: unknown) {
    const pgErr = (err as { cause?: { code?: string }; code?: string })?.cause || (err as { code?: string });
    if (pgErr?.code === "42P01") {
      await ensureTables();
    } else {
      logger.warn({ err }, "Could not fetch total_site_visits from DB");
    }
  }
  return BASELINE_SEED_VISITS;
}

// 1. GET /api/analytics/total-visits (Public read-only)
router.get("/analytics/total-visits", async (_req, res) => {
  try {
    const totalVisits = await getStoredTotalVisits();
    res.json({ totalVisits });
  } catch (err) {
    logger.error({ err }, "Error getting total visits");
    res.status(500).json({ error: "internal_error", message: "Failed to get visit statistics." });
  }
});

// Diagnostic helper: GET /api/analytics/daily-breakdown
router.get("/analytics/daily-breakdown", async (_req, res) => {
  try {
    const client = await pool.connect();
    try {
      const summaryResult = await client.query(`
        SELECT
          COUNT(*)::int AS "totalLoggedVisits",
          COUNT(DISTINCT COALESCE(visitor_id, ip_hash))::int AS "totalUniqueVisitors",
          COUNT(CASE WHEN created_at >= (date_trunc('day', now() AT TIME ZONE 'Asia/Kolkata') AT TIME ZONE 'Asia/Kolkata') THEN 1 END)::int AS "todayVisits",
          COUNT(DISTINCT CASE WHEN created_at >= (date_trunc('day', now() AT TIME ZONE 'Asia/Kolkata') AT TIME ZONE 'Asia/Kolkata') THEN COALESCE(visitor_id, ip_hash) END)::int AS "todayUniqueVisitors",
          COUNT(CASE WHEN created_at >= ((date_trunc('day', now() AT TIME ZONE 'Asia/Kolkata') - interval '1 day') AT TIME ZONE 'Asia/Kolkata')
                      AND created_at < (date_trunc('day', now() AT TIME ZONE 'Asia/Kolkata') AT TIME ZONE 'Asia/Kolkata') THEN 1 END)::int AS "yesterdayVisits",
          COUNT(CASE WHEN created_at >= (now() - interval '7 days') THEN 1 END)::int AS "last7DaysVisits",
          COUNT(CASE WHEN created_at >= (now() - interval '30 days') THEN 1 END)::int AS "last30DaysVisits"
        FROM site_visits;
      `);

      const dailyResult = await client.query(`
        SELECT
          to_char(created_at AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM-DD') AS date,
          COUNT(*)::int AS visits,
          COUNT(DISTINCT COALESCE(visitor_id, ip_hash))::int AS "uniqueVisitors"
        FROM site_visits
        WHERE created_at >= (date_trunc('day', now() AT TIME ZONE 'Asia/Kolkata') - interval '30 days')
        GROUP BY 1
        ORDER BY 1 DESC;
      `);

      const storedTotal = await getStoredTotalVisits();
      res.json({
        storedTotal,
        summary: summaryResult.rows[0],
        daily: dailyResult.rows,
      });
    } finally {
      client.release();
    }
  } catch (err) {
    logger.error({ err }, "Error fetching daily breakdown");
    res.status(500).json({ error: "internal_error" });
  }
});

// 2. POST /api/analytics/visit (Public visit ping with rich visitor info)
router.post("/analytics/visit", async (req, res) => {
  try {
    const { visitorId, sessionId, path = "/", deviceType = "desktop", referrer, branch, academicYear, semester } = req.body || {};
    const rawIp = req.ip || req.headers["x-forwarded-for"] || "";
    const ipHash = rawIp ? crypto.createHash("sha256").update(String(rawIp)).digest("hex").slice(0, 16) : null;
    const userAgent = req.headers["user-agent"] ? String(req.headers["user-agent"]).slice(0, 255) : null;

    if (isAutomatedTraffic(userAgent)) {
      const totalVisits = await getStoredTotalVisits();
      res.json({ totalVisits, recorded: false });
      return;
    }

    const normalizedPath = String(path || "/").slice(0, 255);
    const validDevice = (deviceType === "mobile" || deviceType === "tablet") ? deviceType : "desktop";
    const sanitizedBranch = branch ? String(branch).trim().slice(0, 100) : null;
    const sanitizedAcademicYear = academicYear ? String(academicYear).trim().slice(0, 100) : null;
    const sanitizedSemester = semester ? String(semester).trim().slice(0, 100) : null;

    // 1. Log site visit record
    try {
      await db.insert(siteVisits).values({
        visitorId: visitorId ? String(visitorId).slice(0, 64) : null,
        sessionId: sessionId ? String(sessionId).slice(0, 64) : null,
        path: normalizedPath,
        deviceType: validDevice,
        referrer: referrer ? String(referrer).slice(0, 255) : null,
        ipHash,
        userAgent,
        branch: sanitizedBranch,
        academicYear: sanitizedAcademicYear,
        semester: sanitizedSemester,
      });
    } catch (insertErr: unknown) {
      const pgErr = (insertErr as { cause?: { code?: string }; code?: string })?.cause || (insertErr as { code?: string });
      if (pgErr?.code === "42P01" || pgErr?.code === "42703") {
        await ensureTables();
        await db.insert(siteVisits).values({
          visitorId: visitorId ? String(visitorId).slice(0, 64) : null,
          sessionId: sessionId ? String(sessionId).slice(0, 64) : null,
          path: normalizedPath,
          deviceType: validDevice,
          referrer: referrer ? String(referrer).slice(0, 255) : null,
          ipHash,
          userAgent,
          branch: sanitizedBranch,
          academicYear: sanitizedAcademicYear,
          semester: sanitizedSemester,
        }).catch(() => {});
      } else {
        logger.warn({ err: insertErr }, "Non-fatal: failed to insert site visit row");
      }
    }

    // 2. Increment aggregate counter atomically
    const client = await pool.connect();
    try {
      const current = await getStoredTotalVisits();
      const nextVal = (current + 1).toString();

      await client.query(
        `INSERT INTO app_settings (key, value, updated_at)
         VALUES ($1, $2, now())
         ON CONFLICT (key) DO UPDATE
         SET value = (COALESCE(NULLIF(app_settings.value, ''), '0')::bigint + 1)::text,
         updated_at = now()`,
        [TOTAL_VISITS_KEY, nextVal],
      );

      const [updated] = await db
        .select()
        .from(appSettings)
        .where(eq(appSettings.key, TOTAL_VISITS_KEY));

      const totalVisits = updated?.value ? parseInt(updated.value, 10) : current + 1;
      res.json({ totalVisits, recorded: true });
    } finally {
      client.release();
    }
  } catch (err: unknown) {
    const pgErr = (err as { cause?: { code?: string }; code?: string })?.cause || (err as { code?: string });
    if (pgErr?.code === "42P01") {
      await ensureTables();
      res.json({ totalVisits: 1, recorded: true });
      return;
    }
    logger.warn({ err }, "Error recording visit ping");
    res.json({ totalVisits: 1, recorded: false });
  }
});

// 3. GET /api/admin/analytics/stats (Admin analytics dashboard data)
router.get("/admin/analytics/stats", requireAdmin, async (req, res) => {
  try {
    const daysParam = parseInt(String(req.query.days || "30"), 10);
    const days = [7, 14, 30, 90].includes(daysParam) ? daysParam : 30;

    const client = await pool.connect();
    try {
      const totalVisitsStored = await getStoredTotalVisits();

      // Summary KPIs
      const summaryResult = await client.query(`
        SELECT
          COUNT(*)::int AS "totalLoggedVisits",
          COUNT(DISTINCT COALESCE(visitor_id, ip_hash))::int AS "totalUniqueVisitors",
          COUNT(CASE WHEN created_at >= (date_trunc('day', now() AT TIME ZONE 'Asia/Kolkata') AT TIME ZONE 'Asia/Kolkata') THEN 1 END)::int AS "todayVisits",
          COUNT(DISTINCT CASE WHEN created_at >= (date_trunc('day', now() AT TIME ZONE 'Asia/Kolkata') AT TIME ZONE 'Asia/Kolkata') THEN COALESCE(visitor_id, ip_hash) END)::int AS "todayUniqueVisitors",
          COUNT(CASE WHEN created_at >= ((date_trunc('day', now() AT TIME ZONE 'Asia/Kolkata') - interval '1 day') AT TIME ZONE 'Asia/Kolkata')
                      AND created_at < (date_trunc('day', now() AT TIME ZONE 'Asia/Kolkata') AT TIME ZONE 'Asia/Kolkata') THEN 1 END)::int AS "yesterdayVisits",
          COUNT(CASE WHEN created_at >= (now() - interval '7 days') THEN 1 END)::int AS "last7DaysVisits",
          COUNT(CASE WHEN created_at >= (now() - interval '30 days') THEN 1 END)::int AS "last30DaysVisits"
        FROM site_visits;
      `);

      const summary = summaryResult.rows[0] || {};
      const totalVisits = Math.max(totalVisitsStored, summary.totalLoggedVisits || 0);

      // Daily breakdown
      const dailyResult = await client.query(`
        SELECT
          to_char(created_at AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM-DD') AS date,
          COUNT(*)::int AS visits,
          COUNT(DISTINCT COALESCE(visitor_id, ip_hash))::int AS "uniqueVisitors"
        FROM site_visits
        WHERE created_at >= (date_trunc('day', now() AT TIME ZONE 'Asia/Kolkata') - ($1 || ' days')::interval)
        GROUP BY 1
        ORDER BY 1 ASC;
      `, [days - 1]);

      const dailyMap = new Map<string, { visits: number; uniqueVisitors: number }>();
      for (const row of dailyResult.rows) {
        dailyMap.set(row.date, {
          visits: Number(row.visits),
          uniqueVisitors: Number(row.uniqueVisitors),
        });
      }

      const dailyBreakdown: { date: string; label: string; visits: number; uniqueVisitors: number }[] = [];
      const now = new Date();
      // IST offset (UTC+5.5)
      const istTime = new Date(now.getTime() + 5.5 * 60 * 60 * 1000);

      for (let i = days - 1; i >= 0; i--) {
        const d = new Date(istTime);
        d.setDate(d.getDate() - i);
        const yyyy = d.getUTCFullYear();
        const mm = String(d.getUTCMonth() + 1).padStart(2, "0");
        const dd = String(d.getUTCDate()).padStart(2, "0");
        const dateKey = `${yyyy}-${mm}-${dd}`;
        const monthNames = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
        const label = `${monthNames[d.getUTCMonth()]} ${d.getUTCDate()}`;

        const found = dailyMap.get(dateKey) || { visits: 0, uniqueVisitors: 0 };
        dailyBreakdown.push({
          date: dateKey,
          label,
          visits: found.visits,
          uniqueVisitors: found.uniqueVisitors,
        });
      }

      const totalPeriodVisits = dailyBreakdown.reduce((sum, item) => sum + item.visits, 0);

      // Top paths
      const topPathsResult = await client.query(`
        SELECT
          path,
          COUNT(*)::int AS count
        FROM site_visits
        WHERE created_at >= (now() - ($1 || ' days')::interval)
        GROUP BY path
        ORDER BY count DESC
        LIMIT 10;
      `, [days]);

      const topPaths = topPathsResult.rows.map((r) => {
        const count = Number(r.count);
        let label = r.path;
        if (r.path === "/") label = "Home";
        else if (r.path === "/resources") label = "Resources Shelf";
        else if (r.path === "/pyqs") label = "PYQs Library";
        else if (r.path === "/quick-links") label = "Quick Links";
        else if (r.path === "/contribute") label = "Contribute Material";
        else if (r.path.startsWith("/branch/")) label = `Branch: ${r.path.replace("/branch/", "")}`;
        else if (r.path.startsWith("/subject/")) label = `Subject: ${r.path.replace("/subject/", "")}`;

        return {
          path: r.path,
          label,
          count,
          percentage: totalPeriodVisits > 0 ? Math.round((count / totalPeriodVisits) * 100) : 0,
        };
      });

      // Device breakdown
      const deviceResult = await client.query(`
        SELECT
          device_type AS device,
          COUNT(*)::int AS count
        FROM site_visits
        WHERE created_at >= (now() - ($1 || ' days')::interval)
        GROUP BY device_type
        ORDER BY count DESC;
      `, [days]);

      const deviceBreakdown = deviceResult.rows.map((r) => ({
        device: r.device.charAt(0).toUpperCase() + r.device.slice(1),
        count: Number(r.count),
        percentage: totalPeriodVisits > 0 ? Math.round((Number(r.count) / totalPeriodVisits) * 100) : 0,
      }));

      // Hourly breakdown
      const hourlyResult = await client.query(`
        SELECT
          extract(hour from created_at AT TIME ZONE 'Asia/Kolkata')::int AS hour,
          COUNT(*)::int AS count
        FROM site_visits
        WHERE created_at >= (now() - ($1 || ' days')::interval)
        GROUP BY 1
        ORDER BY 1 ASC;
      `, [days]);

      const hourlyMap = new Map<number, number>();
      for (const row of hourlyResult.rows) {
        hourlyMap.set(Number(row.hour), Number(row.count));
      }

      const hourlyBreakdown = Array.from({ length: 24 }, (_, h) => {
        const period = h < 12 ? "AM" : "PM";
        const displayH = h % 12 === 0 ? 12 : h % 12;
        return {
          hour: h,
          label: `${displayH} ${period}`,
          count: hourlyMap.get(h) || 0,
        };
      });

      // Top Referrers
      const referrersResult = await client.query(`
        SELECT
          COALESCE(NULLIF(referrer, ''), 'Direct / Bookmark') AS referrer,
          COUNT(*)::int AS count
        FROM site_visits
        WHERE created_at >= (now() - ($1 || ' days')::interval)
        GROUP BY 1
        ORDER BY count DESC
        LIMIT 6;
      `, [days]);

      const topReferrers = referrersResult.rows.map((r) => ({
        referrer: r.referrer,
        count: Number(r.count),
        percentage: totalPeriodVisits > 0 ? Math.round((Number(r.count) / totalPeriodVisits) * 100) : 0,
      }));

      // Student Academic Engagement Breakdowns (Branch / Year / Semester)
      // Resolves both direct tracking tags and joined catalog context from historical path patterns
      await client.query(`
        ALTER TABLE site_visits ADD COLUMN IF NOT EXISTS branch text;
        ALTER TABLE site_visits ADD COLUMN IF NOT EXISTS academic_year text;
        ALTER TABLE site_visits ADD COLUMN IF NOT EXISTS semester text;
      `).catch(() => {});

      const academicResult = await client.query(`
        WITH visit_context AS (
          SELECT
            sv.id,
            COALESCE(
              NULLIF(sv.branch, ''),
              sub_b.short_name,
              sub_b.name,
              dir_b.short_name,
              dir_b.name
            ) AS branch,
            COALESCE(
              NULLIF(sv.academic_year, ''),
              sub_y.name
            ) AS academic_year,
            COALESCE(
              NULLIF(sv.semester, ''),
              sub_s.name
            ) AS semester
          FROM site_visits sv
          LEFT JOIN subjects sub
            ON sv.path ~ '^/subject/[0-9]+'
           AND sub.id = (CASE WHEN sv.path ~ '^/subject/[0-9]+' THEN (substring(sv.path from '^/subject/([0-9]+)'))::int ELSE NULL END)
          LEFT JOIN semesters sub_s ON sub.semester_id = sub_s.id
          LEFT JOIN years sub_y ON sub_s.year_id = sub_y.id
          LEFT JOIN branches sub_b ON sub_y.branch_id = sub_b.id
          LEFT JOIN branches dir_b
            ON sv.path ~ '^/branch/[0-9]+'
           AND dir_b.id = (CASE WHEN sv.path ~ '^/branch/[0-9]+' THEN (substring(sv.path from '^/branch/([0-9]+)'))::int ELSE NULL END)
          WHERE sv.created_at >= (now() - ($1 || ' days')::interval)
        )
        SELECT
          branch,
          academic_year,
          semester,
          COUNT(*)::int AS count
        FROM visit_context
        WHERE (branch IS NOT NULL AND branch <> '')
           OR (academic_year IS NOT NULL AND academic_year <> '')
           OR (semester IS NOT NULL AND semester <> '')
        GROUP BY branch, academic_year, semester
        ORDER BY count DESC;
      `, [days]);

      let totalAcademicVisits = 0;
      const branchMap = new Map<string, number>();
      const yearMap = new Map<string, number>();
      const semesterMap = new Map<string, number>();
      const combinationList: { branch: string; year: string; semester: string; label: string; count: number; percentage: number }[] = [];

      for (const row of academicResult.rows) {
        const count = Number(row.count || 0);
        totalAcademicVisits += count;

        const b = row.branch ? String(row.branch).trim() : null;
        const y = row.academic_year ? String(row.academic_year).trim() : null;
        const s = row.semester ? String(row.semester).trim() : null;

        if (b) {
          branchMap.set(b, (branchMap.get(b) || 0) + count);
        }
        if (y) {
          yearMap.set(y, (yearMap.get(y) || 0) + count);
        }
        if (s) {
          semesterMap.set(s, (semesterMap.get(s) || 0) + count);
        }

        if (b || y || s) {
          const parts = [b, y, s].filter(Boolean);
          const label = parts.join(" · ");
          combinationList.push({
            branch: b || "All Branches",
            year: y || "All Years",
            semester: s || "General",
            label,
            count,
            percentage: 0,
          });
        }
      }

      const totalBranchVisits = Array.from(branchMap.values()).reduce((a, b) => a + b, 0);
      const branchBreakdown = Array.from(branchMap.entries())
        .map(([branch, count]) => ({
          branch,
          count,
          percentage: totalBranchVisits > 0 ? Math.round((count / totalBranchVisits) * 100) : 0,
        }))
        .sort((a, b) => b.count - a.count);

      const totalYearVisits = Array.from(yearMap.values()).reduce((a, b) => a + b, 0);
      const yearBreakdown = Array.from(yearMap.entries())
        .map(([year, count]) => ({
          year,
          count,
          percentage: totalYearVisits > 0 ? Math.round((count / totalYearVisits) * 100) : 0,
        }))
        .sort((a, b) => b.count - a.count);

      const totalSemesterVisits = Array.from(semesterMap.values()).reduce((a, b) => a + b, 0);
      const semesterBreakdown = Array.from(semesterMap.entries())
        .map(([semester, count]) => ({
          semester,
          count,
          percentage: totalSemesterVisits > 0 ? Math.round((count / totalSemesterVisits) * 100) : 0,
        }))
        .sort((a, b) => b.count - a.count);

      const academicBreakdown = combinationList
        .slice(0, 10)
        .map((item) => ({
          ...item,
          percentage: totalAcademicVisits > 0 ? Math.round((item.count / totalAcademicVisits) * 100) : 0,
        }));

      const avgVisitsPerDay = days > 0 ? Math.round(totalPeriodVisits / days) : 0;
      const todayVisits = Number(summary.todayVisits || 0);
      const yesterdayVisits = Number(summary.yesterdayVisits || 0);
      const todayGrowth = yesterdayVisits > 0
        ? Math.round(((todayVisits - yesterdayVisits) / yesterdayVisits) * 100)
        : (todayVisits > 0 ? 100 : 0);

      res.json({
        days,
        totalVisits,
        todayVisits,
        yesterdayVisits,
        todayGrowth,
        todayUniqueVisitors: Number(summary.todayUniqueVisitors || 0),
        last7DaysVisits: Number(summary.last7DaysVisits || 0),
        last30DaysVisits: Number(summary.last30DaysVisits || 0),
        totalPeriodVisits,
        avgVisitsPerDay,
        dailyBreakdown,
        topPaths,
        deviceBreakdown,
        hourlyBreakdown,
        topReferrers,
        branchBreakdown,
        yearBreakdown,
        semesterBreakdown,
        academicBreakdown,
        totalAcademicVisits,
      });
    } finally {
      client.release();
    }
  } catch (err: unknown) {
    const pgErr = (err as { cause?: { code?: string }; code?: string })?.cause || (err as { code?: string });
    if (pgErr?.code === "42P01") {
      await ensureTables();
      res.json({
        days: 30,
        totalVisits: await getStoredTotalVisits(),
        todayVisits: 0,
        yesterdayVisits: 0,
        todayGrowth: 0,
        todayUniqueVisitors: 0,
        last7DaysVisits: 0,
        last30DaysVisits: 0,
        totalPeriodVisits: 0,
        avgVisitsPerDay: 0,
        dailyBreakdown: [],
        topPaths: [],
        deviceBreakdown: [],
        hourlyBreakdown: [],
        topReferrers: [],
        branchBreakdown: [],
        yearBreakdown: [],
        semesterBreakdown: [],
        academicBreakdown: [],
        totalAcademicVisits: 0,
      });
      return;
    }
    logger.error({ err }, "Error fetching admin analytics stats");
    res.status(500).json({ error: "internal_error", message: "Failed to fetch analytics statistics." });
  }
});

// ---------------------------------------------------------------------------
// PWA App Download / Install Analytics (stored in app_settings)
// ---------------------------------------------------------------------------

const PWA_INSTALL_STATS_KEY = "pwa_install_stats";

type PwaPlatform = "android" | "desktop" | "ios" | "other";
type PwaSource = "popup" | "header" | "browser";

interface PwaInstallStats {
  total: number;
  byPlatform: Record<PwaPlatform, number>;
  bySource: Record<PwaSource, number>;
  daily: Record<string, number>;
}

const DEFAULT_PWA_STATS: PwaInstallStats = {
  total: 0,
  byPlatform: { android: 0, desktop: 0, ios: 0, other: 0 },
  bySource: { popup: 0, header: 0, browser: 0 },
  daily: {},
};

function getIstDateKey(offsetDays = 0): string {
  const now = new Date();
  const ist = new Date(now.getTime() + 5.5 * 60 * 60 * 1000 + offsetDays * 86400000);
  return ist.toISOString().slice(0, 10);
}

async function readPwaInstallStats(): Promise<PwaInstallStats> {
  try {
    const [record] = await db
      .select()
      .from(appSettings)
      .where(eq(appSettings.key, PWA_INSTALL_STATS_KEY));

    if (record?.value) {
      const parsed = JSON.parse(record.value) as Partial<PwaInstallStats>;
      return {
        total: Number(parsed.total || 0),
        byPlatform: {
          android: Number(parsed.byPlatform?.android || 0),
          desktop: Number(parsed.byPlatform?.desktop || 0),
          ios: Number(parsed.byPlatform?.ios || 0),
          other: Number(parsed.byPlatform?.other || 0),
        },
        bySource: {
          popup: Number(parsed.bySource?.popup || 0),
          header: Number(parsed.bySource?.header || 0),
          browser: Number(parsed.bySource?.browser || 0),
        },
        daily: parsed.daily && typeof parsed.daily === "object" ? parsed.daily : {},
      };
    }
  } catch (err) {
    logger.warn({ err }, "Could not read pwa_install_stats from DB");
  }
  return {
    total: 0,
    byPlatform: { android: 0, desktop: 0, ios: 0, other: 0 },
    bySource: { popup: 0, header: 0, browser: 0 },
    daily: {},
  };
}

// POST /api/analytics/pwa-install (Public — records a single PWA installation)
router.post("/analytics/pwa-install", async (req, res) => {
  try {
    const userAgent = req.headers["user-agent"] ? String(req.headers["user-agent"]).slice(0, 255) : null;
    if (isAutomatedTraffic(userAgent)) {
      res.json({ recorded: false });
      return;
    }

    const rawPlatform = String(req.body?.platform || "other").toLowerCase();
    const platform: PwaPlatform =
      rawPlatform === "android" || rawPlatform === "desktop" || rawPlatform === "ios"
        ? rawPlatform
        : "other";

    const rawSource = String(req.body?.source || "browser").toLowerCase();
    const source: PwaSource =
      rawSource === "popup" || rawSource === "header" || rawSource === "browser"
        ? rawSource
        : "browser";

    const todayKey = getIstDateKey(0);
    const stats = await readPwaInstallStats();

    stats.total += 1;
    stats.byPlatform[platform] = (stats.byPlatform[platform] || 0) + 1;
    stats.bySource[source] = (stats.bySource[source] || 0) + 1;
    stats.daily[todayKey] = Number(stats.daily[todayKey] || 0) + 1;

    // Trim daily history to last 90 days to keep the setting compact
    const keys = Object.keys(stats.daily).sort();
    if (keys.length > 90) {
      for (const oldKey of keys.slice(0, keys.length - 90)) {
        delete stats.daily[oldKey];
      }
    }

    try {
      await db
        .insert(appSettings)
        .values({
          key: PWA_INSTALL_STATS_KEY,
          value: JSON.stringify(stats),
          updatedAt: new Date(),
        })
        .onConflictDoUpdate({
          target: appSettings.key,
          set: {
            value: JSON.stringify(stats),
            updatedAt: new Date(),
          },
        });
    } catch (insertErr: unknown) {
      const pgErr = (insertErr as { cause?: { code?: string }; code?: string })?.cause || (insertErr as { code?: string });
      if (pgErr?.code === "42P01") {
        await ensureTables();
        await db
          .insert(appSettings)
          .values({
            key: PWA_INSTALL_STATS_KEY,
            value: JSON.stringify(stats),
            updatedAt: new Date(),
          })
          .onConflictDoUpdate({
            target: appSettings.key,
            set: {
              value: JSON.stringify(stats),
              updatedAt: new Date(),
            },
          });
      } else {
        throw insertErr;
      }
    }

    res.json({ recorded: true, total: stats.total });
  } catch (err) {
    logger.error({ err }, "Error recording PWA install");
    res.status(500).json({ error: "internal_error", message: "Failed to record PWA install." });
  }
});

// GET /api/admin/analytics/pwa-installs (Admin only)
router.get("/admin/analytics/pwa-installs", requireAdmin, async (_req, res) => {
  try {
    const stats = await readPwaInstallStats();
    const todayKey = getIstDateKey(0);
    const today = Number(stats.daily[todayKey] || 0);

    let last7Days = 0;
    for (let i = 0; i < 7; i += 1) {
      last7Days += Number(stats.daily[getIstDateKey(-i)] || 0);
    }

    let last30Days = 0;
    const dailyList: Array<{ date: string; installs: number }> = [];
    for (let i = 29; i >= 0; i -= 1) {
      const d = getIstDateKey(-i);
      const count = Number(stats.daily[d] || 0);
      last30Days += count;
      dailyList.push({ date: d, installs: count });
    }

    res.json({
      total: stats.total,
      today,
      last7Days,
      last30Days,
      byPlatform: stats.byPlatform,
      bySource: stats.bySource,
      daily: dailyList,
    });
  } catch (err) {
    logger.error({ err }, "Error fetching PWA install stats");
    res.status(500).json({ error: "internal_error", message: "Failed to fetch PWA install statistics." });
  }
});

export default router;
