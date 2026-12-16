import { afterEach, describe, expect, it, vi } from "vitest";
import { installMobileViewportSync } from "./mobile";

describe("installMobileViewportSync", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    document.documentElement.style.removeProperty("--vvh");
    document.documentElement.style.removeProperty("--vvt");
    delete document.documentElement.dataset.keyboardOpen;
  });

  it("syncs --vvh, --vvt, and data-keyboard-open from visualViewport on mobile and clears on desktop", () => {
    let isMobile = true;
    vi.stubGlobal(
      "matchMedia",
      vi.fn().mockImplementation(() => ({
        matches: isMobile,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      })),
    );
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      cb(0);
      return 1;
    });
    vi.stubGlobal("cancelAnimationFrame", vi.fn());
    const scrollToSpy = vi.spyOn(window, "scrollTo").mockImplementation(() => {});

    const listeners = new Map<string, Set<EventListener>>();
    const vv = {
      height: 844,
      offsetTop: 0,
      addEventListener: (type: string, fn: EventListener) => {
        if (!listeners.has(type)) listeners.set(type, new Set());
        listeners.get(type)!.add(fn);
      },
      removeEventListener: (type: string, fn: EventListener) => {
        listeners.get(type)?.delete(fn);
      },
    };
    Object.defineProperty(window, "innerHeight", { value: 844, configurable: true });
    Object.defineProperty(window, "visualViewport", { value: vv, configurable: true });

    const cleanup = installMobileViewportSync();
    expect(document.documentElement.style.getPropertyValue("--vvh")).toBe("844px");
    expect(document.documentElement.style.getPropertyValue("--vvt")).toBe("0px");
    expect(document.documentElement.dataset.keyboardOpen).toBeUndefined();

    // Keyboard opens: visualViewport shrinks and iOS nudges offsetTop.
    vv.height = 508;
    vv.offsetTop = 24;
    listeners.get("resize")?.forEach((fn) => fn(new Event("resize")));

    expect(document.documentElement.style.getPropertyValue("--vvh")).toBe("508px");
    expect(document.documentElement.style.getPropertyValue("--vvt")).toBe("24px");
    expect(document.documentElement.dataset.keyboardOpen).toBe("true");

    // Switching back to desktop clears mobile viewport vars.
    isMobile = false;
    listeners.get("resize")?.forEach((fn) => fn(new Event("resize")));
    expect(document.documentElement.style.getPropertyValue("--vvh")).toBe("");
    expect(document.documentElement.style.getPropertyValue("--vvt")).toBe("");
    expect(document.documentElement.dataset.keyboardOpen).toBeUndefined();

    cleanup();
    scrollToSpy.mockRestore();
  });
});
