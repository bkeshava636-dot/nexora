interface AdBannerProps {
  zoneId?: string;
  className?: string;
}

/**
 * Reusable ad banner container for Monetag / third-party banner placements.
 * Automatically suppressed on /admin and /login routes.
 */
export function AdBanner({
  zoneId,
  className = "my-6 mx-auto w-full max-w-5xl rounded-2xl border border-[hsl(var(--border))] bg-[hsl(var(--card)/.5)] p-1.5 sm:p-3 text-center",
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
      <div className="mb-1 text-[10px] font-medium uppercase tracking-wider text-[hsl(var(--muted-foreground)/.7)]">
        Advertisement
      </div>
      <div
        className="flex min-h-[90px] w-full items-center justify-center rounded-xl bg-[hsl(var(--muted)/.25)]"
        data-monetag-slot={zoneId || "banner"}
      />
    </div>
  );
}
