import { useEffect, useState } from "react";

const MOBILE_QUERY = "(max-width: 767px)";

export function isMobileViewport(): boolean {
  return typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia(MOBILE_QUERY).matches;
}

/** True on desktop/pointer-fine environments where auto-focusing a composer won't unexpectedly pop a software keyboard. */
export function shouldAutoFocusComposer(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return true;
  return !window.matchMedia(MOBILE_QUERY).matches && !window.matchMedia("(pointer: coarse)").matches;
}

export function useIsMobile(): boolean {
  const [mobile, setMobile] = useState<boolean>(isMobileViewport);
  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const mq = window.matchMedia(MOBILE_QUERY);
    const onChange = () => setMobile(mq.matches);
    onChange();
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, []);
  return mobile;
}

/**
 * Keeps `--vvh` and `--vvt` synced to `window.visualViewport` on mobile viewports so
 * full-screen overlays (`fixed`) and chat composers stay flush above the iOS/Android
 * software keyboard even on first focus when `100dvh` does not shrink.
 */
export function installMobileViewportSync(): () => void {
  if (typeof window === "undefined" || !window.visualViewport) return () => {};
  const vv = window.visualViewport;
  const root = document.documentElement;
  let rafId = 0;
  let focusTimer = 0;

  const sync = () => {
    if (!isMobileViewport()) {
      root.style.removeProperty("--vvh");
      root.style.removeProperty("--vvt");
      delete root.dataset.keyboardOpen;
      return;
    }
    const height = Math.round(vv.height);
    const offsetTop = Math.max(0, Math.round(vv.offsetTop));
    if (height > 0) {
      root.style.setProperty("--vvh", `${height}px`);
    }
    root.style.setProperty("--vvt", `${offsetTop}px`);
    if (window.innerHeight - vv.height > 100) {
      root.dataset.keyboardOpen = "true";
    } else {
      delete root.dataset.keyboardOpen;
    }
    if (window.scrollY !== 0) {
      window.scrollTo(0, 0);
    }
  };

  const scheduleSync = () => {
    if (rafId) window.cancelAnimationFrame(rafId);
    rafId = window.requestAnimationFrame(() => {
      rafId = 0;
      sync();
    });
  };

  const onFocusChange = (e: FocusEvent) => {
    const target = e.target;
    if (!(target instanceof HTMLElement)) return;
    if (target.tagName !== "TEXTAREA" && target.tagName !== "INPUT" && !target.isContentEditable) return;
    scheduleSync();
    window.clearTimeout(focusTimer);
    focusTimer = window.setTimeout(sync, 250);
  };

  sync();
  vv.addEventListener("resize", scheduleSync);
  vv.addEventListener("scroll", scheduleSync);
  window.addEventListener("resize", scheduleSync);
  window.addEventListener("orientationchange", scheduleSync);
  document.addEventListener("focusin", onFocusChange, true);
  document.addEventListener("focusout", onFocusChange, true);

  return () => {
    if (rafId) window.cancelAnimationFrame(rafId);
    window.clearTimeout(focusTimer);
    vv.removeEventListener("resize", scheduleSync);
    vv.removeEventListener("scroll", scheduleSync);
    window.removeEventListener("resize", scheduleSync);
    window.removeEventListener("orientationchange", scheduleSync);
    document.removeEventListener("focusin", onFocusChange, true);
    document.removeEventListener("focusout", onFocusChange, true);
  };
}
