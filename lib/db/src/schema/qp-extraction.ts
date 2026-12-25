import {
  index,
  integer,
  jsonb,
  numeric,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
} from "drizzle-orm/pg-core";
import { subjects } from "./subjects";
import { semesterQps } from "./semester-qps";

/**
 * Learned cross-scheme course code mappings (e.g., 18CS32 / 21CS32 / BCS304 -> DSA subject).
 * Every code confirmed by the admin in /admin/pyq-import is saved here so future ZIPs
 * match automatically with high confidence.
 */
export const subjectCodeAliases = pgTable(
  "subject_code_aliases",
  {
    id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
    subjectId: integer("subject_id")
      .notNull()
      .references(() => subjects.id, { onDelete: "cascade" }),
    courseCode: text("course_code").notNull(),
    scheme: text("scheme"),
    source: text("source").notNull().default("admin"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("subject_code_aliases_course_code_unique_idx").on(table.courseCode),
    index("subject_code_aliases_subject_id_idx").on(table.subjectId),
  ],
);

export interface QpSubjectSuggestion {
  subjectId: number;
  subjectName: string;
  semesterName: string;
  branchShortName: string;
  score: number;
  reason: string;
}

/**
 * Staging review queue for PDFs extracted from official SEM question paper ZIP files.
 * No paper is published to `resources` until approved by an admin.
 */
export const qpImportQueue = pgTable(
  "qp_import_queue",
  {
    id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
    sourceSemesterQpId: integer("source_semester_qp_id").references(() => semesterQps.id, {
      onDelete: "set null",
    }),
    fileName: text("file_name").notNull(),
    sha256: text("sha256").notNull(),
    detectedCode: text("detected_code"),
    detectedTitle: text("detected_title"),
    detectedSemester: text("detected_semester"),
    detectedExamSession: text("detected_exam_session"),
    suggestedSubjectId: integer("suggested_subject_id").references(() => subjects.id, {
      onDelete: "set null",
    }),
    alternativeSuggestions: jsonb("alternative_suggestions").$type<QpSubjectSuggestion[]>().notNull().default([]),
    confidence: numeric("confidence", { precision: 4, scale: 3 }).notNull().default("0.000"),
    matchReason: text("match_reason").notNull().default("Unmatched"),
    googleDriveUrl: text("google_drive_url"),
    status: text("status").notNull().default("pending"), // "pending" | "approved" | "skipped"
    publishedResourceId: integer("published_resource_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("qp_import_queue_sha256_unique_idx").on(table.sha256),
    index("qp_import_queue_status_idx").on(table.status),
    index("qp_import_queue_confidence_idx").on(table.confidence),
    index("qp_import_queue_source_qp_idx").on(table.sourceSemesterQpId),
  ],
);

export type SubjectCodeAlias = typeof subjectCodeAliases.$inferSelect;
export type QpImportQueueItem = typeof qpImportQueue.$inferSelect;
