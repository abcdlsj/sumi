import { useRef } from "react";
import { act, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useEdgeSwipeBack, useSwipeDownDismiss } from "./mobileGestures";

function touchEvent(type: string, x: number, y: number): Event {
  const ev = new Event(type, { bubbles: true, cancelable: true }) as Event & {
    touches: Array<{ clientX: number; clientY: number }>;
  };
  ev.touches = type === "touchend" || type === "touchcancel" ? [] : [{ clientX: x, clientY: y }];
  return ev;
}

function EdgeSwipeHarness({ enabled, onBack }: { enabled: boolean; onBack: () => void }) {
  const ref = useRef<HTMLDivElement | null>(null);
  const underlayRef = useRef<HTMLDivElement | null>(null);
  useEdgeSwipeBack(ref, { enabled, onBack, underlayRef });
  return (
    <div>
      <div ref={underlayRef} data-testid="underlay">home</div>
      <div ref={ref} data-testid="pane">
        <div data-testid="inner">content</div>
      </div>
    </div>
  );
}

function LightboxSwipeHarness({
  enabled,
  onDismiss,
  onSwipeLeft,
  onSwipeRight,
}: {
  enabled: boolean;
  onDismiss: () => void;
  onSwipeLeft?: () => void;
  onSwipeRight?: () => void;
}) {
  const overlayRef = useRef<HTMLDivElement | null>(null);
  const contentRef = useRef<HTMLDivElement | null>(null);
  useSwipeDownDismiss(overlayRef, contentRef, { enabled, onDismiss, onSwipeLeft, onSwipeRight });
  return (
    <div ref={overlayRef} data-testid="overlay">
      <div ref={contentRef} data-testid="content">
        <img alt="preview" />
      </div>
    </div>
  );
}

describe("mobileGestures", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("triggers onBack when swiping right from the left edge", () => {
    const onBack = vi.fn();
    const { getByTestId } = render(<EdgeSwipeHarness enabled onBack={onBack} />);
    const pane = getByTestId("pane");
    const underlay = getByTestId("underlay");

    expect(pane.style.transform).toBe("translate3d(0, 0, 0)");

    act(() => {
      pane.dispatchEvent(touchEvent("touchstart", 12, 200));
      pane.dispatchEvent(touchEvent("touchmove", 45, 205));
      pane.dispatchEvent(touchEvent("touchmove", 150, 210));
    });

    expect(pane.style.transform).toBe("translate3d(138px, 0, 0)");
    expect(underlay.style.transform).toContain("translate3d(-");

    act(() => {
      pane.dispatchEvent(touchEvent("touchend", 150, 210));
    });

    expect(onBack).not.toHaveBeenCalled();
    act(() => {
      vi.advanceTimersByTime(200);
    });
    expect(onBack).toHaveBeenCalledTimes(1);
  });

  it("ignores touches starting away from the left edge", () => {
    const onBack = vi.fn();
    const { getByTestId } = render(<EdgeSwipeHarness enabled onBack={onBack} />);
    const pane = getByTestId("pane");

    act(() => {
      pane.dispatchEvent(touchEvent("touchstart", 80, 200));
      pane.dispatchEvent(touchEvent("touchmove", 220, 204));
      pane.dispatchEvent(touchEvent("touchend", 220, 204));
      vi.advanceTimersByTime(300);
    });

    expect(onBack).not.toHaveBeenCalled();
  });

  it("does not fire when disabled (e.g. desktop viewport)", () => {
    const onBack = vi.fn();
    const { getByTestId } = render(<EdgeSwipeHarness enabled={false} onBack={onBack} />);
    const pane = getByTestId("pane");

    act(() => {
      pane.dispatchEvent(touchEvent("touchstart", 8, 200));
      pane.dispatchEvent(touchEvent("touchmove", 180, 200));
      pane.dispatchEvent(touchEvent("touchend", 180, 200));
      vi.advanceTimersByTime(300);
    });

    expect(onBack).not.toHaveBeenCalled();
  });

  it("ignores vertical scrolling starting near the left edge", () => {
    const onBack = vi.fn();
    const { getByTestId } = render(<EdgeSwipeHarness enabled onBack={onBack} />);
    const pane = getByTestId("pane");

    act(() => {
      pane.dispatchEvent(touchEvent("touchstart", 10, 200));
      pane.dispatchEvent(touchEvent("touchmove", 14, 240));
      pane.dispatchEvent(touchEvent("touchmove", 140, 260));
      pane.dispatchEvent(touchEvent("touchend", 140, 260));
      vi.advanceTimersByTime(300);
    });

    expect(onBack).not.toHaveBeenCalled();
  });

  it("dismisses lightbox on downward swipe and navigates on horizontal swipe", () => {
    const onDismiss = vi.fn();
    const onSwipeLeft = vi.fn();
    const onSwipeRight = vi.fn();
    const { getByTestId } = render(
      <LightboxSwipeHarness enabled onDismiss={onDismiss} onSwipeLeft={onSwipeLeft} onSwipeRight={onSwipeRight} />,
    );
    const overlay = getByTestId("overlay");

    act(() => {
      overlay.dispatchEvent(touchEvent("touchstart", 200, 150));
      overlay.dispatchEvent(touchEvent("touchmove", 100, 154));
      overlay.dispatchEvent(touchEvent("touchend", 100, 154));
    });
    expect(onSwipeLeft).toHaveBeenCalledTimes(1);
    expect(onDismiss).not.toHaveBeenCalled();

    act(() => {
      overlay.dispatchEvent(touchEvent("touchstart", 200, 150));
      overlay.dispatchEvent(touchEvent("touchmove", 205, 190));
      overlay.dispatchEvent(touchEvent("touchmove", 206, 280));
      overlay.dispatchEvent(touchEvent("touchend", 206, 280));
      vi.advanceTimersByTime(200);
    });
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });
});
