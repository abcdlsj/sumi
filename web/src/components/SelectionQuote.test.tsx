import { fireEvent, render, screen } from "@testing-library/react";
import { useRef } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { appendQuoteToDraft, formatQuoteMarkdown, SelectionQuotePopover } from "./SelectionQuote";

function Harness({ onQuote, disabled = false }: { onQuote: (t: string) => void; disabled?: boolean }) {
  const ref = useRef<HTMLDivElement | null>(null);
  return (
    <div ref={ref}>
      <SelectionQuotePopover containerRef={ref} onQuote={onQuote} disabled={disabled} />
      <div data-quote-source="true" className="md">
        <p data-testid="msg-text">First line of message</p>
      </div>
      <div data-testid="outside-text">Header text outside quote source</div>
    </div>
  );
}

afterEach(() => {
  vi.restoreAllMocks();
  window.getSelection()?.removeAllRanges();
});

describe("SelectionQuote", () => {
  it("formats single-line and multi-line selections as markdown blockquotes", () => {
    expect(formatQuoteMarkdown("hello world")).toBe("> hello world\n\n");
    expect(formatQuoteMarkdown("line 1\n\nline 2")).toBe("> line 1\n>\n> line 2\n\n");
    expect(formatQuoteMarkdown("   ")).toBe("");
  });

  it("appends quotes cleanly to empty and non-empty drafts", () => {
    expect(appendQuoteToDraft("", "quoted")).toBe("> quoted\n\n");
    expect(appendQuoteToDraft("My reply", "quoted")).toBe("My reply\n\n> quoted\n\n");
  });

  it("shows floating Quote button for message text selections and invokes onQuote", async () => {
    const onQuote = vi.fn();
    render(<Harness onQuote={onQuote} />);

    const textNode = screen.getByTestId("msg-text").firstChild!;
    const range = document.createRange();
    range.setStart(textNode, 0);
    range.setEnd(textNode, 10);
    range.getBoundingClientRect = () =>
      ({ left: 100, top: 120, right: 220, bottom: 140, width: 120, height: 20, x: 100, y: 120, toJSON: () => ({}) }) as DOMRect;

    const sel = window.getSelection()!;
    sel.removeAllRanges();
    sel.addRange(range);

    fireEvent.mouseUp(document);
    const btn = await screen.findByRole("button", { name: "Quote selection" });
    const toolbar = screen.getByRole("group", { name: "Selection actions" });
    expect(toolbar.parentElement).toBe(document.body);
    expect(toolbar.closest(".md")).toBeNull();
    fireEvent.click(btn);

    expect(onQuote).toHaveBeenCalledWith("First line");
    expect(screen.queryByRole("button", { name: "Quote selection" })).toBeNull();
  });

  it("ignores selections outside data-quote-source containers", () => {
    const onQuote = vi.fn();
    render(<Harness onQuote={onQuote} />);

    const textNode = screen.getByTestId("outside-text").firstChild!;
    const range = document.createRange();
    range.setStart(textNode, 0);
    range.setEnd(textNode, 6);
    range.getBoundingClientRect = () =>
      ({ left: 100, top: 120, right: 200, bottom: 140, width: 100, height: 20, x: 100, y: 120, toJSON: () => ({}) }) as DOMRect;

    const sel = window.getSelection()!;
    sel.removeAllRanges();
    sel.addRange(range);

    fireEvent.mouseUp(document);
    expect(screen.queryByRole("button", { name: "Quote selection" })).toBeNull();
  });
});
