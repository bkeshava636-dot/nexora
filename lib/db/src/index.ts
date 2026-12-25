import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import * as schema from "./schema";

const { Pool } = pg;

const connectionString = process.env.DATABASE_URL || "postgres://postgres:postgres@localhost:5432/nexora";

export const pool = new Pool({ connectionString });
export const db = drizzle(pool, { schema });

export async function ensureTables(): Promise<void> {
  if (!process.env.DATABASE_URL) {
    console.warn("DATABASE_URL is not set. Skipping ensureTables in local environment.");
    return;
  }
  let client;
  try {
    client = await pool.connect();
  } catch (connErr) {
    console.warn("Could not connect to database in ensureTables:", (connErr as Error).message);
    return;
  }
  try {
    const ddlQueries = [
      `CREATE TABLE IF NOT EXISTS "reports" (
        "id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
        "resource_id" integer NOT NULL REFERENCES "resources"("id") ON DELETE CASCADE,
        "reason" text NOT NULL,
        "explanation" text,
        "status" text NOT NULL DEFAULT 'pending',
        "created_at" timestamp with time zone NOT NULL DEFAULT now(),
        "resolved_at" timestamp with time zone,
        "resolved_by" text
      );`,
      `CREATE INDEX IF NOT EXISTS "reports_status_idx" ON "reports" ("status");`,
      `CREATE INDEX IF NOT EXISTS "reports_resource_id_idx" ON "reports" ("resource_id");`,
      `CREATE INDEX IF NOT EXISTS "reports_created_at_idx" ON "reports" ("created_at");`,
      `CREATE TABLE IF NOT EXISTS "curriculum_templates" (
        "id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
        "branch_id" integer NOT NULL REFERENCES "branches"("id") ON DELETE CASCADE,
        "year_id" integer NOT NULL REFERENCES "years"("id") ON DELETE CASCADE,
        "semester_id" integer NOT NULL REFERENCES "semesters"("id") ON DELETE CASCADE,
        "name" text NOT NULL DEFAULT '',
        "created_at" timestamp with time zone NOT NULL DEFAULT now(),
        "updated_at" timestamp with time zone NOT NULL DEFAULT now()
      );`,
      `CREATE INDEX IF NOT EXISTS "curriculum_templates_semester_id_idx" ON "curriculum_templates" ("semester_id");`,
      `CREATE TABLE IF NOT EXISTS "curriculum_template_subjects" (
        "id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
        "template_id" integer NOT NULL REFERENCES "curriculum_templates"("id") ON DELETE CASCADE,
        "name" text NOT NULL,
        "code" text NOT NULL DEFAULT '',
        "description" text NOT NULL DEFAULT '',
        "display_order" integer NOT NULL DEFAULT 0,
        "created_at" timestamp with time zone NOT NULL DEFAULT now(),
        "updated_at" timestamp with time zone NOT NULL DEFAULT now()
      );`,
      `CREATE INDEX IF NOT EXISTS "curriculum_template_subjects_template_id_idx" ON "curriculum_template_subjects" ("template_id");`,
      `CREATE TABLE IF NOT EXISTS "app_settings" (
        "key" text PRIMARY KEY,
        "value" text NOT NULL,
        "updated_by" text,
        "updated_at" timestamp with time zone NOT NULL DEFAULT now()
      );`,
      `CREATE TABLE IF NOT EXISTS "semester_qps" (
        "id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
        "exam_year" text NOT NULL,
        "semester" text NOT NULL,
        "department" text NOT NULL,
        "title" text NOT NULL DEFAULT '',
        "download_url" text NOT NULL,
        "resource_type" text NOT NULL DEFAULT 'zip',
        "is_published" boolean NOT NULL DEFAULT true,
        "display_order" integer NOT NULL DEFAULT 0,
        "created_at" timestamp with time zone NOT NULL DEFAULT now(),
        "updated_at" timestamp with time zone NOT NULL DEFAULT now()
      );`,
      `ALTER TABLE "semester_qps" ADD COLUMN IF NOT EXISTS "resource_type" text NOT NULL DEFAULT 'zip';`,
      `ALTER TABLE "semester_qps" ADD COLUMN IF NOT EXISTS "display_order" integer NOT NULL DEFAULT 0;`,
      `CREATE INDEX IF NOT EXISTS "semester_qps_exam_year_idx" ON "semester_qps" ("exam_year");`,
      `CREATE INDEX IF NOT EXISTS "semester_qps_semester_idx" ON "semester_qps" ("semester");`,
      `CREATE INDEX IF NOT EXISTS "semester_qps_department_idx" ON "semester_qps" ("department");`,
      `CREATE INDEX IF NOT EXISTS "semester_qps_resource_type_idx" ON "semester_qps" ("resource_type");`,
      `CREATE INDEX IF NOT EXISTS "semester_qps_is_published_idx" ON "semester_qps" ("is_published");`,
      `CREATE INDEX IF NOT EXISTS "semester_qps_created_at_idx" ON "semester_qps" ("created_at");`,
      `CREATE TABLE IF NOT EXISTS "ia_papers" (
        "id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
        "academic_year" text NOT NULL,
        "semester" text NOT NULL,
        "department" text NOT NULL,
        "ia_type" text NOT NULL DEFAULT 'IA-1',
        "title" text NOT NULL DEFAULT '',
        "google_drive_url" text NOT NULL,
        "is_published" boolean NOT NULL DEFAULT true,
        "display_order" integer NOT NULL DEFAULT 0,
        "created_at" timestamp with time zone NOT NULL DEFAULT now(),
        "updated_at" timestamp with time zone NOT NULL DEFAULT now()
      );`,
      `ALTER TABLE "ia_papers" ADD COLUMN IF NOT EXISTS "display_order" integer NOT NULL DEFAULT 0;`,
      `CREATE INDEX IF NOT EXISTS "ia_papers_academic_year_idx" ON "ia_papers" ("academic_year");`,
      `CREATE INDEX IF NOT EXISTS "ia_papers_semester_idx" ON "ia_papers" ("semester");`,
      `CREATE INDEX IF NOT EXISTS "ia_papers_department_idx" ON "ia_papers" ("department");`,
      `CREATE INDEX IF NOT EXISTS "ia_papers_ia_type_idx" ON "ia_papers" ("ia_type");`,
      `CREATE INDEX IF NOT EXISTS "ia_papers_is_published_idx" ON "ia_papers" ("is_published");`,
      `CREATE INDEX IF NOT EXISTS "ia_papers_created_at_idx" ON "ia_papers" ("created_at");`,
      `CREATE TABLE IF NOT EXISTS "semester_qp_departments" (
        "id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
        "name" text NOT NULL UNIQUE,
        "is_active" boolean NOT NULL DEFAULT true,
        "created_at" timestamp with time zone NOT NULL DEFAULT now()
      );`,
      `CREATE TABLE IF NOT EXISTS "ia_departments" (
        "id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
        "name" text NOT NULL UNIQUE,
        "is_active" boolean NOT NULL DEFAULT true,
        "created_at" timestamp with time zone NOT NULL DEFAULT now()
      );`,
      `ALTER TABLE "submissions" ADD COLUMN IF NOT EXISTS "ia_academic_year" text;`,
      `ALTER TABLE "submissions" ADD COLUMN IF NOT EXISTS "ia_semester" text;`,
      `ALTER TABLE "submissions" ADD COLUMN IF NOT EXISTS "ia_department" text;`,
      `ALTER TABLE "submissions" ADD COLUMN IF NOT EXISTS "ia_type" text;`,
      `ALTER TABLE "submissions" ALTER COLUMN "student_name" DROP NOT NULL;`,
      `ALTER TABLE "submissions" ALTER COLUMN "student_email" DROP NOT NULL;`,
      `ALTER TABLE "resources" ADD COLUMN IF NOT EXISTS "contributor_name" text;`,
      `ALTER TABLE "ia_papers" ADD COLUMN IF NOT EXISTS "contributor_name" text;`,
      `ALTER TYPE "resource_type" ADD VALUE IF NOT EXISTS 'Internal Assessment';`,
      `CREATE TABLE IF NOT EXISTS "feedback" (
        "id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
        "category" text NOT NULL DEFAULT 'improvement',
        "message" text NOT NULL,
        "name" text,
        "email" text,
        "page_url" text,
        "status" text NOT NULL DEFAULT 'pending',
        "admin_notes" text,
        "created_at" timestamp with time zone NOT NULL DEFAULT now()
      );`,
      `CREATE INDEX IF NOT EXISTS "feedback_status_idx" ON "feedback" ("status");`,
      `CREATE INDEX IF NOT EXISTS "feedback_category_idx" ON "feedback" ("category");`,
      `CREATE INDEX IF NOT EXISTS "feedback_created_at_idx" ON "feedback" ("created_at");`,
      `CREATE TABLE IF NOT EXISTS "important_links" (
        "id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
        "title" text NOT NULL,
        "description" text,
        "url" text NOT NULL,
        "category" text NOT NULL DEFAULT 'Other',
        "icon" text,
        "display_order" integer NOT NULL DEFAULT 0,
        "is_active" boolean NOT NULL DEFAULT true,
        "created_at" timestamp with time zone NOT NULL DEFAULT now(),
        "updated_at" timestamp with time zone NOT NULL DEFAULT now()
      );`,
      `CREATE INDEX IF NOT EXISTS "important_links_category_idx" ON "important_links" ("category");`,
      `CREATE INDEX IF NOT EXISTS "important_links_is_active_idx" ON "important_links" ("is_active");`,
      `CREATE INDEX IF NOT EXISTS "important_links_display_order_idx" ON "important_links" ("display_order");`,
      `CREATE INDEX IF NOT EXISTS "important_links_created_at_idx" ON "important_links" ("created_at");`,
      `CREATE TABLE IF NOT EXISTS "resource_subjects" (
        "id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
        "resource_id" integer NOT NULL REFERENCES "resources"("id") ON DELETE CASCADE,
        "subject_id" integer NOT NULL REFERENCES "subjects"("id") ON DELETE CASCADE,
        "created_at" timestamp with time zone NOT NULL DEFAULT now()
      );`,
      `CREATE UNIQUE INDEX IF NOT EXISTS "resource_subjects_resource_subject_unique_idx" ON "resource_subjects" ("resource_id", "subject_id");`,
      `CREATE INDEX IF NOT EXISTS "resource_subjects_resource_id_idx" ON "resource_subjects" ("resource_id");`,
      `CREATE INDEX IF NOT EXISTS "resource_subjects_subject_id_idx" ON "resource_subjects" ("subject_id");`,
      `INSERT INTO "resource_subjects" ("resource_id", "subject_id", "created_at")
       SELECT "id", "subject_id", "created_at" FROM "resources"
       WHERE "subject_id" IS NOT NULL
         AND NOT EXISTS (SELECT 1 FROM "resource_subjects")
       ON CONFLICT ("resource_id", "subject_id") DO NOTHING;`,
      `CREATE TABLE IF NOT EXISTS "site_visits" (
        "id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
        "visitor_id" text,
        "session_id" text,
        "path" text NOT NULL DEFAULT '/',
        "device_type" text NOT NULL DEFAULT 'desktop',
        "referrer" text,
        "ip_hash" text,
        "user_agent" text,
        "created_at" timestamp with time zone NOT NULL DEFAULT now()
      );`,
      `CREATE INDEX IF NOT EXISTS "site_visits_created_at_idx" ON "site_visits" ("created_at");`,
      `CREATE INDEX IF NOT EXISTS "site_visits_path_idx" ON "site_visits" ("path");`,
      `CREATE INDEX IF NOT EXISTS "site_visits_visitor_id_idx" ON "site_visits" ("visitor_id");`,
      `CREATE INDEX IF NOT EXISTS "site_visits_device_type_idx" ON "site_visits" ("device_type");`,
      `ALTER TABLE "site_visits" ADD COLUMN IF NOT EXISTS "branch" text;`,
      `ALTER TABLE "site_visits" ADD COLUMN IF NOT EXISTS "academic_year" text;`,
      `ALTER TABLE "site_visits" ADD COLUMN IF NOT EXISTS "semester" text;`,
      `CREATE INDEX IF NOT EXISTS "site_visits_branch_idx" ON "site_visits" ("branch");`,
      `CREATE INDEX IF NOT EXISTS "site_visits_academic_year_idx" ON "site_visits" ("academic_year");`,
      `CREATE INDEX IF NOT EXISTS "site_visits_semester_idx" ON "site_visits" ("semester");`,
      `ALTER TABLE "submissions" ADD COLUMN IF NOT EXISTS "ia_year" text;`,
      `ALTER TABLE "ia_papers" ADD COLUMN IF NOT EXISTS "exam_year" text;`,
      `CREATE INDEX IF NOT EXISTS "ia_papers_exam_year_idx" ON "ia_papers" ("exam_year");`,
      `CREATE TABLE IF NOT EXISTS "marketplace_items" (
        "id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
        "title" text NOT NULL,
        "description" text NOT NULL,
        "category" text NOT NULL DEFAULT 'Textbooks',
        "price" integer NOT NULL DEFAULT 0,
        "condition" text NOT NULL DEFAULT 'Good',
        "seller_name" text NOT NULL,
        "seller_contact" text NOT NULL,
        "seller_email" text,
        "campus_location" text NOT NULL DEFAULT 'Campus Library',
        "branch" text,
        "semester" text,
        "image_url" text,
        "status" text NOT NULL DEFAULT 'active',
        "created_at" timestamp with time zone NOT NULL DEFAULT now(),
        "updated_at" timestamp with time zone NOT NULL DEFAULT now()
      );`,
      `CREATE INDEX IF NOT EXISTS "marketplace_items_category_idx" ON "marketplace_items" ("category");`,
      `CREATE INDEX IF NOT EXISTS "marketplace_items_status_idx" ON "marketplace_items" ("status");`,
      `CREATE INDEX IF NOT EXISTS "marketplace_items_branch_idx" ON "marketplace_items" ("branch");`,
      `CREATE INDEX IF NOT EXISTS "marketplace_items_created_at_idx" ON "marketplace_items" ("created_at");`,
      `ALTER TABLE "marketplace_items" ADD COLUMN IF NOT EXISTS "seller_instagram" text;`,
      `CREATE TABLE IF NOT EXISTS "subject_code_aliases" (
        "id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
        "subject_id" integer NOT NULL REFERENCES "subjects"("id") ON DELETE CASCADE,
        "course_code" text NOT NULL UNIQUE,
        "scheme" text,
        "source" text NOT NULL DEFAULT 'admin',
        "created_at" timestamp with time zone NOT NULL DEFAULT now()
      );`,
      `CREATE INDEX IF NOT EXISTS "subject_code_aliases_subject_id_idx" ON "subject_code_aliases" ("subject_id");`,
      `ALTER TABLE "subject_code_aliases" ENABLE ROW LEVEL SECURITY;`,
      `CREATE TABLE IF NOT EXISTS "qp_import_queue" (
        "id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
        "source_semester_qp_id" integer REFERENCES "semester_qps"("id") ON DELETE SET NULL,
        "file_name" text NOT NULL,
        "sha256" text NOT NULL UNIQUE,
        "detected_code" text,
        "detected_title" text,
        "detected_semester" text,
        "detected_exam_session" text,
        "suggested_subject_id" integer REFERENCES "subjects"("id") ON DELETE SET NULL,
        "alternative_suggestions" jsonb NOT NULL DEFAULT '[]'::jsonb,
        "confidence" numeric(4,3) NOT NULL DEFAULT 0.000,
        "match_reason" text NOT NULL DEFAULT 'Unmatched',
        "google_drive_url" text,
        "status" text NOT NULL DEFAULT 'pending',
        "published_resource_id" integer,
        "created_at" timestamp with time zone NOT NULL DEFAULT now(),
        "updated_at" timestamp with time zone NOT NULL DEFAULT now()
      );`,
      `CREATE INDEX IF NOT EXISTS "qp_import_queue_status_idx" ON "qp_import_queue" ("status");`,
      `CREATE INDEX IF NOT EXISTS "qp_import_queue_confidence_idx" ON "qp_import_queue" ("confidence");`,
      `CREATE INDEX IF NOT EXISTS "qp_import_queue_source_qp_idx" ON "qp_import_queue" ("source_semester_qp_id");`,
      `ALTER TABLE "qp_import_queue" ENABLE ROW LEVEL SECURITY;`
    ];

    for (const q of ddlQueries) {
      try {
        await client.query(q);
      } catch (err) {
        console.warn("DB migration statement note:", (err as Error).message);
      }
    }
  } catch (err) {
    console.error("Warning: could not connect to ensure database tables:", err);
  } finally {
    client.release();
  }
}

export * from "./schema";
