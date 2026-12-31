import { useState, useMemo, useRef, useEffect } from "react";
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
  Search,
  ChevronLeft,
  ChevronRight,
  Pencil,
  RefreshCw,
} from "lucide-react";
import { customFetch } from "@workspace/api-client-react";
import { toast } from "@/hooks/use-toast";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";

const PAGE_SIZE = 20;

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
  resourceType?: "zip" | "pdf";
  queuedCount: number;
  isScanned?: boolean;
}

interface ScanZipResult {
  zipId: number;
  title: string;
  detectedType?: "zip" | "pdf" | "html" | "unknown";
  skipped?: boolean;
  skippedReason?: string;
  pdfsFound: number;
  queuedNew: number;
  skippedDuplicate: number;
  highConfidence: number;
  needsCheck: number;
  unmatched: number;
  uploadedToDrive: number;
  uploadErrors: string[];
}

interface NormalizeSourcesResult {
  checked: number;
  confirmedZips: number;
  reclassifiedToPdf: Array<{ id: number; title: string; downloadUrl: string }>;
  removedHtml: Array<{ id: number; title: string; downloadUrl: string; reason: string }>;
  unreachable: Array<{ id: number; title: string; status: string }>;
}

interface RetryBatchResult {
  fixed: number;
  failed: number;
  remaining: number;
  errors: string[];
}

interface BitmSyncCheckResult {
  sourceUrl: string;
  totalOnBitm: number;
  presentInDb: number;
  totalDbZips: number;
  scannedDbZips: number;
  scannedOnBitm: number;
  missingFromDb: Array<{
    title: string;
    examYear: string;
    semester: string;
    department: string;
    downloadUrl: string;
  }>;
  unscannedInDb: Array<{
    id: number;
    title: string;
    examYear: string;
    semester: string;
    department: string;
  }>;
  checkedAt: string;
}

type TabKey = "high" | "medium" | "low" | "approved" | "skipped";

export function AdminQpImport() {
  const queryClient = useQueryClient();
  const [activeTab, setActiveTab] = useState<TabKey>("high");
  const [yearFilter, setYearFilter] = useState<string>("all");
  const [semesterFilter, setSemesterFilter] = useState<string>("all");
  const [branchFilter, setBranchFilter] = useState<string>("all");
  const [page, setPage] = useState<number>(1);

  const [selectedZipId, setSelectedZipId] = useState<string>("");
  const [uploadToDrive, setUploadToDrive] = useState<boolean>(true);
  const [subjectOverrides, setSubjectOverrides] = useState<Record<number, number>>({});
  const [linkedOverrides, setLinkedOverrides] = useState<Record<number, number[]>>({});
  const [urlOverrides, setUrlOverrides] = useState<Record<number, string>>({});
  const [selectedIds, setSelectedIds] = useState<Set<number>>(new Set());

  // Single shared Subject Picker Modal (prevents rendering 365 <option> nodes per row!)
  const [pickerItem, setPickerItem] = useState<QpImportItem | null>(null);
  const [pickerMode, setPickerMode] = useState<"primary" | "link">("primary");
  const [pickerSearch, setPickerSearch] = useState<string>("");

  const [scanAllState, setScanAllState] = useState<{
    running: boolean;
    current: number;
    total: number;
    currentTitle: string;
    totalQueued: number;
    totalDuplicates: number;
    skippedSources: number;
    failedZips: number;
    failedDetails: Array<{ id: number; title: string; reason: string; kind: "skipped" | "error" }>;
  } | null>(null);
  const [bitmCheckResult, setBitmCheckResult] = useState<BitmSyncCheckResult | null>(null);
  const stopScanRef = useRef(false);

  // Replace Source modal state (allows admin to swap broken URLs like 22PWS47 and re-scan)
  const [manageSourcesOpen, setManageSourcesOpen] = useState(false);
  const [sourceSearch, setSourceSearch] = useState("");
  const [editingSource, setEditingSource] = useState<ZipSourceRow | null>(null);
  const [replaceUrl, setReplaceUrl] = useState("");
  const [replaceTitle, setReplaceTitle] = useState("");
  const [replaceType, setReplaceType] = useState<"zip" | "pdf">("pdf");

  const replaceSourceMutation = useMutation({
    mutationFn: async ({
      id,
      downloadUrl,
      title,
      resourceType,
      rescan,
    }: {
      id: number;
      downloadUrl: string;
      title: string;
      resourceType: "zip" | "pdf";
      rescan: boolean;
    }) => {
      const updated = await customFetch<ZipSourceRow>(`/api/admin/qp-import/sources/${id}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          downloadUrl,
          title,
          resourceType,
          resetScanned: true,
        }),
      });
      if (rescan) {
        const scanRes = await customFetch<ScanZipResult>("/api/admin/qp-import/scan-zip", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ semesterQpId: id, uploadToDrive }),
        });
        return { updated, scanRes };
      }
      return { updated, scanRes: null };
    },
    onSuccess: ({ scanRes }) => {
      queryClient.invalidateQueries({ queryKey: ["/api/admin/qp-import/zips"] });
      queryClient.invalidateQueries({ queryKey: ["/api/admin/qp-import"] });
      queryClient.invalidateQueries({ queryKey: ["/api/semester-qps"] });
      setEditingSource(null);
      if (scanRes) {
        toast({
          title: scanRes.skipped ? "Source Replaced (Skipped on Scan)" : "Source Replaced & Scanned",
          description: scanRes.skipped
            ? scanRes.skippedReason || "New link did not return a PDF/ZIP."
            : `Queued ${scanRes.queuedNew} new PDF(s) (${scanRes.skippedDuplicate} duplicates).`,
        });
      } else {
        toast({
          title: "Source Updated",
          description: "The source URL has been replaced and moved back to Unscanned.",
        });
      }
    },
    onError: (err: Error) => {
      toast({
        title: "Failed to Replace Source",
        description: err.message,
        variant: "destructive",
      });
    },
  });

  const normalizeSourcesMutation = useMutation({
    mutationFn: () =>
      customFetch<NormalizeSourcesResult>("/api/admin/qp-import/normalize-sources", {
        method: "POST",
      }),
    onSuccess: (res) => {
      queryClient.invalidateQueries({ queryKey: ["/api/admin/qp-import/zips"] });
      toast({
        title: "Sources Normalized",
        description: `Fixed ${res.reclassifiedToPdf.length} PDF(s), removed ${res.removedHtml.length} non-QP HTML link(s), verified ${res.confirmedZips} ZIP(s).`,
      });
    },
    onError: (err: Error) => {
      toast({
        title: "Source Normalization Failed",
        description: err.message,
        variant: "destructive",
      });
    },
  });

  const checkBitmSyncMutation = useMutation({
    mutationFn: () =>
      customFetch<BitmSyncCheckResult>("/api/admin/qp-import/check-bitm-sync", {
        method: "POST",
      }),
    onSuccess: (res) => {
      setBitmCheckResult(res);
      toast({
        title:
          res.missingFromDb.length === 0
            ? "All BITM ZIPs Covered!"
            : `${res.missingFromDb.length} BITM ZIP(s) Missing`,
        description: `BITM website: ${res.totalOnBitm} ZIPs • In Nexora: ${res.presentInDb} • Already scanned: ${res.scannedDbZips}/${res.totalDbZips}`,
      });
    },
    onError: (err: Error) => {
      toast({
        title: "BITM Sync Check Failed",
        description: err.message,
        variant: "destructive",
      });
    },
  });

  const [retryState, setRetryState] = useState<{
    running: boolean;
    uploaded: number;
    failed: number;
    remaining: number;
    lastError: string;
  } | null>(null);
  const stopRetryRef = useRef(false);

  const statusParam = activeTab === "approved" || activeTab === "skipped" ? activeTab : "pending";
  const tierParam = activeTab === "high" || activeTab === "medium" || activeTab === "low" ? activeTab : "all";

  useEffect(() => {
    setPage(1);
    setSelectedIds(new Set());
  }, [activeTab, yearFilter, semesterFilter, branchFilter]);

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
      if (res.skipped) {
        toast({
          title: "Source Skipped (Not a ZIP/PDF)",
          description: res.skippedReason || "Skipped non-archive link.",
        });
        return;
      }
      toast({
        title: `Scanned ${res.pdfsFound} PDF(s) from ${res.detectedType === "pdf" ? "Direct PDF" : "ZIP"}`,
        description: `Queued ${res.queuedNew} new (${res.highConfidence} high, ${res.needsCheck} check, ${res.unmatched} unmatched) • ${res.skippedDuplicate} duplicates skipped${uploadToDrive ? ` • ${res.uploadedToDrive} uploaded to Drive` : ""}.`,
      });
    },
    onError: (err: Error) => {
      toast({ title: "ZIP Scan Failed", description: err.message, variant: "destructive" });
    },
  });

  const handleRetryMissingUploads = async (
    priorityTier: "high" | "all" = "high",
    explicitIds?: number[]
  ) => {
    stopRetryRef.current = false;
    let totalUploaded = 0;
    let totalFailed = 0;
    let lastError = "";

    const queueIds = explicitIds && explicitIds.length > 0 ? [...explicitIds] : null;
    const totalTarget = queueIds ? queueIds.length : counts.missingDrive;

    setRetryState({
      running: true,
      uploaded: 0,
      failed: 0,
      remaining: totalTarget,
      lastError: "",
    });

    // Safe loop: upload 10 PDFs per request so Render never times out
    while (!stopRetryRef.current) {
      try {
        let payload: { maxItems: number; tier: "high" | "all"; ids?: number[] };
        if (queueIds) {
          const chunk = queueIds.splice(0, 10);
          if (chunk.length === 0) break;
          payload = { maxItems: chunk.length, tier: "all", ids: chunk };
        } else {
          payload = { maxItems: 10, tier: priorityTier };
        }

        const res = await customFetch<RetryBatchResult>("/api/admin/qp-import/retry-uploads", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        });

        totalUploaded += res.fixed;
        totalFailed += res.failed;
        if (res.errors?.length) lastError = res.errors[0];

        const nextRemaining = queueIds ? queueIds.length : res.remaining;
        setRetryState({
          running: nextRemaining > 0 && (queueIds ? true : res.fixed > 0),
          uploaded: totalUploaded,
          failed: totalFailed,
          remaining: nextRemaining,
          lastError,
        });

        queryClient.invalidateQueries({ queryKey: ["/api/admin/qp-import"] });

        if (nextRemaining === 0) break;
        if (!queueIds && res.fixed === 0) break;
      } catch (err) {
        lastError = (err as Error).message || "Request failed";
        break;
      }
    }

    if (explicitIds) {
      setSelectedIds(new Set());
    }

    setRetryState((prev) =>
      prev ? { ...prev, running: false, uploaded: totalUploaded, failed: totalFailed, lastError } : null
    );

    toast({
      title: `Uploaded ${totalUploaded} PDF(s) to Google Drive`,
      description:
        totalFailed > 0
          ? `${totalFailed} failed${lastError ? ` (${lastError})` : ""}.`
          : "All targeted papers now have Drive links and are ready to approve!",
      variant: totalFailed > 0 && totalUploaded === 0 ? "destructive" : "default",
    });
  };

  const unscannedZips = useMemo(
    () => zipSources.filter((z) => !(z.isScanned || z.queuedCount > 0)),
    [zipSources]
  );

  const handleScanAll = async () => {
    const queue = unscannedZips;
    if (queue.length === 0) return;

    stopScanRef.current = false;
    let totalQueued = 0;
    let totalDuplicates = 0;
    let skippedSources = 0;
    let failedZips = 0;
    const failedDetails: Array<{ id: number; title: string; reason: string; kind: "skipped" | "error" }> = [];

    setScanAllState({
      running: true,
      current: 0,
      total: queue.length,
      currentTitle: "",
      totalQueued: 0,
      totalDuplicates: 0,
      skippedSources: 0,
      failedZips: 0,
      failedDetails: [],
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
        skippedSources,
        failedZips,
        failedDetails: [...failedDetails],
      });

      const controller = new AbortController();
      const timeoutId = window.setTimeout(() => controller.abort(), 75000);
      try {
        const res = await customFetch<ScanZipResult>("/api/admin/qp-import/scan-zip", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ semesterQpId: z.id, uploadToDrive }),
          signal: controller.signal,
        });
        if (res.skipped) {
          skippedSources += 1;
          failedDetails.push({
            id: z.id,
            title: z.title,
            reason: res.skippedReason || "Skipped non-archive source",
            kind: "skipped",
          });
        } else {
          totalQueued += res.queuedNew;
          totalDuplicates += res.skippedDuplicate;
        }
        queryClient.invalidateQueries({ queryKey: ["/api/admin/qp-import"] });
        queryClient.invalidateQueries({ queryKey: ["/api/admin/qp-import/zips"] });
      } catch (err) {
        failedZips += 1;
        failedDetails.push({
          id: z.id,
          title: z.title,
          reason:
            err instanceof Error && err.name === "AbortError"
              ? "timed out after 75s"
              : (err as Error).message || "failed",
          kind: "error",
        });
      } finally {
        window.clearTimeout(timeoutId);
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
      skippedSources,
      failedZips,
      failedDetails,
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

  const subjectMetaById = useMemo(() => {
    const map = new Map<number, SubjectMeta>();
    for (const s of subjectsMeta) map.set(s.id, s);
    return map;
  }, [subjectsMeta]);

  const pickerSubjects = useMemo(() => {
    const q = pickerSearch.trim().toLowerCase();
    return subjectsMeta
      .filter((s) => {
        if (q) {
          const hay = `${s.name} ${s.branchShortName} ${s.semesterName}`.toLowerCase();
          return hay.includes(q);
        }
        if (yearFilter !== "all" && s.yearNum && String(s.yearNum) !== yearFilter) return false;
        if (semesterFilter !== "all" && s.semNum && String(s.semNum) !== semesterFilter) return false;
        if (branchFilter !== "all" && s.branchShortName.toUpperCase() !== branchFilter.toUpperCase()) return false;
        return true;
      })
      .slice(0, 60);
  }, [subjectsMeta, pickerSearch, yearFilter, semesterFilter, branchFilter]);

  const approveMutation = useMutation({
    mutationFn: ({
      id,
      subjectId,
      googleDriveUrl,
      linkedSubjectIds,
    }: {
      id: number;
      subjectId?: number;
      googleDriveUrl?: string;
      linkedSubjectIds?: number[];
    }) =>
      customFetch<{ commonBranchesLinked: number }>(`/api/admin/qp-import/${id}/approve`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ subjectId, googleDriveUrl, linkedSubjectIds }),
      }),
    onSuccess: (res) => {
      queryClient.invalidateQueries({ queryKey: ["/api/admin/qp-import"] });
      queryClient.invalidateQueries({ queryKey: ["/api/resources"] });
      toast({
        title: "PYQ Published",
        description:
          res.commonBranchesLinked > 0
            ? `Published cleanly and linked to ${res.commonBranchesLinked} extra branch(es).`
            : "Published cleanly to the selected subject.",
      });
    },
    onError: (err: Error) => {
      toast({ title: "Approval Failed", description: err.message, variant: "destructive" });
    },
  });

  const bulkApproveMutation = useMutation({
    mutationFn: (
      entries: Array<{
        id: number;
        subjectId?: number;
        googleDriveUrl?: string;
        linkedSubjectIds?: number[];
      }>
    ) =>
      customFetch<{ approvedCount: number; failed: Array<{ id: number; message: string }> }>(
        "/api/admin/qp-import/bulk-approve",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ items: entries }),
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

  const allItems = data?.items ?? [];
  const totalPages = Math.max(1, Math.ceil(allItems.length / PAGE_SIZE));
  const safePage = Math.min(page, totalPages);
  const pageItems = allItems.slice((safePage - 1) * PAGE_SIZE, safePage * PAGE_SIZE);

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

  const isPendingTab = activeTab === "high" || activeTab === "medium" || activeTab === "low";
  const activeTabLabel = tabs.find((t) => t.key === activeTab)?.label ?? "Selected";

  const getAutoCommonIds = (primaryId: number | null): number[] => {
    if (!primaryId) return [];
    const primary = subjectMetaById.get(primaryId);
    if (!primary) return [];
    const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9\s]/g, " ").replace(/\s+/g, " ").trim();
    const targetName = norm(primary.name);
    const seenBranches = new Set<string>();
    if (primary.branchShortName) seenBranches.add(primary.branchShortName);
    const out: number[] = [];
    for (const s of subjectsMeta) {
      if (s.id === primaryId) continue;
      if (s.semNum !== primary.semNum) continue;
      if (norm(s.name) !== targetName) continue;
      if (s.branchShortName && seenBranches.has(s.branchShortName)) continue;
      if (s.branchShortName) seenBranches.add(s.branchShortName);
      out.push(s.id);
    }
    return out;
  };

  const getEffectiveLinkedIds = (itemId: number, primaryId: number | null): number[] => {
    if (Object.prototype.hasOwnProperty.call(linkedOverrides, itemId)) {
      return linkedOverrides[itemId].filter((id) => id !== primaryId);
    }
    return getAutoCommonIds(primaryId);
  };

  const bulkEligibleEntries = isPendingTab
    ? allItems
        .map((item) => {
          const primaryId = subjectOverrides[item.id] ?? item.suggestedSubjectId ?? null;
          return {
            id: item.id,
            subjectId: primaryId ?? undefined,
            googleDriveUrl: (urlOverrides[item.id] ?? item.googleDriveUrl ?? "").trim() || undefined,
            linkedSubjectIds: primaryId ? getEffectiveLinkedIds(item.id, primaryId) : undefined,
          };
        })
        .filter((entry) => Boolean(entry.subjectId && entry.googleDriveUrl))
    : [];

  return (
    <div className="space-y-5">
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

        {isPendingTab && bulkEligibleEntries.length > 0 && (
          <button
            type="button"
            disabled={bulkApproveMutation.isPending}
            onClick={() => bulkApproveMutation.mutate(bulkEligibleEntries)}
            className="focus-ring inline-flex items-center gap-2 rounded-xl bg-emerald-600 px-4 py-2 text-xs font-bold text-white shadow-xs hover:bg-emerald-700 disabled:opacity-50 cursor-pointer"
            data-testid="button-bulk-approve-category"
          >
            {bulkApproveMutation.isPending ? (
              <Loader2 size={14} className="animate-spin" />
            ) : (
              <CheckCircle2 size={14} />
            )}
            Approve All {activeTabLabel} ({bulkEligibleEntries.length})
          </button>
        )}
      </div>

      {/* Warning banner when queued papers are missing Google Drive links */}
      {counts.missingDrive > 0 && (
        <div className="space-y-2 rounded-2xl border border-amber-500/30 bg-amber-500/10 p-4 text-xs">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-2.5 text-amber-900 dark:text-amber-200">
              <AlertTriangle size={16} className="shrink-0" />
              <span>
                <strong>{counts.missingDrive} queued paper(s)</strong> are missing their Google Drive link (so <strong>Approve</strong> is disabled for them). Upload them in safe batches of 10:
              </span>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              {retryState?.running ? (
                <button
                  type="button"
                  onClick={() => {
                    stopRetryRef.current = true;
                  }}
                  className="focus-ring inline-flex shrink-0 items-center gap-1.5 rounded-xl bg-red-600 px-3.5 py-2 text-xs font-bold text-white hover:bg-red-700 cursor-pointer"
                >
                  Stop Upload
                </button>
              ) : (
                <>
                  {counts.high > 0 && (
                    <button
                      type="button"
                      disabled={Boolean(scanAllState?.running)}
                      onClick={() => {
                        void handleRetryMissingUploads("high");
                      }}
                      className="focus-ring inline-flex shrink-0 items-center gap-1.5 rounded-xl bg-emerald-600 px-3.5 py-2 text-xs font-bold text-white hover:bg-emerald-700 disabled:opacity-50 cursor-pointer"
                      data-testid="button-retry-high-uploads"
                    >
                      <UploadCloud size={14} />
                      Upload High Confidence First ({counts.high})
                    </button>
                  )}
                  <button
                    type="button"
                    disabled={Boolean(scanAllState?.running)}
                    onClick={() => {
                      void handleRetryMissingUploads("all");
                    }}
                    className="focus-ring inline-flex shrink-0 items-center gap-1.5 rounded-xl bg-amber-600 px-3.5 py-2 text-xs font-bold text-white hover:bg-amber-700 disabled:opacity-50 cursor-pointer"
                    data-testid="button-retry-drive-uploads"
                  >
                    <UploadCloud size={14} />
                    Upload All Missing ({counts.missingDrive})
                  </button>
                </>
              )}
            </div>
          </div>
          {retryState && (
            <div className="rounded-xl bg-[hsl(var(--background)/.7)] px-3 py-2 text-[11px] font-semibold text-[hsl(var(--foreground))]">
              {retryState.running && <Loader2 size={12} className="mr-1.5 inline animate-spin" />}
              Uploaded: <strong>{retryState.uploaded}</strong> • Failed: <strong>{retryState.failed}</strong> • Remaining: <strong>{retryState.remaining}</strong>
              {retryState.lastError ? ` • Note: ${retryState.lastError}` : ""}
            </div>
          )}
        </div>
      )}

      {/* One-Click Server ZIP Scanner */}
      <div className="rounded-2xl border border-[hsl(var(--border))] bg-[hsl(var(--card))] p-4 space-y-3">
        <div className="flex flex-col gap-3 lg:flex-row lg:items-end">
          <div className="flex-1">
            <label className="mb-1.5 block text-xs font-bold text-[hsl(var(--foreground))]">
              Unscanned Official Sources ({unscannedZips.length})
            </label>
            <select
              value={selectedZipId}
              onChange={(e) => setSelectedZipId(e.target.value)}
              disabled={unscannedZips.length === 0}
              className="input-style h-10 w-full text-xs disabled:opacity-60"
              data-testid="select-qp-import-zip"
            >
              <option value="">
                {unscannedZips.length === 0
                  ? "All official ZIPs & PDFs have already been scanned ✓"
                  : "Choose an unscanned ZIP or PDF source..."}
              </option>
              {unscannedZips.map((z) => (
                <option key={z.id} value={String(z.id)}>
                  [{z.resourceType === "pdf" ? "PDF" : "ZIP"}] {z.title} ({z.examYear} · {z.semester} · {z.department})
                </option>
              ))}
            </select>
          </div>

          <label className="inline-flex h-10 cursor-pointer items-center gap-2 rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--background)/.6)] px-3 text-xs font-semibold">
            <input
              type="checkbox"
              checked={uploadToDrive}
              onChange={(e) => setUploadToDrive(e.target.checked)}
              className="h-3.5 w-3.5 accent-[hsl(var(--primary))]"
            />
            Upload to Drive
          </label>

          <button
            type="button"
            disabled={!selectedZipId || unscannedZips.length === 0 || scanZipMutation.isPending || Boolean(scanAllState?.running)}
            onClick={() =>
              scanZipMutation.mutate({
                semesterQpId: Number(selectedZipId),
                uploadToDrive,
              })
            }
            className="focus-ring inline-flex h-10 shrink-0 items-center justify-center gap-2 rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--card))] px-4 text-xs font-bold hover:bg-[hsl(var(--muted))] disabled:opacity-50 cursor-pointer"
          >
            {scanZipMutation.isPending ? <Loader2 size={14} className="animate-spin" /> : <FileArchive size={14} />}
            Scan Selected
          </button>

          {scanAllState?.running ? (
            <button
              type="button"
              onClick={() => {
                stopScanRef.current = true;
              }}
              className="focus-ring inline-flex h-10 shrink-0 items-center justify-center rounded-xl bg-red-600 px-4 text-xs font-bold text-white hover:bg-red-700 cursor-pointer"
            >
              Stop
            </button>
          ) : unscannedZips.length > 0 ? (
            <button
              type="button"
              disabled={scanZipMutation.isPending}
              onClick={() => {
                void handleScanAll();
              }}
              className="focus-ring inline-flex h-10 shrink-0 items-center justify-center gap-2 rounded-xl bg-[hsl(var(--primary))] px-4 text-xs font-bold text-[hsl(var(--primary-foreground))] shadow-xs hover:opacity-90 disabled:opacity-50 cursor-pointer"
            >
              <Sparkles size={14} />
              Scan All ({unscannedZips.length})
            </button>
          ) : (
            <span className="inline-flex h-10 shrink-0 items-center gap-1.5 rounded-xl bg-emerald-500/15 px-3.5 text-xs font-bold text-emerald-700 dark:text-emerald-300">
              <CheckCircle2 size={14} />
              All Scanned
            </span>
          )}

          <button
            type="button"
            onClick={() => {
              setSourceSearch("");
              setEditingSource(null);
              setManageSourcesOpen(true);
            }}
            className="focus-ring inline-flex h-10 shrink-0 items-center justify-center gap-2 rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--background)/.6)] px-4 text-xs font-bold hover:bg-[hsl(var(--muted))] cursor-pointer"
            data-testid="button-replace-source"
            title="Replace a broken source URL with a working PDF or ZIP link"
          >
            <Pencil size={13} />
            Replace Source
          </button>

          <button
            type="button"
            disabled={normalizeSourcesMutation.isPending || Boolean(scanAllState?.running)}
            onClick={() => normalizeSourcesMutation.mutate()}
            className="focus-ring inline-flex h-10 shrink-0 items-center justify-center gap-2 rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--background)/.6)] px-4 text-xs font-bold hover:bg-[hsl(var(--muted))] disabled:opacity-50 cursor-pointer"
            data-testid="button-normalize-sources"
            title="Fix mislabeled PDF files and remove non-QP HTML links"
          >
            <RefreshCw size={14} className={normalizeSourcesMutation.isPending ? "animate-spin" : ""} />
            {normalizeSourcesMutation.isPending ? "Fixing..." : "Fix Sources"}
          </button>

          <button
            type="button"
            disabled={checkBitmSyncMutation.isPending}
            onClick={() => checkBitmSyncMutation.mutate()}
            className="focus-ring inline-flex h-10 shrink-0 items-center justify-center gap-2 rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--background)/.6)] px-4 text-xs font-bold hover:bg-[hsl(var(--muted))] disabled:opacity-50 cursor-pointer"
            data-testid="button-check-bitm-sync"
          >
            <RefreshCw size={14} className={checkBitmSyncMutation.isPending ? "animate-spin" : ""} />
            {checkBitmSyncMutation.isPending ? "Checking..." : "Check BITM Sync"}
          </button>
        </div>

        {scanAllState && (
          <div className="rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--background)/.6)] p-3 text-xs space-y-2">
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
                    {scanAllState.skippedSources > 0 ? `, ${scanAllState.skippedSources} non-archive skipped` : ""}
                    {scanAllState.failedZips > 0 ? `, ${scanAllState.failedZips} failed` : ""}
                  </>
                )}
              </span>
              <span className="text-[hsl(var(--muted-foreground))]">
                {Math.round((scanAllState.current / Math.max(1, scanAllState.total)) * 100)}%
              </span>
            </div>
            <div className="h-2 w-full overflow-hidden rounded-full bg-[hsl(var(--muted))]">
              <div
                className="h-full rounded-full bg-[hsl(var(--primary))] transition-all duration-300"
                style={{
                  width: `${Math.round((scanAllState.current / Math.max(1, scanAllState.total)) * 100)}%`,
                }}
              />
            </div>
            {scanAllState.failedDetails.length > 0 && (
              <details className="rounded-lg border border-amber-500/30 bg-amber-500/10 p-2 text-[11px] text-amber-800 dark:text-amber-200">
                <summary className="cursor-pointer font-bold">
                  View {scanAllState.failedDetails.length} skipped/failed source(s)
                </summary>
                <ul className="mt-1.5 max-h-36 space-y-1 overflow-y-auto pl-4 list-disc">
                  {scanAllState.failedDetails.map((d) => (
                    <li key={`${d.kind}-${d.id}`}>
                      <span className="font-semibold">{d.title}</span>: {d.reason}
                    </li>
                  ))}
                </ul>
              </details>
            )}
          </div>
        )}

        {bitmCheckResult && (
          <div className="rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--background)/.6)] p-3.5 text-xs space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="font-bold text-[hsl(var(--foreground))]">
                BITM Library Coverage:{" "}
                <span className={bitmCheckResult.missingFromDb.length === 0 ? "text-emerald-600 dark:text-emerald-400" : "text-amber-600 dark:text-amber-400"}>
                  {bitmCheckResult.presentInDb} / {bitmCheckResult.totalOnBitm} ZIPs in Nexora
                </span>
              </p>
              <span className="text-[11px] text-[hsl(var(--muted-foreground))]">
                Scanned: <strong>{bitmCheckResult.scannedDbZips}</strong> / {bitmCheckResult.totalDbZips} DB ZIPs
              </span>
            </div>

            {bitmCheckResult.missingFromDb.length === 0 ? (
              <p className="text-[11px] font-semibold text-emerald-700 dark:text-emerald-300">
                ✓ All official B.E. ZIP files currently on bitm.edu.in/library are present in Nexora.
              </p>
            ) : (
              <div className="space-y-1">
                <p className="text-[11px] font-bold text-amber-700 dark:text-amber-300">
                  {bitmCheckResult.missingFromDb.length} ZIP(s) found on BITM website but missing in Nexora:
                </p>
                <ul className="max-h-32 space-y-0.5 overflow-y-auto pl-4 text-[11px] text-[hsl(var(--muted-foreground))] list-disc">
                  {bitmCheckResult.missingFromDb.map((m, idx) => (
                    <li key={`${m.downloadUrl}-${idx}`}>
                      <span className="font-semibold text-[hsl(var(--foreground))]">{m.title}</span> ({m.examYear} · {m.semester} · {m.department})
                    </li>
                  ))}
                </ul>
              </div>
            )}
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

      {/* Tabs */}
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

      {/* Selection & Filtered Drive Upload Bar */}
      {isPendingTab && allItems.length > 0 && (() => {
        const filteredMissingIds = allItems
          .filter((item) => !(urlOverrides[item.id] ?? item.googleDriveUrl))
          .map((item) => item.id);
        const selectedMissingIds = [...selectedIds].filter((id) =>
          filteredMissingIds.includes(id)
        );
        const toggleSelectPage = () => {
          setSelectedIds((prev) => {
            const next = new Set(prev);
            const allOnPageSelected = pageItems.every((it) => next.has(it.id));
            if (allOnPageSelected) {
              pageItems.forEach((it) => next.delete(it.id));
            } else {
              pageItems.forEach((it) => next.add(it.id));
            }
            return next;
          });
        };

        return (
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-[hsl(var(--border))] bg-[hsl(var(--card))] px-4 py-2.5 text-xs">
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={toggleSelectPage}
                className="focus-ring rounded-lg border border-[hsl(var(--border))] px-2.5 py-1.5 font-bold hover:bg-[hsl(var(--muted))] cursor-pointer"
              >
                {pageItems.every((it) => selectedIds.has(it.id))
                  ? "Unselect Page"
                  : `Select Page (${pageItems.length})`}
              </button>
              <button
                type="button"
                onClick={() => setSelectedIds(new Set(allItems.map((it) => it.id)))}
                className="focus-ring rounded-lg border border-[hsl(var(--border))] px-2.5 py-1.5 font-semibold text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--muted))] cursor-pointer"
              >
                Select All Filtered ({allItems.length})
              </button>
              {selectedIds.size > 0 && (
                <button
                  type="button"
                  onClick={() => setSelectedIds(new Set())}
                  className="focus-ring rounded-lg px-2 py-1.5 font-bold text-[hsl(var(--primary))] hover:bg-[hsl(var(--muted))] cursor-pointer"
                >
                  Clear ({selectedIds.size})
                </button>
              )}
            </div>

            <div className="flex flex-wrap items-center gap-2">
              {selectedMissingIds.length > 0 && (
                <button
                  type="button"
                  disabled={Boolean(retryState?.running) || Boolean(scanAllState?.running)}
                  onClick={() => {
                    void handleRetryMissingUploads("all", selectedMissingIds);
                  }}
                  className="focus-ring inline-flex items-center gap-1.5 rounded-xl bg-[hsl(var(--primary))] px-3.5 py-1.5 text-xs font-bold text-[hsl(var(--primary-foreground))] shadow-xs hover:opacity-90 disabled:opacity-50 cursor-pointer"
                  data-testid="button-upload-selected"
                >
                  <UploadCloud size={13} />
                  Upload Selected ({selectedMissingIds.length})
                </button>
              )}
              {filteredMissingIds.length > 0 && (
                <button
                  type="button"
                  disabled={Boolean(retryState?.running) || Boolean(scanAllState?.running)}
                  onClick={() => {
                    void handleRetryMissingUploads("all", filteredMissingIds);
                  }}
                  className="focus-ring inline-flex items-center gap-1.5 rounded-xl bg-amber-600 px-3.5 py-1.5 text-xs font-bold text-white shadow-xs hover:bg-amber-700 disabled:opacity-50 cursor-pointer"
                  data-testid="button-upload-filtered"
                >
                  <UploadCloud size={13} />
                  Upload Filtered ({filteredMissingIds.length})
                </button>
              )}
            </div>
          </div>
        );
      })()}

      {/* Paginated Cards (lightweight DOM — 20 items per page, zero duplicate <option> lists!) */}
      {isLoading ? (
        <div className="flex h-40 items-center justify-center rounded-2xl border border-[hsl(var(--border))] bg-[hsl(var(--card))]">
          <Loader2 className="h-6 w-6 animate-spin text-[hsl(var(--muted-foreground))]" />
        </div>
      ) : allItems.length === 0 ? (
        <div className="rounded-2xl border border-dashed border-[hsl(var(--border))] bg-[hsl(var(--card)/.5)] p-10 text-center">
          <FileArchive size={28} className="mx-auto text-[hsl(var(--muted-foreground))]" />
          <p className="mt-3 text-sm font-bold">No papers match these filters</p>
          <p className="mt-1 text-xs text-[hsl(var(--muted-foreground))]">
            Try clearing your Year / Semester / Branch filters or scan a ZIP above.
          </p>
        </div>
      ) : (
        <div className="space-y-3">
          {pageItems.map((item) => {
            const conf = Number(item.confidence || 0);
            const selectedSubjectId = subjectOverrides[item.id] ?? item.suggestedSubjectId ?? null;
            const selectedMeta = selectedSubjectId ? subjectMetaById.get(selectedSubjectId) : undefined;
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
                  {item.status === "pending" && (
                    <input
                      type="checkbox"
                      checked={selectedIds.has(item.id)}
                      onChange={() =>
                        setSelectedIds((prev) => {
                          const next = new Set(prev);
                          if (next.has(item.id)) next.delete(item.id);
                          else next.add(item.id);
                          return next;
                        })
                      }
                      aria-label={`Select ${item.detectedTitle || item.fileName}`}
                      className="mt-1 h-4 w-4 shrink-0 cursor-pointer accent-[hsl(var(--primary))]"
                    />
                  )}
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <p className="text-sm font-bold text-[hsl(var(--foreground))] truncate">
                        {item.detectedTitle || item.fileName}
                      </p>
                      <span className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10px] font-bold ${badgeColor}`}>
                        {conf >= 0.9 ? <CheckCircle2 size={11} /> : conf >= 0.65 ? <AlertTriangle size={11} /> : <HelpCircle size={11} />}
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
                        <button
                          type="button"
                          onClick={() => {
                            setPickerSearch("");
                            setPickerMode("primary");
                            setPickerItem(item);
                          }}
                          className="focus-ring flex h-9 w-full items-center justify-between gap-2 rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--background))] px-3 text-left text-xs hover:bg-[hsl(var(--muted)/.4)] cursor-pointer"
                        >
                          <span className="truncate font-semibold">
                            {selectedMeta
                              ? `${selectedMeta.name} (${[selectedMeta.branchShortName, selectedMeta.semNum ? `Sem ${selectedMeta.semNum}` : ""].filter(Boolean).join(" · ")})`
                              : "Click to select subject..."}
                          </span>
                          <Pencil size={12} className="shrink-0 text-[hsl(var(--muted-foreground))]" />
                        </button>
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
                              subjectId: selectedSubjectId ?? undefined,
                              googleDriveUrl: driveUrlValue,
                              linkedSubjectIds: selectedSubjectId
                                ? getEffectiveLinkedIds(item.id, selectedSubjectId)
                                : undefined,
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
                    {selectedSubjectId && (() => {
                      const autoIds = getAutoCommonIds(selectedSubjectId);
                      const effectiveIds = getEffectiveLinkedIds(item.id, selectedSubjectId);
                      const allChipIds = [...new Set([...autoIds, ...effectiveIds])];

                      const toggleLinked = (targetSid: number) => {
                        setLinkedOverrides((prev) => {
                          const current = Object.prototype.hasOwnProperty.call(prev, item.id)
                            ? prev[item.id]
                            : autoIds;
                          const next = current.includes(targetSid)
                            ? current.filter((x) => x !== targetSid)
                            : [...current, targetSid];
                          return { ...prev, [item.id]: next };
                        });
                      };

                      return (
                        <div className="flex flex-wrap items-center gap-1.5 pt-1 text-[11px]">
                          <span className="font-semibold text-[hsl(var(--muted-foreground))]">
                            Linked Branches:
                          </span>
                          {selectedMeta?.branchShortName && (
                            <span className="inline-flex items-center gap-1 rounded-full bg-[hsl(var(--primary)/.15)] px-2.5 py-0.5 font-bold text-[hsl(var(--primary))]">
                              {selectedMeta.branchShortName}
                              <span className="opacity-70">(primary)</span>
                            </span>
                          )}
                          {allChipIds.map((sid) => {
                            const meta = subjectMetaById.get(sid);
                            const isLinked = effectiveIds.includes(sid);
                            return (
                              <button
                                key={sid}
                                type="button"
                                onClick={() => toggleLinked(sid)}
                                title={isLinked ? "Click to unlink this branch" : "Click to re-link this branch"}
                                className={`focus-ring inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 font-bold transition-colors cursor-pointer ${
                                  isLinked
                                    ? "border-emerald-500/40 bg-emerald-500/15 text-emerald-700 hover:bg-emerald-500/25 dark:text-emerald-300"
                                    : "border-[hsl(var(--border))] bg-[hsl(var(--muted)/.3)] text-[hsl(var(--muted-foreground))] line-through hover:text-[hsl(var(--foreground))]"
                                }`}
                              >
                                {meta?.branchShortName || `#${sid}`}
                                {meta?.semNum ? ` · S${meta.semNum}` : ""}
                                <span className="ml-0.5">{isLinked ? "×" : "+"}</span>
                              </button>
                            );
                          })}
                          <button
                            type="button"
                            onClick={() => {
                              setPickerSearch("");
                              setPickerMode("link");
                              setPickerItem(item);
                            }}
                            className="focus-ring inline-flex items-center gap-1 rounded-full border border-dashed border-[hsl(var(--border))] px-2.5 py-0.5 font-bold text-[hsl(var(--muted-foreground))] hover:border-[hsl(var(--primary))] hover:text-[hsl(var(--primary))] cursor-pointer"
                          >
                            + Link Branch
                          </button>
                        </div>
                      );
                    })()}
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

          {/* Pagination */}
          {totalPages > 1 && (
            <div className="flex items-center justify-between rounded-2xl border border-[hsl(var(--border))] bg-[hsl(var(--card))] px-4 py-3 text-xs">
              <span className="text-[hsl(var(--muted-foreground))]">
                Showing {(safePage - 1) * PAGE_SIZE + 1}–{Math.min(safePage * PAGE_SIZE, allItems.length)} of {allItems.length}
              </span>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  disabled={safePage <= 1}
                  onClick={() => setPage((p) => Math.max(1, p - 1))}
                  className="focus-ring inline-flex items-center gap-1 rounded-lg border border-[hsl(var(--border))] px-2.5 py-1.5 font-bold disabled:opacity-40 cursor-pointer"
                >
                  <ChevronLeft size={13} /> Prev
                </button>
                <span className="font-bold">
                  Page {safePage} / {totalPages}
                </span>
                <button
                  type="button"
                  disabled={safePage >= totalPages}
                  onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
                  className="focus-ring inline-flex items-center gap-1 rounded-lg border border-[hsl(var(--border))] px-2.5 py-1.5 font-bold disabled:opacity-40 cursor-pointer"
                >
                  Next <ChevronRight size={13} />
                </button>
              </div>
            </div>
          )}
        </div>
      )}

      {/* Shared Subject Picker Modal (keeps DOM ultra-fast even with 600+ items!) */}
      <Dialog open={Boolean(pickerItem)} onOpenChange={(open) => !open && setPickerItem(null)}>
        <DialogContent className="sm:max-w-lg">
          <DialogHeader>
            <DialogTitle className="text-base">
              {pickerMode === "link" ? "Link Additional Branch Subject" : "Choose Target Subject"}
            </DialogTitle>
            <DialogDescription className="text-xs">
              {pickerMode === "link" ? (
                <>
                  Link another branch&apos;s subject to{" "}
                  <strong>{pickerItem?.detectedTitle || pickerItem?.fileName}</strong>.
                </>
              ) : (
                <>
                  Assign <strong>{pickerItem?.detectedTitle || pickerItem?.fileName}</strong> to its exact subject.
                </>
              )}
            </DialogDescription>
          </DialogHeader>
          <div className="relative">
            <Search size={14} className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-[hsl(var(--muted-foreground))]" />
            <input
              type="search"
              autoFocus
              value={pickerSearch}
              onChange={(e) => setPickerSearch(e.target.value)}
              placeholder="Search subject, branch, or semester..."
              className="input-style h-9 w-full pl-9 text-xs"
            />
          </div>
          <div className="max-h-72 space-y-1 overflow-y-auto pr-1">
            {pickerSubjects.length === 0 ? (
              <p className="py-6 text-center text-xs text-[hsl(var(--muted-foreground))]">No matching subjects.</p>
            ) : (
              pickerSubjects.map((s) => (
                <button
                  key={s.id}
                  type="button"
                  onClick={() => {
                    if (pickerItem) {
                      if (pickerMode === "link") {
                        const primaryId = subjectOverrides[pickerItem.id] ?? pickerItem.suggestedSubjectId ?? null;
                        if (s.id !== primaryId) {
                          setLinkedOverrides((prev) => {
                            const current = Object.prototype.hasOwnProperty.call(prev, pickerItem.id)
                              ? prev[pickerItem.id]
                              : getAutoCommonIds(primaryId);
                            if (current.includes(s.id)) return prev;
                            return { ...prev, [pickerItem.id]: [...current, s.id] };
                          });
                        }
                      } else {
                        setSubjectOverrides((prev) => ({ ...prev, [pickerItem.id]: s.id }));
                        // Reset branch links to auto-match the newly selected primary subject
                        setLinkedOverrides((prev) => {
                          const next = { ...prev };
                          delete next[pickerItem.id];
                          return next;
                        });
                      }
                    }
                    setPickerItem(null);
                  }}
                  className="focus-ring flex w-full items-center justify-between rounded-xl px-3 py-2 text-left text-xs hover:bg-[hsl(var(--muted))] cursor-pointer"
                >
                  <span className="font-semibold text-[hsl(var(--foreground))]">{s.name}</span>
                  <span className="ml-2 shrink-0 text-[10px] font-bold text-[hsl(var(--muted-foreground))]">
                    {[s.branchShortName, s.semNum ? `Sem ${s.semNum}` : ""].filter(Boolean).join(" · ")}
                  </span>
                </button>
              ))
            )}
          </div>
        </DialogContent>
      </Dialog>

      {/* Replace / Manage Official Sources Modal */}
      <Dialog
        open={manageSourcesOpen}
        onOpenChange={(open) => {
          setManageSourcesOpen(open);
          if (!open) setEditingSource(null);
        }}
      >
        <DialogContent className="w-[calc(100vw-2rem)] sm:max-w-2xl max-h-[90vh] overflow-y-auto overflow-x-hidden p-5 sm:p-6">
          <DialogHeader className="min-w-0 pr-6 text-left">
            <DialogTitle className="text-base">
              {editingSource ? "Replace Official Source" : "Manage & Replace Sources"}
            </DialogTitle>
            <DialogDescription className="text-xs">
              {editingSource
                ? "Paste a working PDF or ZIP download URL to replace this source. Saving automatically resets it for scanning."
                : "Search any ZIP or PDF source (including already-scanned or skipped links) to replace its URL."}
            </DialogDescription>
          </DialogHeader>

          {editingSource ? (
            <div className="space-y-3 text-xs">
              <div>
                <label className="mb-1 block font-bold">Title</label>
                <input
                  type="text"
                  value={replaceTitle}
                  onChange={(e) => setReplaceTitle(e.target.value)}
                  className="input-style h-9 w-full text-xs"
                />
              </div>

              <div className="grid gap-3 sm:grid-cols-4">
                <div className="sm:col-span-3">
                  <label className="mb-1 block font-bold">New Source URL (PDF or ZIP)</label>
                  <input
                    type="url"
                    autoFocus
                    value={replaceUrl}
                    onChange={(e) => {
                      const val = e.target.value;
                      setReplaceUrl(val);
                      if (val.toLowerCase().split("?")[0].endsWith(".pdf")) setReplaceType("pdf");
                      else if (val.toLowerCase().split("?")[0].endsWith(".zip")) setReplaceType("zip");
                    }}
                    placeholder="https://..."
                    className="input-style h-9 w-full text-xs font-mono"
                  />
                </div>
                <div>
                  <label className="mb-1 block font-bold">Type</label>
                  <select
                    value={replaceType}
                    onChange={(e) => setReplaceType(e.target.value === "zip" ? "zip" : "pdf")}
                    className="input-style h-9 w-full text-xs font-semibold"
                  >
                    <option value="pdf">PDF</option>
                    <option value="zip">ZIP</option>
                  </select>
                </div>
              </div>

              <p className="break-all rounded-lg bg-[hsl(var(--muted)/.3)] px-2.5 py-1.5 text-[11px] text-[hsl(var(--muted-foreground))]">
                Previous URL: <span className="font-mono">{editingSource.downloadUrl}</span>
              </p>

              <div className="flex flex-wrap items-center justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setEditingSource(null)}
                  className="focus-ring rounded-xl border border-[hsl(var(--border))] px-3.5 py-2 font-bold hover:bg-[hsl(var(--muted))] cursor-pointer"
                >
                  Back
                </button>
                <button
                  type="button"
                  disabled={!replaceUrl.trim() || replaceSourceMutation.isPending}
                  onClick={() =>
                    replaceSourceMutation.mutate({
                      id: editingSource.id,
                      downloadUrl: replaceUrl.trim(),
                      title: replaceTitle.trim() || editingSource.title,
                      resourceType: replaceType,
                      rescan: false,
                    })
                  }
                  className="focus-ring rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--card))] px-3.5 py-2 font-bold hover:bg-[hsl(var(--muted))] disabled:opacity-50 cursor-pointer"
                >
                  Save Only
                </button>
                <button
                  type="button"
                  disabled={!replaceUrl.trim() || replaceSourceMutation.isPending}
                  onClick={() =>
                    replaceSourceMutation.mutate({
                      id: editingSource.id,
                      downloadUrl: replaceUrl.trim(),
                      title: replaceTitle.trim() || editingSource.title,
                      resourceType: replaceType,
                      rescan: true,
                    })
                  }
                  className="focus-ring inline-flex items-center gap-1.5 rounded-xl bg-[hsl(var(--primary))] px-4 py-2 font-bold text-[hsl(var(--primary-foreground))] hover:opacity-90 disabled:opacity-50 cursor-pointer"
                >
                  {replaceSourceMutation.isPending && <Loader2 size={13} className="animate-spin" />}
                  Save &amp; Re-Scan Now
                </button>
              </div>
            </div>
          ) : (
            <div className="space-y-3">
              <div className="relative">
                <Search
                  size={14}
                  className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-[hsl(var(--muted-foreground))]"
                />
                <input
                  type="search"
                  autoFocus
                  value={sourceSearch}
                  onChange={(e) => setSourceSearch(e.target.value)}
                  placeholder="Search source title, branch, semester, year, or URL..."
                  className="input-style h-9 w-full pl-9 text-xs"
                />
              </div>
              <div className="max-h-80 space-y-1.5 overflow-y-auto pr-1 text-xs">
                {zipSources
                  .filter((z) => {
                    const q = sourceSearch.trim().toLowerCase();
                    if (!q) return true;
                    return `${z.title} ${z.department} ${z.semester} ${z.examYear} ${z.downloadUrl}`
                      .toLowerCase()
                      .includes(q);
                  })
                  .slice(0, 80)
                  .map((z) => (
                    <div
                      key={z.id}
                      className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--background)/.6)] px-3 py-2"
                    >
                      <div className="min-w-0 flex-1">
                        <p className="truncate font-bold text-[hsl(var(--foreground))]">
                          <span className="mr-1.5 rounded bg-[hsl(var(--muted))] px-1.5 py-0.5 text-[10px]">
                            {z.resourceType === "pdf" ? "PDF" : "ZIP"}
                          </span>
                          {z.title}
                        </p>
                        <p className="truncate text-[10px] text-[hsl(var(--muted-foreground))] font-mono">
                          {z.downloadUrl}
                        </p>
                      </div>
                      <button
                        type="button"
                        onClick={() => {
                          setEditingSource(z);
                          setReplaceTitle(z.title);
                          setReplaceUrl(z.downloadUrl);
                          setReplaceType(z.resourceType === "pdf" ? "pdf" : "zip");
                        }}
                        className="focus-ring shrink-0 inline-flex items-center gap-1 rounded-lg bg-[hsl(var(--primary))] px-2.5 py-1.5 text-[11px] font-bold text-[hsl(var(--primary-foreground))] hover:opacity-90 cursor-pointer"
                      >
                        <Pencil size={11} /> Replace
                      </button>
                    </div>
                  ))}
              </div>
            </div>
          )}
        </DialogContent>
      </Dialog>
    </div>
  );
}
