import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TooltipHost } from "./TooltipHost";

function pointerOver(el: Element, pointerType = "mouse") {
  const ev = new MouseEvent("pointerover", { bubbles: true, cancelable: true });
  Object.defineProperty(ev, "pointerType", { value: pointerType });
  el.dispatchEvent(ev);
}

function pointerOut(el: Element, relatedTarget: EventTarget | null = null) {
  const ev = new MouseEvent("pointerout", { bubbles: true, cancelable: true, relatedTarget });
  el.dispatchEvent(ev);
}

describe("TooltipHost", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("replaces native title with a Sumi-styled tooltip on mouse hover and restores title on leave", () => {
    render(
      <>
        <button title="Search in conversation (⌘F)">Search</button>
        <TooltipHost />
      </>,
    );
    const btn = screen.getByRole("button", { name: "Search" });

    pointerOver(btn, "mouse");
    // Native title is immediately suppressed so the browser won't pop up an OS tooltip
    expect(btn.getAttribute("title")).toBeNull();
    expect(screen.queryByRole("tooltip")).toBeNull();

    act(() => {
      vi.advanceTimersByTime(500);
    });
    expect(screen.queryByRole("tooltip")).toBeNull();

    act(() => {
      vi.advanceTimersByTime(260);
    });

    const tip = screen.getByRole("tooltip");
    expect(tip.textContent).toContain("Search in conversation");
    expect(tip.textContent).toContain("⌘F");

    act(() => {
      pointerOut(btn, document.body);
    });
    expect(screen.queryByRole("tooltip")).toBeNull();
    expect(btn.getAttribute("title")).toBe("Search in conversation (⌘F)");
  });

  it("ignores touch pointer events and dismisses immediately on click", () => {
    render(
      <>
        <button title="Pin channel">Pin</button>
        <TooltipHost />
      </>,
    );
    const btn = screen.getByRole("button", { name: "Pin" });

    pointerOver(btn, "touch");
    act(() => {
      vi.advanceTimersByTime(900);
    });
    expect(screen.queryByRole("tooltip")).toBeNull();
    expect(btn.getAttribute("title")).toBe("Pin channel");

    pointerOver(btn, "mouse");
    act(() => {
      vi.advanceTimersByTime(760);
    });
    expect(screen.getByRole("tooltip")).toBeTruthy();

    fireEvent.pointerDown(btn);
    expect(screen.queryByRole("tooltip")).toBeNull();
    expect(btn.getAttribute("title")).toBe("Pin channel");
  });
});
