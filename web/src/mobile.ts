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
