import { ExternalLink, Sparkles } from "lucide-react";

const MONETAG_DIRECT_LINK = "https://uplcm.com/4/12452315";

interface AdBannerProps {
  zoneId?: string;
  className?: string;
}

/**
 * Reusable Monetag Direct Link banner placement.
 * Automatically suppressed on /admin and /login routes.
 */
export function AdBanner({
  zoneId = "12452315",
  className = "my-6 mx-auto w-full max-w-5xl rounded-2xl border border-[hsl(var(--border))] bg-[hsl(var(--card)/.6)] p-2 sm:p-3",
}: AdBannerProps) {
  if (
    typeof window !== "undefined" &&
    (window.location.pathname.startsWith("/admin") ||
      window.location.pathname.startsWith("/login"))
  ) {
    return null;
  }

  return (
    <div
      className={className}
      aria-label="Advertisement"
      data-ad-network="monetag"
      data-ad-zone={zoneId}
    >
      <div className="mb-1.5 flex items-center justify-between px-1 text-[10px] font-medium uppercase tracking-wider text-[hsl(var(--muted-foreground)/.7)]">
        <span>Sponsored</span>
        <span>Supports Free Notes</span>
      </div>
      <a
        href={MONETAG_DIRECT_LINK}
        target="_blank"
        rel="noopener noreferrer sponsored"
        data-monetag-slot={zoneId}
        className="group flex min-h-[84px] w-full flex-col items-center justify-between gap-3 rounded-xl border border-[hsl(var(--border)/.7)] bg-gradient-to-r from-[hsl(var(--primary)/.08)] via-[hsl(var(--card))] to-[hsl(var(--secondary)/.08)] px-4 py-3.5 text-left transition-all hover:border-[hsl(var(--primary)/.4)] hover:shadow-sm sm:flex-row sm:px-6"
      >
        <div className="flex items-center gap-3">
          <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-[hsl(var(--primary)/.12)] text-[hsl(var(--primary))]">
            <Sparkles size={18} />
          </span>
          <div>
            <p className="text-sm font-bold text-[hsl(var(--foreground))]">
              Featured Partner Offer &amp; Student Deals
            </p>
            <p className="text-xs text-[hsl(var(--muted-foreground))]">
              Check out curated offers — every visit helps keep Nexora 100% free.
            </p>
          </div>
        </div>
        <span className="inline-flex shrink-0 items-center gap-1.5 rounded-xl bg-[hsl(var(--primary))] px-4 py-2 text-xs font-bold text-[hsl(var(--primary-foreground))] shadow-xs transition-transform group-hover:scale-[1.02]">
          Explore Offer <ExternalLink size={13} />
        </span>
      </a>
    </div>
  );
}
