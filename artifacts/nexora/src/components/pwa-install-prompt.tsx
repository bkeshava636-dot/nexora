import { useEffect, useState } from "react";
import { useLocation } from "wouter";
import { Download, Share, PlusSquare, Smartphone, X } from "lucide-react";
import { usePwaInstall } from "@/hooks/use-pwa-install";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";

export function PwaInstallPrompt() {
  const [location] = useLocation();
  const {
    isInstalled,
    isFirstVisit,
    canPromptNative,
    isIos,
    iosGuideOpen,
    setIosGuideOpen,
    triggerInstall,
    dismissFirstVisitPrompt,
  } = usePwaInstall();

  const [ready, setReady] = useState(false);

  const isExcludedRoute =
    location.startsWith("/admin") || location.startsWith("/login");

  // Wait briefly after initial paint so the prompt never stalls first load
  useEffect(() => {
    if (!isFirstVisit || isInstalled || isExcludedRoute) {
      setReady(false);
      return;
    }
    const timer = window.setTimeout(() => setReady(true), 1500);
    return () => window.clearTimeout(timer);
  }, [isFirstVisit, isInstalled, isExcludedRoute]);

  const showFirstVisitCard =
    ready &&
    !isInstalled &&
    isFirstVisit &&
    !isExcludedRoute &&
    (canPromptNative || isIos);

  return (
    <>
      {showFirstVisitCard && (
        <aside
          aria-label="Install Nexora App"
          className="fixed bottom-20 left-4 right-4 z-40 mx-auto max-w-md sm:bottom-5 sm:left-6 sm:right-auto"
          data-testid="pwa-install-popup"
        >
          <div className="rounded-2xl border border-[hsl(var(--border))] bg-[hsl(var(--card))] p-4 shadow-xl backdrop-blur-md">
            <div className="flex items-start gap-3">
              <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-[hsl(var(--secondary))] text-[hsl(var(--secondary-foreground))] shadow-xs">
                <Smartphone size={20} />
              </div>
              <div className="min-w-0 flex-1">
                <p className="text-sm font-bold text-[hsl(var(--foreground))]">
                  Download Nexora App?
                </p>
                <p className="mt-1 text-xs leading-relaxed text-[hsl(var(--muted-foreground))]">
                  Install Nexora on your device for faster loading, smooth access, and offline-ready notes.
                </p>
                <div className="mt-3 flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    onClick={() => {
                      void triggerInstall("popup");
                    }}
                    className="focus-ring inline-flex items-center gap-1.5 rounded-xl bg-[hsl(var(--primary))] px-3.5 py-2 text-xs font-bold text-[hsl(var(--primary-foreground))] shadow-xs transition-opacity hover:opacity-90 cursor-pointer"
                    data-testid="button-pwa-popup-install"
                  >
                    <Download size={14} /> Download App
                  </button>
                  <button
                    type="button"
                    onClick={dismissFirstVisitPrompt}
                    className="focus-ring rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--card))] px-3 py-2 text-xs font-semibold text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--muted))] cursor-pointer"
                    data-testid="button-pwa-popup-dismiss"
                  >
                    Not now
                  </button>
                </div>
              </div>
              <button
                type="button"
                onClick={dismissFirstVisitPrompt}
                aria-label="Close install prompt"
                className="focus-ring rounded-lg p-1 text-[hsl(var(--muted-foreground))] hover:text-[hsl(var(--foreground))] cursor-pointer"
              >
                <X size={15} />
              </button>
            </div>
          </div>
        </aside>
      )}

      {/* iOS Safari Add to Home Screen Guide */}
      <Dialog open={iosGuideOpen} onOpenChange={setIosGuideOpen}>
        <DialogContent className="sm:max-w-sm">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2 text-base">
              <Smartphone size={18} className="text-[hsl(var(--primary))]" />
              Install Nexora on iPhone / iPad
            </DialogTitle>
            <DialogDescription className="text-xs">
              Follow these two quick steps in Safari to add Nexora to your home screen:
            </DialogDescription>
          </DialogHeader>
          <ol className="mt-2 space-y-3 text-xs text-[hsl(var(--foreground))]">
            <li className="flex items-center gap-3 rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--muted)/.35)] p-3">
              <Share size={18} className="shrink-0 text-[hsl(var(--primary))]" />
              <span>
                Tap the <strong>Share</strong> button in Safari&apos;s toolbar.
              </span>
            </li>
            <li className="flex items-center gap-3 rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--muted)/.35)] p-3">
              <PlusSquare size={18} className="shrink-0 text-[hsl(var(--primary))]" />
              <span>
                Scroll down and tap <strong>Add to Home Screen</strong>.
              </span>
            </li>
          </ol>
          <div className="mt-3 flex justify-end">
            <button
              type="button"
              onClick={() => setIosGuideOpen(false)}
              className="focus-ring rounded-xl bg-[hsl(var(--primary))] px-4 py-2 text-xs font-bold text-[hsl(var(--primary-foreground))] cursor-pointer"
            >
              Got it
            </button>
          </div>
        </DialogContent>
      </Dialog>
    </>
  );
}
