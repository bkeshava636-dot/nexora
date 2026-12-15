import { useState, useEffect } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import {
  ClipboardList,
  Plus,
  Trash2,
  Save,
  ArrowUp,
  ArrowDown,
  RotateCcw,
  Loader2,
  CheckCircle2,
} from "lucide-react";
import { customFetch } from "@workspace/api-client-react";
import { toast } from "@/hooks/use-toast";
import {
  DEFAULT_PROCEDURES,
  type ProcedureItem,
  type ProcedureStep,
} from "./procedures-page";

export function AdminProcedures() {
  const queryClient = useQueryClient();
  const [items, setItems] = useState<ProcedureItem[]>(DEFAULT_PROCEDURES);
  const [hasUnsavedChanges, setHasUnsavedChanges] = useState(false);

  const { data, isLoading } = useQuery<{ procedures: ProcedureItem[] }>({
    queryKey: ["/api/admin/settings/procedures"],
    queryFn: () =>
      customFetch<{ procedures: ProcedureItem[] }>(
        "/api/admin/settings/procedures"
      ),
  });

  useEffect(() => {
    if (data?.procedures) {
      setItems(data.procedures);
      setHasUnsavedChanges(false);
    }
  }, [data]);

  const saveMutation = useMutation({
    mutationFn: (procedures: ProcedureItem[]) =>
      customFetch<{ procedures: ProcedureItem[] }>(
        "/api/admin/settings/procedures",
        {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ procedures }),
        }
      ),
    onSuccess: (res) => {
      setItems(res.procedures);
      setHasUnsavedChanges(false);
      queryClient.invalidateQueries({ queryKey: ["/api/settings/procedures"] });
      queryClient.invalidateQueries({
        queryKey: ["/api/admin/settings/procedures"],
      });
      toast({
        title: "Procedures Saved",
        description: "The Procedures section has been updated for all students.",
      });
    },
    onError: (err: Error) => {
      toast({
        title: "Failed to Save",
        description: err.message || "Could not save procedures.",
        variant: "destructive",
      });
    },
  });

  const updateProcedure = (
    procIndex: number,
    patch: Partial<ProcedureItem>
  ) => {
    setItems((prev) =>
      prev.map((item, idx) => (idx === procIndex ? { ...item, ...patch } : item))
    );
    setHasUnsavedChanges(true);
  };

  const addProcedure = () => {
    const newProc: ProcedureItem = {
      id: `procedure-${Date.now()}`,
      title: "New Procedure",
      subtitle: "",
      badge: "General",
      steps: [{ title: "Step 1", details: "" }],
    };
    setItems((prev) => [...prev, newProc]);
    setHasUnsavedChanges(true);
  };

  const removeProcedure = (procIndex: number) => {
    setItems((prev) => prev.filter((_, idx) => idx !== procIndex));
    setHasUnsavedChanges(true);
  };

  const moveProcedure = (procIndex: number, direction: -1 | 1) => {
    const target = procIndex + direction;
    if (target < 0 || target >= items.length) return;
    setItems((prev) => {
      const next = [...prev];
      const [moved] = next.splice(procIndex, 1);
      next.splice(target, 0, moved);
      return next;
    });
    setHasUnsavedChanges(true);
  };

  const updateStep = (
    procIndex: number,
    stepIndex: number,
    patch: Partial<ProcedureStep>
  ) => {
    setItems((prev) =>
      prev.map((proc, pIdx) => {
        if (pIdx !== procIndex) return proc;
        return {
          ...proc,
          steps: proc.steps.map((step, sIdx) =>
            sIdx === stepIndex ? { ...step, ...patch } : step
          ),
        };
      })
    );
    setHasUnsavedChanges(true);
  };

  const addStep = (procIndex: number) => {
    setItems((prev) =>
      prev.map((proc, pIdx) =>
        pIdx === procIndex
          ? {
              ...proc,
              steps: [...proc.steps, { title: "", details: "" }],
            }
          : proc
      )
    );
    setHasUnsavedChanges(true);
  };

  const removeStep = (procIndex: number, stepIndex: number) => {
    setItems((prev) =>
      prev.map((proc, pIdx) =>
        pIdx === procIndex
          ? {
              ...proc,
              steps: proc.steps.filter((_, sIdx) => sIdx !== stepIndex),
            }
          : proc
      )
    );
    setHasUnsavedChanges(true);
  };

  const moveStep = (
    procIndex: number,
    stepIndex: number,
    direction: -1 | 1
  ) => {
    setItems((prev) =>
      prev.map((proc, pIdx) => {
        if (pIdx !== procIndex) return proc;
        const target = stepIndex + direction;
        if (target < 0 || target >= proc.steps.length) return proc;
        const nextSteps = [...proc.steps];
        const [moved] = nextSteps.splice(stepIndex, 1);
        nextSteps.splice(target, 0, moved);
        return { ...proc, steps: nextSteps };
      })
    );
    setHasUnsavedChanges(true);
  };

  const handleResetDefaults = () => {
    setItems(DEFAULT_PROCEDURES);
    setHasUnsavedChanges(true);
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4 rounded-2xl border border-[hsl(var(--border))] bg-[hsl(var(--card))] p-5">
        <div className="flex items-center gap-3">
          <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-[hsl(var(--primary)/.12)] text-[hsl(var(--primary))]">
            <ClipboardList size={20} />
          </div>
          <div>
            <h2 className="display-font text-xl font-bold">
              Manage Campus Procedures
            </h2>
            <p className="text-xs text-[hsl(var(--muted-foreground))]">
              Edit, add, or reorder procedures shown under Study Desk → More → Procedures.
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={handleResetDefaults}
            className="focus-ring inline-flex items-center gap-1.5 rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--card))] px-3 py-2 text-xs font-bold text-[hsl(var(--muted-foreground))] hover:text-[hsl(var(--foreground))] cursor-pointer"
          >
            <RotateCcw size={14} /> Reset Defaults
          </button>
          <button
            type="button"
            onClick={addProcedure}
            className="focus-ring inline-flex items-center gap-1.5 rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--card))] px-3.5 py-2 text-xs font-bold hover:bg-[hsl(var(--muted))] cursor-pointer"
            data-testid="button-add-procedure"
          >
            <Plus size={14} /> Add Procedure
          </button>
          <button
            type="button"
            disabled={saveMutation.isPending}
            onClick={() => saveMutation.mutate(items)}
            className="focus-ring inline-flex items-center gap-1.5 rounded-xl bg-[hsl(var(--primary))] px-4 py-2 text-xs font-bold text-[hsl(var(--primary-foreground))] shadow-xs hover:opacity-90 disabled:opacity-50 cursor-pointer"
            data-testid="button-save-procedures"
          >
            {saveMutation.isPending ? (
              <Loader2 size={14} className="animate-spin" />
            ) : hasUnsavedChanges ? (
              <Save size={14} />
            ) : (
              <CheckCircle2 size={14} />
            )}
            {saveMutation.isPending
              ? "Saving..."
              : hasUnsavedChanges
              ? "Save Changes"
              : "Saved"}
          </button>
        </div>
      </div>

      {isLoading ? (
        <div className="flex h-40 items-center justify-center rounded-2xl border border-[hsl(var(--border))] bg-[hsl(var(--card))]">
          <Loader2 className="h-6 w-6 animate-spin text-[hsl(var(--muted-foreground))]" />
        </div>
      ) : (
        <div className="space-y-6">
          {items.map((proc, procIndex) => (
            <div
              key={proc.id}
              className="rounded-2xl border border-[hsl(var(--border))] bg-[hsl(var(--card))] p-5 space-y-4"
            >
              <div className="flex flex-wrap items-start justify-between gap-3 border-b border-[hsl(var(--border)/.7)] pb-4">
                <div className="grid flex-1 gap-3 sm:grid-cols-3">
                  <div className="sm:col-span-2">
                    <label className="mb-1 block text-[11px] font-bold text-[hsl(var(--muted-foreground))]">
                      Procedure Title *
                    </label>
                    <input
                      type="text"
                      value={proc.title}
                      onChange={(e) =>
                        updateProcedure(procIndex, { title: e.target.value })
                      }
                      className="input-style h-9 w-full text-xs font-semibold"
                      placeholder="e.g. Procedure of Exam Fee Payment"
                    />
                  </div>
                  <div>
                    <label className="mb-1 block text-[11px] font-bold text-[hsl(var(--muted-foreground))]">
                      Badge (optional)
                    </label>
                    <input
                      type="text"
                      value={proc.badge ?? ""}
                      onChange={(e) =>
                        updateProcedure(procIndex, { badge: e.target.value })
                      }
                      className="input-style h-9 w-full text-xs"
                      placeholder="e.g. Exam Cell"
                    />
                  </div>
                  <div className="sm:col-span-3">
                    <label className="mb-1 block text-[11px] font-bold text-[hsl(var(--muted-foreground))]">
                      Subtitle / Description (optional)
                    </label>
                    <input
                      type="text"
                      value={proc.subtitle ?? ""}
                      onChange={(e) =>
                        updateProcedure(procIndex, { subtitle: e.target.value })
                      }
                      className="input-style h-9 w-full text-xs"
                      placeholder="Brief overview shown under the title"
                    />
                  </div>
                </div>

                <div className="flex items-center gap-1 pt-5">
                  <button
                    type="button"
                    disabled={procIndex === 0}
                    onClick={() => moveProcedure(procIndex, -1)}
                    title="Move Up"
                    className="focus-ring rounded-lg border border-[hsl(var(--border))] p-2 text-xs disabled:opacity-40 cursor-pointer"
                  >
                    <ArrowUp size={13} />
                  </button>
                  <button
                    type="button"
                    disabled={procIndex === items.length - 1}
                    onClick={() => moveProcedure(procIndex, 1)}
                    title="Move Down"
                    className="focus-ring rounded-lg border border-[hsl(var(--border))] p-2 text-xs disabled:opacity-40 cursor-pointer"
                  >
                    <ArrowDown size={13} />
                  </button>
                  <button
                    type="button"
                    onClick={() => removeProcedure(procIndex)}
                    title="Delete Procedure"
                    className="focus-ring rounded-lg border border-[hsl(var(--border))] p-2 text-xs text-[hsl(var(--destructive))] hover:bg-[hsl(var(--destructive)/.1)] cursor-pointer"
                  >
                    <Trash2 size={13} />
                  </button>
                </div>
              </div>

              <div className="space-y-3">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-bold text-[hsl(var(--foreground))]">
                    Steps ({proc.steps.length})
                  </span>
                  <button
                    type="button"
                    onClick={() => addStep(procIndex)}
                    className="focus-ring inline-flex items-center gap-1 rounded-lg border border-[hsl(var(--border))] px-2.5 py-1 text-[11px] font-bold hover:bg-[hsl(var(--muted))] cursor-pointer"
                  >
                    <Plus size={12} /> Add Step
                  </button>
                </div>

                {proc.steps.map((step, stepIndex) => (
                  <div
                    key={`${proc.id}-edit-step-${stepIndex}`}
                    className="flex items-start gap-2.5 rounded-xl border border-[hsl(var(--border)/.7)] bg-[hsl(var(--background)/.5)] p-3"
                  >
                    <span className="mt-1 flex h-6 w-6 shrink-0 items-center justify-center rounded-lg bg-[hsl(var(--primary)/.15)] text-[11px] font-bold text-[hsl(var(--primary))]">
                      {stepIndex + 1}
                    </span>
                    <div className="flex-1 space-y-2">
                      <input
                        type="text"
                        value={step.title}
                        onChange={(e) =>
                          updateStep(procIndex, stepIndex, {
                            title: e.target.value,
                          })
                        }
                        placeholder={`Step ${stepIndex + 1} heading...`}
                        className="input-style h-8 w-full text-xs font-semibold"
                      />
                      <textarea
                        rows={2}
                        value={step.details ?? ""}
                        onChange={(e) =>
                          updateStep(procIndex, stepIndex, {
                            details: e.target.value,
                          })
                        }
                        placeholder="Optional extra details, sub-points, or document checklist..."
                        className="input-style w-full py-1.5 text-xs"
                      />
                    </div>
                    <div className="flex flex-col gap-1">
                      <button
                        type="button"
                        disabled={stepIndex === 0}
                        onClick={() => moveStep(procIndex, stepIndex, -1)}
                        className="focus-ring rounded-md border border-[hsl(var(--border))] p-1.5 disabled:opacity-40 cursor-pointer"
                        title="Move Step Up"
                      >
                        <ArrowUp size={11} />
                      </button>
                      <button
                        type="button"
                        disabled={stepIndex === proc.steps.length - 1}
                        onClick={() => moveStep(procIndex, stepIndex, 1)}
                        className="focus-ring rounded-md border border-[hsl(var(--border))] p-1.5 disabled:opacity-40 cursor-pointer"
                        title="Move Step Down"
                      >
                        <ArrowDown size={11} />
                      </button>
                      <button
                        type="button"
                        onClick={() => removeStep(procIndex, stepIndex)}
                        className="focus-ring rounded-md border border-[hsl(var(--border))] p-1.5 text-[hsl(var(--destructive))] hover:bg-[hsl(var(--destructive)/.1)] cursor-pointer"
                        title="Remove Step"
                      >
                        <Trash2 size={11} />
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
