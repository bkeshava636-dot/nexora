import { useState, useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import { ClipboardList, Search, CheckCircle2, FileText } from "lucide-react";
import { customFetch } from "@workspace/api-client-react";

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

export function ProceduresPage() {
  const [search, setSearch] = useState("");

  const { data } = useQuery<{ procedures: ProcedureItem[] }>({
    queryKey: ["/api/settings/procedures"],
    queryFn: () => customFetch<{ procedures: ProcedureItem[] }>("/api/settings/procedures"),
  });

  const procedures = useMemo(() => {
    const list = data?.procedures?.length ? data.procedures : DEFAULT_PROCEDURES;
    const q = search.trim().toLowerCase();
    if (!q) return list;
    return list.filter(
      (p) =>
        p.title.toLowerCase().includes(q) ||
        (p.subtitle && p.subtitle.toLowerCase().includes(q)) ||
        (p.badge && p.badge.toLowerCase().includes(q)) ||
        p.steps.some(
          (s) =>
            s.title.toLowerCase().includes(q) ||
            (s.details && s.details.toLowerCase().includes(q))
        )
    );
  }, [data, search]);

  return (
    <div className="mx-auto max-w-5xl px-4 py-8 sm:px-7 sm:py-12">
      <div className="rounded-3xl border border-[hsl(var(--border))] bg-[hsl(var(--card)/.85)] p-6 sm:p-9">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div>
            <p className="micro-label mb-2 text-[hsl(var(--accent-foreground))]">
              More · Campus Guide
            </p>
            <h1 className="display-font text-3xl font-bold tracking-[-.04em] sm:text-4xl">
              Procedures &amp; Checklists
            </h1>
            <p className="mt-2 max-w-2xl text-sm leading-relaxed text-[hsl(var(--muted-foreground))]">
              Clear, step-by-step instructions for exam fee payment, higher semester admission, and counter submissions.
            </p>
          </div>
          <span className="flex h-12 w-12 shrink-0 items-center justify-center rounded-2xl bg-[hsl(var(--primary)/.12)] text-[hsl(var(--primary))]">
            <ClipboardList size={22} />
          </span>
        </div>

        <div className="mt-6 relative max-w-md">
          <Search
            size={15}
            className="pointer-events-none absolute left-3.5 top-1/2 -translate-y-1/2 text-[hsl(var(--muted-foreground))]"
          />
          <input
            type="search"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search procedures or steps..."
            className="input-style h-10 w-full pl-9 text-xs"
            data-testid="input-search-procedures"
          />
        </div>
      </div>

      {procedures.length === 0 ? (
        <div className="mt-8 rounded-2xl border border-dashed border-[hsl(var(--border))] bg-[hsl(var(--card)/.5)] p-10 text-center">
          <FileText size={28} className="mx-auto text-[hsl(var(--muted-foreground))]" />
          <p className="mt-3 text-sm font-bold text-[hsl(var(--foreground))]">
            No matching procedures found
          </p>
          <p className="mt-1 text-xs text-[hsl(var(--muted-foreground))]">
            Try clearing your search filter to view all campus procedures.
          </p>
        </div>
      ) : (
        <div className="mt-8 space-y-6">
          {procedures.map((proc) => (
            <section
              key={proc.id}
              className="rounded-3xl border border-[hsl(var(--border))] bg-[hsl(var(--card))] p-5 sm:p-8 shadow-xs"
              data-testid={`procedure-card-${proc.id}`}
            >
              <div className="flex flex-wrap items-start justify-between gap-3 border-b border-[hsl(var(--border)/.7)] pb-4">
                <div>
                  <div className="flex flex-wrap items-center gap-2">
                    <h2 className="display-font text-xl font-bold tracking-[-.03em] text-[hsl(var(--foreground))] sm:text-2xl">
                      {proc.title}
                    </h2>
                    {proc.badge && (
                      <span className="rounded-full bg-[hsl(var(--accent))] px-2.5 py-0.5 text-[11px] font-bold text-[hsl(var(--accent-foreground))]">
                        {proc.badge}
                      </span>
                    )}
                  </div>
                  {proc.subtitle && (
                    <p className="mt-1.5 text-xs leading-relaxed text-[hsl(var(--muted-foreground))]">
                      {proc.subtitle}
                    </p>
                  )}
                </div>
                <span className="inline-flex items-center gap-1 rounded-full bg-[hsl(var(--muted))] px-3 py-1 text-[11px] font-bold text-[hsl(var(--muted-foreground))]">
                  <CheckCircle2 size={12} className="text-[hsl(var(--primary))]" />
                  {proc.steps.length} {proc.steps.length === 1 ? "Step" : "Steps"}
                </span>
              </div>

              <ol className="mt-5 space-y-3">
                {proc.steps.map((step, index) => (
                  <li
                    key={`${proc.id}-step-${index}`}
                    className="flex items-start gap-3.5 rounded-2xl border border-[hsl(var(--border)/.6)] bg-[hsl(var(--background)/.5)] p-3.5 sm:p-4"
                  >
                    <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-xl bg-[hsl(var(--primary))] text-xs font-bold text-[hsl(var(--primary-foreground))]">
                      {index + 1}
                    </span>
                    <div className="min-w-0 flex-1 pt-0.5">
                      <p className="text-sm font-bold text-[hsl(var(--foreground))]">
                        {step.title}
                      </p>
                      {step.details && (
                        <p className="mt-1.5 whitespace-pre-line text-xs leading-relaxed text-[hsl(var(--muted-foreground))]">
                          {step.details}
                        </p>
                      )}
                    </div>
                  </li>
                ))}
              </ol>
            </section>
          ))}
        </div>
      )}
    </div>
  );
}
