import { Router, type IRouter } from "express";
import { eq } from "drizzle-orm";
import { db, appSettings, ensureTables } from "@workspace/db";
import { requireAdmin } from "../middlewares/auth";
import { handleDbError } from "../lib/db-errors";
import { logger } from "../lib/logger";

const router: IRouter = Router();

const SUBMISSION_MODE_KEY = "submission_approval_mode";
export const SUBMISSION_MODES = ["approval_required", "auto_publish"] as const;
export type SubmissionMode = (typeof SUBMISSION_MODES)[number];

export async function getSubmissionApprovalMode(): Promise<SubmissionMode> {
  try {
    const [record] = await db
      .select()
      .from(appSettings)
      .where(eq(appSettings.key, SUBMISSION_MODE_KEY));

    if (record?.value === "auto_publish" || record?.value === "approval_required") {
      return record.value;
    }
  } catch (err) {
    logger.warn({ err }, "Could not read submission_approval_mode from database; falling back to approval_required");
  }
  return "approval_required";
}

// GET /api/admin/settings/submission-mode (Admin only)
router.get("/admin/settings/submission-mode", requireAdmin, async (_req, res) => {
  try {
    const [record] = await db
      .select()
      .from(appSettings)
      .where(eq(appSettings.key, SUBMISSION_MODE_KEY));

    res.json({
      mode: (record?.value as SubmissionMode) || "approval_required",
      updatedBy: record?.updatedBy ?? null,
      updatedAt: record?.updatedAt ?? null,
    });
  } catch (err) {
    if (!handleDbError(err, res)) throw err;
  }
});

// PATCH /api/admin/settings/submission-mode (Admin only)
router.patch("/admin/settings/submission-mode", requireAdmin, async (req, res) => {
  const mode = req.body?.mode;
  if (mode !== "approval_required" && mode !== "auto_publish") {
    res.status(400).json({
      error: "invalid_request",
      message: "mode must be either 'approval_required' or 'auto_publish'.",
    });
    return;
  }

  const username = req.admin?.username ?? "admin";

  try {
    const [updated] = await db
      .insert(appSettings)
      .values({
        key: SUBMISSION_MODE_KEY,
        value: mode,
        updatedBy: username,
        updatedAt: new Date(),
      })
      .onConflictDoUpdate({
        target: appSettings.key,
        set: {
          value: mode,
          updatedBy: username,
          updatedAt: new Date(),
        },
      })
      .returning();

    logger.info(
      { mode: updated.value, updatedBy: username },
      "Admin updated submission approval mode.",
    );

    res.json({
      mode: updated.value as SubmissionMode,
      updatedBy: updated.updatedBy,
      updatedAt: updated.updatedAt,
    });
  } catch (err) {
    if (!handleDbError(err, res)) throw err;
  }
});

// ---------------------------------------------------------------------------
// Homepage Feature Announcement Banner
// ---------------------------------------------------------------------------

const FEATURE_BANNER_KEY = "feature_announcement_banner";

export interface FeatureBannerConfig {
  enabled: boolean;
  title: string;
  message: string;
  badge: string;
  linkText: string;
  linkUrl: string;
}

export const DEFAULT_FEATURE_BANNER: FeatureBannerConfig = {
  enabled: true,
  title: "Check out Campus Trade!",
  message: "Buy and sell used textbooks, notes, drafters, calculators, and lab gear directly with fellow students on campus.",
  badge: "New Feature",
  linkText: "Explore Campus Trade",
  linkUrl: "/marketplace",
};

export async function getFeatureBannerSetting(): Promise<FeatureBannerConfig> {
  try {
    const [record] = await db
      .select()
      .from(appSettings)
      .where(eq(appSettings.key, FEATURE_BANNER_KEY));

    if (record?.value) {
      const parsed = JSON.parse(record.value);
      return {
        ...DEFAULT_FEATURE_BANNER,
        ...parsed,
        enabled: typeof parsed.enabled === "boolean" ? parsed.enabled : true,
      };
    }
  } catch (err) {
    logger.warn({ err }, "Could not read feature_announcement_banner from database; using default");
  }
  return DEFAULT_FEATURE_BANNER;
}

// GET /api/settings/feature-banner (Public)
router.get("/settings/feature-banner", async (_req, res) => {
  try {
    const config = await getFeatureBannerSetting();
    res.json(config);
  } catch (err) {
    if (!handleDbError(err, res)) throw err;
  }
});

// GET /api/admin/settings/feature-banner (Admin only)
router.get("/admin/settings/feature-banner", requireAdmin, async (_req, res) => {
  try {
    const config = await getFeatureBannerSetting();
    res.json(config);
  } catch (err) {
    if (!handleDbError(err, res)) throw err;
  }
});

// PATCH /api/admin/settings/feature-banner (Admin only)
router.patch("/admin/settings/feature-banner", requireAdmin, async (req, res) => {
  const { enabled, title, message, badge, linkText, linkUrl } = req.body ?? {};

  if (typeof enabled !== "boolean") {
    res.status(400).json({
      error: "invalid_request",
      message: "'enabled' must be a boolean (true or false).",
    });
    return;
  }

  const current = await getFeatureBannerSetting();
  const updatedConfig: FeatureBannerConfig = {
    enabled,
    title: typeof title === "string" && title.trim() ? title.trim() : current.title,
    message: typeof message === "string" && message.trim() ? message.trim() : current.message,
    badge: typeof badge === "string" && badge.trim() ? badge.trim() : current.badge,
    linkText: typeof linkText === "string" && linkText.trim() ? linkText.trim() : current.linkText,
    linkUrl: typeof linkUrl === "string" && linkUrl.trim() ? linkUrl.trim() : current.linkUrl,
  };

  const username = req.admin?.username ?? "admin";

  try {
    const [updated] = await db
      .insert(appSettings)
      .values({
        key: FEATURE_BANNER_KEY,
        value: JSON.stringify(updatedConfig),
        updatedBy: username,
        updatedAt: new Date(),
      })
      .onConflictDoUpdate({
        target: appSettings.key,
        set: {
          value: JSON.stringify(updatedConfig),
          updatedBy: username,
          updatedAt: new Date(),
        },
      })
      .returning();

    logger.info(
      { config: updatedConfig, updatedBy: username },
      "Admin updated feature announcement banner setting.",
    );

    res.json(JSON.parse(updated.value));
  } catch (err) {
    if (!handleDbError(err, res)) throw err;
  }
});

// ---------------------------------------------------------------------------
// Campus & Exam Procedures (Editable by Admin)
// ---------------------------------------------------------------------------

const PROCEDURES_KEY = "campus_procedures";

export interface ProcedureStep {
  title: string;
  details?: string;
}

export interface ProcedureItem {
  id: string;
  title: string;
  subtitle?: string;
  badge?: string;
  steps: ProcedureStep[];
}

export const DEFAULT_PROCEDURES: ProcedureItem[] = [
  {
    id: "exam-fee-payment",
    title: "Procedure of Exam Fee Payment",
    subtitle: "Step-by-step guide for semester examination fee application and proctor submission.",
    badge: "Exam Cell",
    steps: [
      {
        title: "Fill the application form by selecting 8 courses.",
      },
      {
        title: "Go to Counter Number 1 for fee payment.",
        details:
          "The following payment options are available:\n• Cash Payment: If paying by cash, a challan will be issued. The fee must be paid at the bank using this challan.\n• Online Payment (Recommended): The fee can be paid instantly through online mode.",
      },
      {
        title: "After completing the payment, collect the fee receipt.",
      },
      {
        title: "Visit the proctor with the fee receipt and the application form.",
      },
      {
        title: "The proctor will provide a PDF form.",
      },
      {
        title: "Take a printout of the PDF form, fill it, and submit it to the proctor.",
      },
    ],
  },
  {
    id: "higher-semester-admission",
    title: "Higher Semester Admission – Procedure",
    subtitle: "Checklist and counter process for higher semester admission registration.",
    badge: "Admissions",
    steps: [
      {
        title: "Collect the Higher Semester Admission Form",
        details: "Fill it completely and correctly.",
      },
      {
        title: "Take a printout of your latest provisional results.",
      },
      {
        title: "Get Signature from Library Authority",
      },
      {
        title: "Get Signature from Your Current HOD",
      },
      {
        title: "Pay ₹1000 at Admin Block – Counter 1",
        details: "After payment, take the printout of the payment.",
      },
      {
        title: "Submit All Documents at Counter 1",
        details:
          "Submit:\n• Filled admission form\n• Provisional marks card\n• Payment receipt\n\nThen collect the receipt from the counter.",
      },
    ],
  },
];

export async function getProceduresSetting(): Promise<ProcedureItem[]> {
  try {
    const [record] = await db
      .select()
      .from(appSettings)
      .where(eq(appSettings.key, PROCEDURES_KEY));

    if (record?.value) {
      const parsed = JSON.parse(record.value);
      if (Array.isArray(parsed)) {
        return parsed;
      }
    }
  } catch (err) {
    logger.warn({ err }, "Could not read campus_procedures from database; using default");
  }
  return DEFAULT_PROCEDURES;
}

// GET /api/settings/procedures (Public)
router.get("/settings/procedures", async (_req, res) => {
  try {
    const procedures = await getProceduresSetting();
    res.json({ procedures });
  } catch (err) {
    if (!handleDbError(err, res)) throw err;
  }
});

// GET /api/admin/settings/procedures (Admin only)
router.get("/admin/settings/procedures", requireAdmin, async (_req, res) => {
  try {
    const procedures = await getProceduresSetting();
    res.json({ procedures });
  } catch (err) {
    if (!handleDbError(err, res)) throw err;
  }
});

// PUT /api/admin/settings/procedures (Admin only)
router.put("/admin/settings/procedures", requireAdmin, async (req, res) => {
  const { procedures } = req.body ?? {};

  if (!Array.isArray(procedures)) {
    res.status(400).json({
      error: "invalid_request",
      message: "'procedures' must be an array.",
    });
    return;
  }

  const sanitized: ProcedureItem[] = procedures
    .filter((item) => item && typeof item.title === "string" && item.title.trim().length > 0)
    .map((item, idx) => ({
      id:
        typeof item.id === "string" && item.id.trim()
          ? item.id.trim().slice(0, 80)
          : `procedure-${idx + 1}-${Date.now()}`,
      title: String(item.title).trim().slice(0, 200),
      subtitle:
        typeof item.subtitle === "string" && item.subtitle.trim()
          ? item.subtitle.trim().slice(0, 400)
          : undefined,
      badge:
        typeof item.badge === "string" && item.badge.trim()
          ? item.badge.trim().slice(0, 50)
          : undefined,
      steps: Array.isArray(item.steps)
        ? item.steps
            .filter((s: unknown) => Boolean(s && typeof (s as ProcedureStep).title === "string" && (s as ProcedureStep).title.trim().length > 0))
            .map((s: ProcedureStep) => ({
              title: String(s.title).trim().slice(0, 300),
              details:
                typeof s.details === "string" && s.details.trim()
                  ? s.details.trim().slice(0, 2000)
                  : undefined,
            }))
        : [],
    }));

  const username = req.admin?.username ?? "admin";

  try {
    const [updated] = await db
      .insert(appSettings)
      .values({
        key: PROCEDURES_KEY,
        value: JSON.stringify(sanitized),
        updatedBy: username,
        updatedAt: new Date(),
      })
      .onConflictDoUpdate({
        target: appSettings.key,
        set: {
          value: JSON.stringify(sanitized),
          updatedBy: username,
          updatedAt: new Date(),
        },
      })
      .returning();

    logger.info(
      { count: sanitized.length, updatedBy: username },
      "Admin updated campus procedures.",
    );

    res.json({ procedures: JSON.parse(updated.value) });
  } catch (err) {
    if (!handleDbError(err, res)) throw err;
  }
});

export default router;
