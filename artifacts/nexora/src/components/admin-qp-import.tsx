import { useState, useMemo, useRef } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import {
  CheckCircle2,
  ExternalLink,
  FileArchive,
  Loader2,
  SkipForward,
  Sparkles,
  AlertTriangle,
  HelpCircle,
  UploadCloud,
  Filter,
} from "lucide-react";
import { customFetch } from "@workspace/api-client-react";
import { toast } from "@/hooks/use-toast";

interface SubjectSuggestion {
  subjectId: number;
  subjectName: string;
  semesterName: string;
  branchShortName: string;
  score: number;
  reason: string;
}

interface QpImportItem {
  id: number;
  sourceSemesterQpId: number | null;
  fileName: string;
  detectedCode: string | null;
  detectedTitle: string | null;
  detectedSemester: string | null;
  detectedExamSession: string | null;
  suggestedSubjectId: number | null;
  alternativeSuggestions: SubjectSuggestion[];
  confidence: string;
  matchReason: string;
  googleDriveUrl: string | null;
  status: "pending" | "approved" | "skipped";
  publishedResourceId: number | null;
  sourceDepartment?: string;
  sourceSemester?: string;
  sourceYearNum?: number | null;
  sourceSemNum?: number | null;
  sourceBranchLabel?: string;
}

interface SubjectMeta {
  id: number;
  name: string;
  semesterId: number;
  semesterName: string;
  semNum: number | null;
  yearNum: number | null;
  branchShortName: string;
  branchName: string;
}

interface BranchRow {
  id: number;
  name: string;
  shortName: string;
}

interface QpImportResponse {
  items: QpImportItem[];
  counts: {
    pending: number;
    high: number;
    medium: number;
    low: number;
    approved: number;
    skipped: number;
    missingDrive: number;
  };
  subjectsMeta: SubjectMeta[];
  branches: BranchRow[];
}

interface ZipSourceRow {
  id: number;
  title: string;
  examYear: string;
  semester: string;
  department: string;
  downloadUrl: string;
  queuedCount: number;
}

interface ScanZipResult {
  zipId: number;
  title: string;
  pdfsFound: number;
  queuedNew: number;
  skippedDuplicate: number;
  highConfidence: number;
  needsCheck: number;
  unmatched: number;
  uploadedToDrive: number;
  uploadErrors: string[];
}

type TabKey = "high" | "medium" | "low" | "approved" | "skipped";

export function AdminQpImport() {
  const queryClient = useQueryClient();
  const [activeTab, setActiveTab] = useState<TabKey>("high");
  const [yearFilter, setYearFilter] = useState<string>("all");
  const [semesterFilter, setSemesterFilter] = useState<string>("all");
  const [branchFilter, setBranchFilter] = useState<string>("all");
  const [selectedZipId, setSelectedZipId] = useState<string>("");
  const [uploadToDrive, setUploadToDrive] = useState<boolean>(true);
  const [subjectOverrides, setSubjectOverrides] = useState<Record<number, number>>({});
  const [urlOverrides, setUrlOverrides] = useState<Record<number, string>>({});
  const [scanAllState, setScanAllState] = useState<{
    running: boolean;
    current: number;
    total: number;
    currentTitle: string;
    totalQueued: number;
    totalDuplicates: number;
    failedZips: number;
  } | null>(null);
  const stopScanRef = useRef(false);

  const statusParam = activeTab === "approved" || activeTab === "skipped" ? activeTab : "pending";
  const tierParam = activeTab === "high" || activeTab === "medium" || activeTab === "low" ? activeTab : "all";

  const { data: zipSources = [] } = useQuery<ZipSourceRow[]>({
    queryKey: ["/api/admin/qp-import/zips"],
    queryFn: () => customFetch<ZipSourceRow[]>("/api/admin/qp-import/zips"),
  });

  const scanZipMutation = useMutation({
    mutationFn: ({ semesterQpId, uploadToDrive }: { semesterQpId: number; uploadToDrive: boolean }) =>
      customFetch<ScanZipResult>("/api/admin/qp-import/scan-zip", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ semesterQpId, uploadToDrive }),
      }),
    onSuccess: (res) => {
      queryClient.invalidateQueries({ queryKey: ["/api/admin/qp-import"] });
      queryClient.invalidateQueries({ queryKey: ["/api/admin/qp-import/zips"] });
      if (res.highConfidence > 0) setActiveTab("high");
      else if (res.needsCheck > 0) setActiveTab("medium");
      else setActiveTab("low");
      toast({
        title: `Scanned ${res.pdfsFound} PDF(s) from ZIP`,
        description: `Queued ${res.queuedNew} new (${res.highConfidence} high, ${res.needsCheck} check, ${res.unmatched} unmatched) • ${res.skippedDuplicate} duplicates skipped${uploadToDrive ? ` • ${res.uploadedToDrive} uploaded to Drive` : ""}${res.uploadErrors.length > 0 ? ` • Upload note: ${res.uploadErrors[0]}` : ""}.`,
      });
    },
    onError: (err: Error) => {
      toast({ title: "ZIP Scan Failed", description: err.message, variant: "destructive" });
    },
  });

  const retryUploadsMutation = useMutation({
    mutationFn: () =>
      customFetch<{ fixed: number; failed: number; errors: string[] }>(
        "/api/admin/qp-import/retry-uploads",
        { method: "POST" }
      ),
    onSuccess: (res) => {
      queryClient.invalidateQueries({ queryKey: ["/api/admin/qp-import"] });
      toast({
        title: `Uploaded ${res.fixed} missing PDF(s) to Drive`,
        description:
          res.failed > 0
            ? `${res.failed} failed${res.errors[0] ? `: ${res.errors[0]}` : ""}`
            : "All queued papers now have Drive links and are ready to approve!",
        variant: res.failed > 0 && res.fixed === 0 ? "destructive" : "default",
      });
    },
    onError: (err: Error) => {
      toast({ title: "Drive Upload Retry Failed", description: err.message, variant: "destructive" });
    },
  });

  const unscannedZips = useMemo(
    () => zipSources.filter((z) => z.queuedCount === 0),
    [zipSources]
  );

  const handleScanAll = async () => {
    const queue = unscannedZips.length > 0 ? unscannedZips : zipSources;
    if (queue.length === 0) return;

    stopScanRef.current = false;
    let totalQueued = 0;
    let totalDuplicates = 0;
    let failedZips = 0;

    setScanAllState({
      running: true,
      current: 0,
      total: queue.length,
      currentTitle: "",
      totalQueued: 0,
      totalDuplicates: 0,
      failedZips: 0,
    });

    for (let i = 0; i < queue.length; i += 1) {
      if (stopScanRef.current) break;
      const z = queue[i];
      setScanAllState({
        running: true,
        current: i + 1,
        total: queue.length,
        currentTitle: z.title,
        totalQueued,
        totalDuplicates,
        failedZips,
      });

      try {
        const res = await customFetch<ScanZipResult>("/api/admin/qp-import/scan-zip", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ semesterQpId: z.id, uploadToDrive }),
        });
        totalQueued += res.queuedNew;
        totalDuplicates += res.skippedDuplicate;
        queryClient.invalidateQueries({ queryKey: ["/api/admin/qp-import"] });
        queryClient.invalidateQueries({ queryKey: ["/api/admin/qp-import/zips"] });
      } catch {
        failedZips += 1;
      }
    }

    const stopped = stopScanRef.current;
    setScanAllState({
      running: false,
      current: queue.length,
      total: queue.length,
      currentTitle: stopped ? "Paused by admin" : "Complete",
      totalQueued,
      totalDuplicates,
      failedZips,
    });

    toast({
      title: stopped ? "Batch scan paused" : "Finished scanning all ZIPs",
      description: `Queued ${totalQueued} new PDF(s) • ${totalDuplicates} duplicate(s) skipped${failedZips > 0 ? ` • ${failedZips} ZIP(s) failed` : ""}.`,
    });
  };

  const { data, isLoading } = useQuery<QpImportResponse>({
    queryKey: ["/api/admin/qp-import", statusParam, tierParam, yearFilter, semesterFilter, branchFilter],
    queryFn: () => {
      const params = new URLSearchParams({
        status: statusParam,
        tier: tierParam,
        year: yearFilter,
        semester: semesterFilter,
        branch: branchFilter,
      });
      return customFetch<QpImportResponse>(`/api/admin/qp-import?${params.toString()}`);
    },
  });

  const subjectsMeta = data?.subjectsMeta ?? [];
  const branches = data?.branches ?? [];

  const filteredDropdownSubjects = useMemo(() => {
    return subjectsMeta.filter((s) => {
      if (yearFilter !== "all" && s.yearNum && String(s.yearNum) !== yearFilter) return false;
      if (semesterFilter !== "all" && s.semNum && String(s.semNum) !== semesterFilter) return false;
      if (branchFilter !== "all" && s.branchShortName.toUpperCase() !== branchFilter.toUpperCase()) return false;
      return true;
    });
  }, [subjectsMeta, yearFilter, semesterFilter, branchFilter]);

  const dropdownSubjects = filteredDropdownSubjects.length > 0 ? filteredDropdownSubjects : subjectsMeta;

  const approveMutation = useMutation({
    mutationFn: ({ id, subjectId, googleDriveUrl }: { id: number; subjectId?: number; googleDriveUrl?: string }) =>
      customFetch<{ commonBranchesLinked: number }>(`/api/admin/qp-import/${id}/approve`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ subjectId, googleDriveUrl }),
      }),
    onSuccess: (res) => {
      queryClient.invalidateQueries({ queryKey: ["/api/admin/qp-import"] });
      queryClient.invalidateQueries({ queryKey: ["/api/resources"] });
      toast({
        title: "PYQ Published",
        description:
          res.commonBranchesLinked > 0
            ? `Published cleanly and auto-linked to ${res.commonBranchesLinked} common branch(es).`
            : "Published cleanly to the selected subject.",
      });
    },
    onError: (err: Error) => {
      toast({ title: "Approval Failed", description: err.message, variant: "destructive" });
    },
  });

  const bulkApproveMutation = useMutation({
    mutationFn: (ids: number[]) =>
      customFetch<{ approvedCount: number; failed: Array<{ id: number; message: string }> }>(
        "/api/admin/qp-import/bulk-approve",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ ids }),
        }
      ),
    onSuccess: (res) => {
      queryClient.invalidateQueries({ queryKey: ["/api/admin/qp-import"] });
      queryClient.invalidateQueries({ queryKey: ["/api/resources"] });
      toast({
        title: `Approved ${res.approvedCount} paper(s)`,
        description: res.failed.length > 0 ? `${res.failed.length} item(s) need manual review.` : "All selected papers are now live.",
      });
    },
    onError: (err: Error) => {
      toast({ title: "Bulk Approve Failed", description: err.message, variant: "destructive" });
    },
  });

  const skipMutation = useMutation({
    mutationFn: (id: number) =>
      customFetch(`/api/admin/qp-import/${id}/skip`, { method: "POST" }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/admin/qp-import"] });
    },
  });

  const items = data?.items ?? [];
  const counts = data?.counts ?? {
    pending: 0,
    high: 0,
    medium: 0,
    low: 0,
    approved: 0,
    skipped: 0,
    missingDrive: 0,
  };

  const tabs: Array<{ key: TabKey; label: string; count: number }> = [
    { key: "high", label: "High Confidence", count: counts.high },
    { key: "medium", label: "Needs Check", count: counts.medium },
    { key: "low", label: "Unmatched", count: counts.low },
    { key: "approved", label: "Approved", count: counts.approved },
    { key: "skipped", label: "Skipped", count: counts.skipped },
  ];

  const bulkEligibleIds =
    activeTab === "high"
      ? items.filter((item) => item.suggestedSubjectId && (urlOverrides[item.id] ?? item.googleDriveUrl)).map((item) => item.id)
      : [];

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4 rounded-2xl border border-[hsl(var(--border))] bg-[hsl(var(--card))] p-5">
        <div className="flex items-center gap-3">
          <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-[hsl(var(--primary)/.12)] text-[hsl(var(--primary))]">
            <FileArchive size={20} />
          </div>
          <div>
            <h2 className="display-font text-xl font-bold">PYQ ZIP Import Review Queue</h2>
            <p className="text-xs text-[hsl(var(--muted-foreground))]">
              Review extracted semester papers before publishing. Scheme codes are omitted from titles, and common subjects are auto-linked across branches.
            </p>
          </div>
        </div>

        {activeTab === "high" && bulkEligibleIds.length > 0 && (
          <button
            type="button"
            disabled={bulkApproveMutation.isPending}
            onClick={() => bulkApproveMutation.mutate(bulkEligibleIds)}
            className="focus-ring inline-flex items-center gap-2 rounded-xl bg-[hsl(var(--primary))] px-4 py-2 text-xs font-bold text-[hsl(var(--primary-foreground))] shadow-xs hover:opacity-90 disabled:opacity-50 cursor-pointer"
          >
            {bulkApproveMutation.isPending ? (
              <Loader2 size={14} className="animate-spin" />
            ) : (
              <Sparkles size={14} />
            )}
            Approve All Ready ({bulkEligibleIds.length})
          </button>
        )}
      </div>

      {/* Warning banner when earlier scans had missing Google Drive URLs */}
      {counts.missingDrive > 0 && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-amber-500/30 bg-amber-500/10 p-4 text-xs">
          <div className="flex items-center gap-2.5 text-amber-900 dark:text-amber-200">
            <AlertTriangle size={16} className="shrink-0" />
            <span>
              <strong>{counts.missingDrive} queued paper(s)</strong> are missing their Google Drive link — that&apos;s why the <strong>Approve</strong> button is disabled for them. Click the button to upload them to Google Drive now.
            </span>
          </div>
          <button
            type="button"
            disabled={retryUploadsMutation.isPending || Boolean(scanAllState?.running)}
            onClick={() => retryUploadsMutation.mutate()}
            className="focus-ring inline-flex shrink-0 items-center gap-1.5 rounded-xl bg-amber-600 px-3.5 py-2 text-xs font-bold text-white hover:bg-amber-700 disabled:opacity-50 cursor-pointer"
            data-testid="button-retry-drive-uploads"
          >
            {retryUploadsMutation.isPending ? (
              <Loader2 size={14} className="animate-spin" />
            ) : (
              <UploadCloud size={14} />
            )}
            {retryUploadsMutation.isPending ? "Uploading..." : `Upload Missing PDFs (${counts.missingDrive})`}
          </button>
        </div>
      )}

      {/* One-Click Server ZIP Scanner */}
      <div className="rounded-2xl border border-[hsl(var(--border))] bg-[hsl(var(--card))] p-4 sm:p-5">
        <div className="flex flex-col gap-3 lg:flex-row lg:items-end">
          <div className="flex-1">
            <label className="mb-1.5 block text-xs font-bold text-[hsl(var(--foreground))]">
              Select Official SEM ZIP to Extract &amp; Match
            </label>
            <select
              value={selectedZipId}
              onChange={(e) => setSelectedZipId(e.target.value)}
              className="input-style h-10 w-full text-xs"
              data-testid="select-qp-import-zip"
            >
              <option value="">Choose a ZIP archive...</option>
              {zipSources.map((z) => (
                <option key={z.id} value={String(z.id)}>
                  {z.title} ({z.examYear} · {z.semester} · {z.department})
                  {z.queuedCount > 0 ? ` — ${z.queuedCount} queued` : ""}
                </option>
              ))}
            </select>
          </div>

          <label className="inline-flex h-10 cursor-pointer items-center gap-2 rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--background)/.6)] px-3 text-xs font-semibold text-[hsl(var(--foreground))]">
            <input
              type="checkbox"
              checked={uploadToDrive}
              onChange={(e) => setUploadToDrive(e.target.checked)}
              className="h-3.5 w-3.5 accent-[hsl(var(--primary))]"
            />
            Upload PDFs to Google Drive
          </label>

          <button
            type="button"
            disabled={!selectedZipId || scanZipMutation.isPending || Boolean(scanAllState?.running)}
            onClick={() =>
              scanZipMutation.mutate({
                semesterQpId: Number(selectedZipId),
                uploadToDrive,
              })
            }
            className="focus-ring inline-flex h-10 shrink-0 items-center justify-center gap-2 rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--card))] px-4 text-xs font-bold text-[hsl(var(--foreground))] hover:bg-[hsl(var(--muted))] disabled:opacity-50 cursor-pointer"
            data-testid="button-scan-qp-zip"
          >
            {scanZipMutation.isPending ? (
              <>
                <Loader2 size={14} className="animate-spin" />
                Scanning...
              </>
            ) : (
              <>
                <FileArchive size={14} />
                Scan Selected
              </>
            )}
          </button>

          {scanAllState?.running ? (
            <button
              type="button"
              onClick={() => {
                stopScanRef.current = true;
              }}
              className="focus-ring inline-flex h-10 shrink-0 items-center justify-center gap-2 rounded-xl bg-red-600 px-4 text-xs font-bold text-white hover:bg-red-700 cursor-pointer"
              data-testid="button-stop-scan-all"
            >
              Stop
            </button>
          ) : (
            <button
              type="button"
              disabled={zipSources.length === 0 || scanZipMutation.isPending}
              onClick={() => {
                void handleScanAll();
              }}
              className="focus-ring inline-flex h-10 shrink-0 items-center justify-center gap-2 rounded-xl bg-[hsl(var(--primary))] px-4 text-xs font-bold text-[hsl(var(--primary-foreground))] shadow-xs hover:opacity-90 disabled:opacity-50 cursor-pointer"
              data-testid="button-scan-all-qp-zips"
            >
              <Sparkles size={14} />
              Scan All ({unscannedZips.length > 0 ? unscannedZips.length : zipSources.length})
            </button>
          )}
        </div>

        {scanAllState && (
          <div className="mt-3 rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--background)/.6)] p-3 text-xs">
            <div className="flex flex-wrap items-center justify-between gap-2 font-semibold">
              <span>
                {scanAllState.running ? (
                  <>
                    <Loader2 size={12} className="mr-1.5 inline animate-spin" />
                    Scanning {scanAllState.current}/{scanAllState.total}: {scanAllState.currentTitle}
                  </>
                ) : (
                  <>
                    {scanAllState.currentTitle}: {scanAllState.totalQueued} new PDF(s) queued
                    {scanAllState.totalDuplicates > 0 ? `, ${scanAllState.totalDuplicates} duplicates skipped` : ""}
                    {scanAllState.failedZips > 0 ? `, ${scanAllState.failedZips} ZIP(s) failed` : ""}
                  </>
                )}
              </span>
              <span className="text-[hsl(var(--muted-foreground))]">
                {Math.round((scanAllState.current / Math.max(1, scanAllState.total)) * 100)}%
              </span>
            </div>
            <div className="mt-2 h-2 w-full overflow-hidden rounded-full bg-[hsl(var(--muted))]">
              <div
                className="h-full rounded-full bg-[hsl(var(--primary))] transition-all duration-300"
                style={{
                  width: `${Math.round((scanAllState.current / Math.max(1, scanAllState.total)) * 100)}%`,
                }}
              />
            </div>
          </div>
        )}
      </div>

      {/* Year / Semester / Branch Filters */}
      <div className="flex flex-wrap items-center gap-2 rounded-2xl border border-[hsl(var(--border))] bg-[hsl(var(--card)/.7)] p-3">
        <span className="inline-flex items-center gap-1.5 px-2 text-xs font-bold text-[hsl(var(--muted-foreground))]">
          <Filter size={13} /> Filter:
        </span>
        <select
          value={yearFilter}
          onChange={(e) => setYearFilter(e.target.value)}
          className="input-style h-9 text-xs font-semibold"
          data-testid="filter-qp-year"
        >
          <option value="all">All Years</option>
          <option value="1">1st Year</option>
          <option value="2">2nd Year</option>
          <option value="3">3rd Year</option>
          <option value="4">4th Year</option>
        </select>

        <select
          value={semesterFilter}
          onChange={(e) => setSemesterFilter(e.target.value)}
          className="input-style h-9 text-xs font-semibold"
          data-testid="filter-qp-semester"
        >
          <option value="all">All Semesters</option>
          {[1, 2, 3, 4, 5, 6, 7, 8].map((n) => (
            <option key={n} value={String(n)}>
              {n}
              {n === 1 ? "st" : n === 2 ? "nd" : n === 3 ? "rd" : "th"} Semester
            </option>
          ))}
        </select>

        <select
          value={branchFilter}
          onChange={(e) => setBranchFilter(e.target.value)}
          className="input-style h-9 text-xs font-semibold"
          data-testid="filter-qp-branch"
        >
          <option value="all">All Branches</option>
          {branches.map((b) => (
            <option key={b.id} value={b.shortName}>
              {b.shortName} — {b.name}
            </option>
          ))}
        </select>

        {(yearFilter !== "all" || semesterFilter !== "all" || branchFilter !== "all") && (
          <button
            type="button"
            onClick={() => {
              setYearFilter("all");
              setSemesterFilter("all");
              setBranchFilter("all");
            }}
            className="focus-ring rounded-lg px-2.5 py-1.5 text-xs font-bold text-[hsl(var(--primary))] hover:bg-[hsl(var(--muted))] cursor-pointer"
          >
            Clear Filters
          </button>
        )}
      </div>

      <div className="flex flex-wrap gap-2">
        {tabs.map((tab) => (
          <button
            key={tab.key}
            type="button"
            onClick={() => setActiveTab(tab.key)}
            className={`focus-ring inline-flex items-center gap-2 rounded-xl border px-3.5 py-2 text-xs font-bold transition-colors cursor-pointer ${
              activeTab === tab.key
                ? "border-[hsl(var(--primary))] bg-[hsl(var(--primary))] text-[hsl(var(--primary-foreground))]"
                : "border-[hsl(var(--border))] bg-[hsl(var(--card))] text-[hsl(var(--muted-foreground))] hover:text-[hsl(var(--foreground))]"
            }`}
          >
            <span>{tab.label}</span>
            <span className="rounded-full bg-black/10 px-2 py-0.5 text-[10px]">{tab.count}</span>
          </button>
        ))}
      </div>

      {isLoading ? (
        <div className="flex h-40 items-center justify-center rounded-2xl border border-[hsl(var(--border))] bg-[hsl(var(--card))]">
          <Loader2 className="h-6 w-6 animate-spin text-[hsl(var(--muted-foreground))]" />
        </div>
      ) : items.length === 0 ? (
        <div className="rounded-2xl border border-dashed border-[hsl(var(--border))] bg-[hsl(var(--card)/.5)] p-10 text-center">
          <FileArchive size={28} className="mx-auto text-[hsl(var(--muted-foreground))]" />
          <p className="mt-3 text-sm font-bold text-[hsl(var(--foreground))]">No papers match these filters</p>
          <p className="mt-1 text-xs text-[hsl(var(--muted-foreground))]">
            Try clearing your Year / Semester / Branch filters or scan a ZIP above.
          </p>
        </div>
      ) : (
        <div className="space-y-3">
          {items.map((item) => {
            const conf = Number(item.confidence || 0);
            const selectedSubjectId = subjectOverrides[item.id] ?? item.suggestedSubjectId ?? "";
            const driveUrlValue = urlOverrides[item.id] ?? item.googleDriveUrl ?? "";
            const missingReason = !selectedSubjectId
              ? "Select a target subject"
              : !driveUrlValue
              ? "Missing Google Drive URL"
              : null;
            const badgeColor =
              conf >= 0.9
                ? "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300"
                : conf >= 0.65
                ? "bg-amber-500/15 text-amber-700 dark:text-amber-300"
                : "bg-red-500/15 text-red-700 dark:text-red-300";

            return (
              <div
                key={item.id}
                className="rounded-2xl border border-[hsl(var(--border))] bg-[hsl(var(--card))] p-4 space-y-3"
              >
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <p className="text-sm font-bold text-[hsl(var(--foreground))] truncate">
                        {item.detectedTitle || item.fileName}
                      </p>
                      <span className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10px] font-bold ${badgeColor}`}>
                        {conf >= 0.9 ? (
                          <CheckCircle2 size={11} />
                        ) : conf >= 0.65 ? (
                          <AlertTriangle size={11} />
                        ) : (
                          <HelpCircle size={11} />
                        )}
                        {Math.round(conf * 100)}% Match
                      </span>
                      {item.sourceYearNum && (
                        <span className="rounded-full bg-[hsl(var(--muted))] px-2 py-0.5 text-[10px] font-bold text-[hsl(var(--muted-foreground))]">
                          Year {item.sourceYearNum}
                        </span>
                      )}
                      {item.sourceSemNum && (
                        <span className="rounded-full bg-[hsl(var(--muted))] px-2 py-0.5 text-[10px] font-bold text-[hsl(var(--muted-foreground))]">
                          Sem {item.sourceSemNum}
                        </span>
                      )}
                      {item.sourceBranchLabel && (
                        <span className="rounded-full bg-[hsl(var(--primary)/.1)] px-2 py-0.5 text-[10px] font-bold text-[hsl(var(--primary))]">
                          {item.sourceBranchLabel}
                        </span>
                      )}
                    </div>
                    <p className="mt-1 text-[11px] text-[hsl(var(--muted-foreground))]">
                      File: <span className="font-mono">{item.fileName}</span>
                      {item.detectedExamSession ? ` • Session: ${item.detectedExamSession}` : ""}
                      {item.matchReason ? ` • ${item.matchReason}` : ""}
                    </p>
                  </div>

                  {driveUrlValue && (
                    <a
                      href={driveUrlValue}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="focus-ring inline-flex shrink-0 items-center gap-1 rounded-lg border border-[hsl(var(--border))] px-2.5 py-1.5 text-[11px] font-bold hover:bg-[hsl(var(--muted))]"
                    >
                      <ExternalLink size={12} /> Preview PDF
                    </a>
                  )}
                </div>

                {item.status === "pending" && (
                  <div className="space-y-1.5">
                    <div className="grid gap-2 sm:grid-cols-12 sm:items-end">
                      <div className="sm:col-span-5">
                        <label className="mb-1 block text-[10px] font-bold text-[hsl(var(--muted-foreground))]">
                          Target Subject
                        </label>
                        <select
                          value={selectedSubjectId}
                          onChange={(e) =>
                            setSubjectOverrides((prev) => ({
                              ...prev,
                              [item.id]: Number(e.target.value),
                            }))
                          }
                          className="input-style h-9 w-full text-xs"
                        >
                          <option value="">Select subject...</option>
                          {dropdownSubjects.map((s) => (
                            <option key={s.id} value={s.id}>
                              {s.name}
                              {s.branchShortName || s.semNum
                                ? ` (${[s.branchShortName, s.semNum ? `Sem ${s.semNum}` : ""].filter(Boolean).join(" · ")})`
                                : ""}
                            </option>
                          ))}
                        </select>
                      </div>

                      <div className="sm:col-span-4">
                        <label className="mb-1 block text-[10px] font-bold text-[hsl(var(--muted-foreground))]">
                          Google Drive URL
                        </label>
                        <input
                          type="url"
                          value={driveUrlValue}
                          onChange={(e) =>
                            setUrlOverrides((prev) => ({
                              ...prev,
                              [item.id]: e.target.value,
                            }))
                          }
                          placeholder="Paste link or click Upload Missing PDFs"
                          className="input-style h-9 w-full text-xs"
                        />
                      </div>

                      <div className="flex items-center gap-2 sm:col-span-3 sm:justify-end">
                        <button
                          type="button"
                          disabled={Boolean(missingReason) || approveMutation.isPending}
                          title={missingReason || "Approve and publish this PYQ"}
                          onClick={() =>
                            approveMutation.mutate({
                              id: item.id,
                              subjectId: Number(selectedSubjectId),
                              googleDriveUrl: driveUrlValue,
                            })
                          }
                          className="focus-ring inline-flex h-9 items-center gap-1.5 rounded-xl bg-emerald-600 px-3 text-xs font-bold text-white hover:bg-emerald-700 disabled:opacity-50 cursor-pointer"
                        >
                          <CheckCircle2 size={13} /> Approve
                        </button>
                        <button
                          type="button"
                          disabled={skipMutation.isPending}
                          onClick={() => skipMutation.mutate(item.id)}
                          className="focus-ring inline-flex h-9 items-center gap-1 rounded-xl border border-[hsl(var(--border))] px-2.5 text-xs font-semibold text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--muted))] cursor-pointer"
                          title="Skip this paper"
                        >
                          <SkipForward size={13} />
                        </button>
                      </div>
                    </div>
                    {missingReason && (
                      <p className="text-[11px] font-semibold text-amber-600 dark:text-amber-400">
                        {missingReason} to enable Approve.
                      </p>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
