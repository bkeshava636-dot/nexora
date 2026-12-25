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
  };
}

interface SubjectRow {
  id: number;
  name: string;
  semesterId: number;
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
        description: `Queued ${res.queuedNew} new (${res.highConfidence} high, ${res.needsCheck} check, ${res.unmatched} unmatched) • ${res.skippedDuplicate} duplicates skipped${uploadToDrive ? ` • ${res.uploadedToDrive} uploaded to Drive` : ""}.`,
      });
    },
    onError: (err: Error) => {
      toast({ title: "ZIP Scan Failed", description: err.message, variant: "destructive" });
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
    queryKey: ["/api/admin/qp-import", statusParam, tierParam],
    queryFn: () =>
      customFetch<QpImportResponse>(
        `/api/admin/qp-import?status=${encodeURIComponent(statusParam)}&tier=${encodeURIComponent(tierParam)}`
      ),
  });

  const { data: subjects = [] } = useQuery<SubjectRow[]>({
    queryKey: ["/api/subjects"],
    queryFn: () => customFetch<SubjectRow[]>("/api/subjects"),
  });

  const sortedSubjects = useMemo(
    () => [...subjects].sort((a, b) => a.name.localeCompare(b.name)),
    [subjects]
  );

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
  const counts = data?.counts ?? { pending: 0, high: 0, medium: 0, low: 0, approved: 0, skipped: 0 };

  const tabs: Array<{ key: TabKey; label: string; count: number }> = [
    { key: "high", label: "High Confidence", count: counts.high },
    { key: "medium", label: "Needs Check", count: counts.medium },
    { key: "low", label: "Unmatched", count: counts.low },
    { key: "approved", label: "Approved", count: counts.approved },
    { key: "skipped", label: "Skipped", count: counts.skipped },
  ];

  const bulkEligibleIds =
    activeTab === "high"
      ? items.filter((item) => item.suggestedSubjectId && item.googleDriveUrl).map((item) => item.id)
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
        <p className="mt-2 text-[11px] text-[hsl(var(--muted-foreground))]">
          Processes 1 ZIP at a time directly on the server: reads the printed Subject Title inside each PDF (with Gemini Vision OCR fallback for scanned PDFs), skips duplicates automatically, and queues papers for review below.
        </p>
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
          <p className="mt-3 text-sm font-bold text-[hsl(var(--foreground))]">No papers in this tab</p>
          <p className="mt-1 text-xs text-[hsl(var(--muted-foreground))]">
            Run <code className="rounded bg-[hsl(var(--muted))] px-1.5 py-0.5">node scripts/extract-sem-qps.mjs</code> to populate extracted papers from your official SEM ZIP files.
          </p>
        </div>
      ) : (
        <div className="space-y-3">
          {items.map((item) => {
            const conf = Number(item.confidence || 0);
            const selectedSubjectId = subjectOverrides[item.id] ?? item.suggestedSubjectId ?? "";
            const driveUrlValue = urlOverrides[item.id] ?? item.googleDriveUrl ?? "";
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
                    </div>
                    <p className="mt-1 text-[11px] text-[hsl(var(--muted-foreground))]">
                      File: <span className="font-mono">{item.fileName}</span>
                      {item.detectedExamSession ? ` • Session: ${item.detectedExamSession}` : ""}
                      {item.detectedSemester ? ` • Sem: ${item.detectedSemester}` : ""}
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
                        {sortedSubjects.map((s) => (
                          <option key={s.id} value={s.id}>
                            {s.name}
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
                        placeholder="https://drive.google.com/..."
                        className="input-style h-9 w-full text-xs"
                      />
                    </div>

                    <div className="flex items-center gap-2 sm:col-span-3 sm:justify-end">
                      <button
                        type="button"
                        disabled={!selectedSubjectId || !driveUrlValue || approveMutation.isPending}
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
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
