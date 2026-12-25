import { useEffect, useState, useCallback } from "react";

interface BeforeInstallPromptEvent extends Event {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: "accepted" | "dismissed"; platform: string }>;
}

const INSTALLED_KEY = "nexora_pwa_installed";
const PROMPT_SEEN_KEY = "nexora_pwa_prompt_seen";

// Module-level shared state so header button & first-visit prompt stay in sync
let sharedDeferredPrompt: BeforeInstallPromptEvent | null = null;
let sharedIsInstalled = false;
let sharedPromptSeen = false;
let sharedIosGuideOpen = false;
let listenersInitialized = false;
const subscribers = new Set<() => void>();

function notify() {
  subscribers.forEach((cb) => cb());
}

function detectStandalone(): boolean {
  if (typeof window === "undefined") return false;
  try {
    if (window.matchMedia?.("(display-mode: standalone)").matches) return true;
    if ((window.navigator as Navigator & { standalone?: boolean }).standalone === true) return true;
    if (document.referrer?.startsWith("android-app://")) return true;
    if (localStorage.getItem(INSTALLED_KEY) === "1") return true;
  } catch {
    // Ignore storage/matchMedia errors
  }
  return false;
}

function detectPromptSeen(): boolean {
  if (typeof window === "undefined") return true;
  try {
    return localStorage.getItem(PROMPT_SEEN_KEY) === "1";
  } catch {
    return true;
  }
}

export function detectIsIos(): boolean {
  if (typeof window === "undefined") return false;
  const ua = window.navigator.userAgent || "";
  return /iPad|iPhone|iPod/.test(ua) && !(window as unknown as { MSStream?: unknown }).MSStream;
}

function initListeners() {
  if (listenersInitialized || typeof window === "undefined") return;
  listenersInitialized = true;

  sharedIsInstalled = detectStandalone();
  sharedPromptSeen = detectPromptSeen();

  // If the user is already running as an installed app, persist that flag
  if (sharedIsInstalled) {
    try {
      localStorage.setItem(INSTALLED_KEY, "1");
      localStorage.setItem(PROMPT_SEEN_KEY, "1");
    } catch {}
  }

  window.addEventListener("beforeinstallprompt", (event: Event) => {
    event.preventDefault();
    sharedDeferredPrompt = event as BeforeInstallPromptEvent;
    notify();
  });

  window.addEventListener("appinstalled", () => {
    sharedDeferredPrompt = null;
    sharedIsInstalled = true;
    sharedPromptSeen = true;
    sharedIosGuideOpen = false;
    try {
      localStorage.setItem(INSTALLED_KEY, "1");
      localStorage.setItem(PROMPT_SEEN_KEY, "1");
    } catch {}
    notify();
  });

  // React to display-mode changes (e.g., user opens installed window)
  const mq = window.matchMedia?.("(display-mode: standalone)");
  if (mq?.addEventListener) {
    mq.addEventListener("change", (e) => {
      if (e.matches) {
        sharedIsInstalled = true;
        sharedPromptSeen = true;
        sharedDeferredPrompt = null;
        try {
          localStorage.setItem(INSTALLED_KEY, "1");
          localStorage.setItem(PROMPT_SEEN_KEY, "1");
        } catch {}
        notify();
      }
    });
  }
}

export function usePwaInstall() {
  initListeners();

  const [, setTick] = useState(0);
  useEffect(() => {
    const cb = () => setTick((t) => t + 1);
    subscribers.add(cb);
    return () => {
      subscribers.delete(cb);
    };
  }, []);

  const isIos = detectIsIos();
  const canPromptNative = sharedDeferredPrompt !== null;
  const isInstalled = sharedIsInstalled;
  const isFirstVisit = !sharedPromptSeen && !sharedIsInstalled;
  const canShowInstallButton = !sharedIsInstalled && (canPromptNative || isIos);

  const dismissFirstVisitPrompt = useCallback(() => {
    sharedPromptSeen = true;
    try {
      localStorage.setItem(PROMPT_SEEN_KEY, "1");
    } catch {}
    notify();
  }, []);

  const setIosGuideOpen = useCallback((open: boolean) => {
    sharedIosGuideOpen = open;
    if (open) {
      sharedPromptSeen = true;
      try {
        localStorage.setItem(PROMPT_SEEN_KEY, "1");
      } catch {}
    }
    notify();
  }, []);

  const triggerInstall = useCallback(async (): Promise<"accepted" | "dismissed" | "ios" | "unavailable"> => {
    sharedPromptSeen = true;
    try {
      localStorage.setItem(PROMPT_SEEN_KEY, "1");
    } catch {}

    if (sharedDeferredPrompt) {
      const promptEvent = sharedDeferredPrompt;
      sharedDeferredPrompt = null;
      notify();
      await promptEvent.prompt();
      const choice = await promptEvent.userChoice;
      if (choice.outcome === "accepted") {
        sharedIsInstalled = true;
        try {
          localStorage.setItem(INSTALLED_KEY, "1");
        } catch {}
      }
      notify();
      return choice.outcome;
    }

    if (detectIsIos() && !sharedIsInstalled) {
      sharedIosGuideOpen = true;
      notify();
      return "ios";
    }

    notify();
    return "unavailable";
  }, []);

  return {
    isInstalled,
    isFirstVisit,
    isIos,
    canPromptNative,
    canShowInstallButton,
    iosGuideOpen: sharedIosGuideOpen,
    setIosGuideOpen,
    triggerInstall,
    dismissFirstVisitPrompt,
  };
}
