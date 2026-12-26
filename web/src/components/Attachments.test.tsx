import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Attachment } from "../api";
import { clearAllDraftsForTests, readDraft, writeDraft } from "../drafts";
import { resetLayers } from "../layers";
import { installWindowCloseHandler } from "../shell";
import {
  formatAttachmentPlaceholder,
  insertAttachmentPlaceholders,
  isAudio,
  isVideo,
  MessageAttachments,
  removeAttachmentPlaceholder,
} from "./Attachments";

const img1: Attachment = {
  id: "att-1",
  space_id: "s",
  uploader_member_id: "m1",
  name: "diagram.png",
  media_type: "image/png",
  size_bytes: 2048,
  created_at: "2026-11-20T10:00:00Z",
};

const img2: Attachment = {
  id: "att-2",
  space_id: "s",
  uploader_member_id: "m1",
  name: "architecture.png",
  media_type: "image/png",
  size_bytes: 4096,
  created_at: "2026-11-20T10:01:00Z",
};

const doc: Attachment = {
  id: "att-3",
  space_id: "s",
  uploader_member_id: "m1",
  name: "notes.md",
  media_type: "text/markdown",
  size_bytes: 128,
  created_at: "2026-11-20T10:02:00Z",
};

afterEach(() => {
  vi.restoreAllMocks();
  resetLayers();
  sessionStorage.clear();
});

describe("MessageAttachments", () => {
  it("opens an image in a lightbox dialog, supports gallery navigation and zoom, and closes on Escape", () => {
    render(<MessageAttachments spaceSlug="studio" attachments={[img1, img2]} />);

    fireEvent.click(screen.getByRole("button", { name: "Preview diagram.png" }));
    const dialog = screen.getByRole("dialog", { name: "diagram.png" });
    expect(dialog).toBeTruthy();
    expect(within(dialog).getByText("1 / 2")).toBeTruthy();
    expect(within(dialog).getByRole("link", { name: /Download/ }).getAttribute("href")).toBe("/api/v1/spaces/studio/attachments/att-1");

    fireEvent.keyDown(window, { key: "ArrowRight" });
    expect(screen.getByRole("dialog", { name: "architecture.png" })).toBeTruthy();
    expect(screen.getByText("2 / 2")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Zoom in" }));
    expect(screen.getByText("150%")).toBeTruthy();
    fireEvent.keyDown(window, { key: "0" });
    expect(screen.getByText("100%")).toBeTruthy();

    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("toggles fullscreen image preview via button and F key, and exits fullscreen on first Escape", () => {
    render(<MessageAttachments spaceSlug="studio" attachments={[img1, img2]} />);

    fireEvent.click(screen.getByRole("button", { name: "Preview diagram.png" }));
    const dialog = screen.getByRole("dialog", { name: "diagram.png" });
    expect(dialog.getAttribute("data-fullscreen")).toBeNull();

    // Enter fullscreen via button.
    fireEvent.click(within(dialog).getByRole("button", { name: "Enter fullscreen" }));
    expect(dialog.getAttribute("data-fullscreen")).toBe("true");
    expect(within(dialog).getByRole("button", { name: "Exit fullscreen" })).toBeTruthy();

    // First Escape exits fullscreen while keeping the lightbox open.
    fireEvent.keyDown(window, { key: "Escape" });
    expect(dialog.getAttribute("data-fullscreen")).toBeNull();
    expect(screen.getByRole("dialog", { name: "diagram.png" })).toBeTruthy();

    // Toggle fullscreen with F key, then exit with F key.
    fireEvent.keyDown(window, { key: "f" });
    expect(dialog.getAttribute("data-fullscreen")).toBe("true");
    fireEvent.keyDown(window, { key: "f" });
    expect(dialog.getAttribute("data-fullscreen")).toBeNull();

    // Escape now closes the lightbox.
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("pans smoothly without transition lag, clamps pan within stage bounds, and ignores backdrop click after drag", () => {
    render(<MessageAttachments spaceSlug="studio" attachments={[img1]} />);

    fireEvent.click(screen.getByRole("button", { name: "Preview diagram.png" }));
    const dialog = screen.getByRole("dialog", { name: "diagram.png" });
    const stage = dialog.querySelector('[data-lightbox-stage="true"]') as HTMLDivElement;
    const img = within(dialog).getByAltText("diagram.png") as HTMLImageElement;

    // Mock layout dimensions: 1000x800 stage, 800x600 image at 1x.
    Object.defineProperty(stage, "clientWidth", { configurable: true, value: 1000 });
    Object.defineProperty(stage, "clientHeight", { configurable: true, value: 800 });
    vi.spyOn(stage, "getBoundingClientRect").mockReturnValue({
      left: 0,
      top: 0,
      right: 1000,
      bottom: 800,
      width: 1000,
      height: 800,
      x: 0,
      y: 0,
      toJSON: () => {},
    });
    Object.defineProperty(img, "offsetWidth", { configurable: true, value: 800 });
    Object.defineProperty(img, "offsetHeight", { configurable: true, value: 600 });

    // Zoom to 2x (scaled image: 1600x1200 -> maxX = 300, maxY = 200).
    fireEvent.click(within(dialog).getByRole("button", { name: "Zoom in" }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Zoom in" }));
    expect(within(dialog).getByText("200%")).toBeTruthy();
    expect(img.style.cursor).toBe("grab");

    // Drag beyond bounds: should clamp to (300, -200) with no transition lag and grabbing cursor.
    fireEvent.pointerDown(stage, { pointerId: 1, pointerType: "mouse", button: 0, clientX: 500, clientY: 400 });
    expect(img.style.cursor).toBe("grabbing");
    expect(img.style.transition).toBe("none");

    fireEvent.pointerMove(stage, { pointerId: 1, pointerType: "mouse", clientX: 1100, clientY: -200 });
    expect(img.style.transform).toBe("translate3d(300px, -200px, 0) scale(2)");

    fireEvent.pointerUp(stage, { pointerId: 1, pointerType: "mouse", clientX: 1100, clientY: -200 });
    expect(img.style.cursor).toBe("grab");

    // Synthetic click on stage right after a drag must not close the lightbox.
    fireEvent.click(stage);
    expect(screen.getByRole("dialog", { name: "diagram.png" })).toBeTruthy();

    // Zooming out to 150% (scaled image: 1200x900 -> maxX = 100, maxY = 50) re-clamps pan.
    fireEvent.click(within(dialog).getByRole("button", { name: "Zoom out" }));
    expect(within(dialog).getByText("150%")).toBeTruthy();
    expect(img.style.transform).toBe("translate3d(100px, -50px, 0) scale(1.5)");

    // Plain click on empty stage backdrop closes the lightbox.
    fireEvent.click(stage);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("zooms toward the cursor on wheel and double-click without jumping to max scale on small trackpad deltas", () => {
    render(<MessageAttachments spaceSlug="studio" attachments={[img1]} />);

    fireEvent.click(screen.getByRole("button", { name: "Preview diagram.png" }));
    const dialog = screen.getByRole("dialog", { name: "diagram.png" });
    const stage = dialog.querySelector('[data-lightbox-stage="true"]') as HTMLDivElement;
    const img = within(dialog).getByAltText("diagram.png") as HTMLImageElement;

    Object.defineProperty(stage, "clientWidth", { configurable: true, value: 1000 });
    Object.defineProperty(stage, "clientHeight", { configurable: true, value: 800 });
    vi.spyOn(stage, "getBoundingClientRect").mockReturnValue({
      left: 0,
      top: 0,
      right: 1000,
      bottom: 800,
      width: 1000,
      height: 800,
      x: 0,
      y: 0,
      toJSON: () => {},
    });
    Object.defineProperty(img, "offsetWidth", { configurable: true, value: 800 });
    Object.defineProperty(img, "offsetHeight", { configurable: true, value: 600 });

    // Small trackpad wheel delta should zoom gently, not jump by 25%.
    fireEvent.wheel(stage, { deltaY: -10, clientX: 700, clientY: 400 });
    expect(within(dialog).getByText("102%")).toBeTruthy();
    expect(img.style.transition).toBe("none");

    // Reset, then double-click near right side (clientX=700, dx=+200 from center 500) -> zooms to 250% anchored toward right.
    fireEvent.keyDown(window, { key: "0" });
    fireEvent.doubleClick(img, { clientX: 700, clientY: 400 });
    expect(within(dialog).getByText("250%")).toBeTruthy();
    // dx=200, ratio=2.5 => nextX = 200 - 200*2.5 = -300 (within maxX = (800*2.5 - 1000)/2 = 500).
    expect(img.style.transform).toBe("translate3d(-300px, 0px, 0) scale(2.5)");

    // Second double-click resets back to 100%.
    fireEvent.doubleClick(img, { clientX: 700, clientY: 400 });
    expect(within(dialog).getByText("100%")).toBeTruthy();
    expect(img.style.transform).toBe("translate3d(0px, 0px, 0) scale(1)");
  });

  it("supports 1:1 actual pixel zoom and dynamic max scale for tall annotated comparison images", () => {
    render(<MessageAttachments spaceSlug="studio" attachments={[img1]} />);

    fireEvent.click(screen.getByRole("button", { name: "Preview diagram.png" }));
    const dialog = screen.getByRole("dialog", { name: "diagram.png" });
    const stage = dialog.querySelector('[data-lightbox-stage="true"]') as HTMLDivElement;
    const img = within(dialog).getByAltText("diagram.png") as HTMLImageElement;

    // Simulate a tall 1200x4800 annotated comparison image fitted to 200x800 in a 1200x800 stage (actual ratio = 6x).
    Object.defineProperty(stage, "clientWidth", { configurable: true, value: 1200 });
    Object.defineProperty(stage, "clientHeight", { configurable: true, value: 800 });
    vi.spyOn(stage, "getBoundingClientRect").mockReturnValue({
      left: 0,
      top: 0,
      right: 1200,
      bottom: 800,
      width: 1200,
      height: 800,
      x: 0,
      y: 0,
      toJSON: () => {},
    });
    Object.defineProperty(img, "offsetWidth", { configurable: true, value: 200 });
    Object.defineProperty(img, "offsetHeight", { configurable: true, value: 800 });
    Object.defineProperty(img, "naturalWidth", { configurable: true, value: 1200 });
    Object.defineProperty(img, "naturalHeight", { configurable: true, value: 4800 });
    fireEvent.load(img);

    expect(within(dialog).getByText("1200×4800")).toBeTruthy();

    // Long images open in the fit-width scroll view; switch to the fitted view to zoom.
    expect(stage.dataset.scrollMode).toBe("true");
    fireEvent.keyDown(window, { key: "w" });
    expect(stage.dataset.scrollMode).toBeUndefined();

    // Clicking 1:1 jumps straight to 600% (1:1 native pixels), and clicking again returns to Fit (100%).
    const actualBtn = within(dialog).getByRole("button", { name: "Actual size (1:1)" });
    fireEvent.click(actualBtn);
    expect(within(dialog).getByText("600%")).toBeTruthy();
    expect(actualBtn.getAttribute("aria-pressed")).toBe("true");

    // Dynamic max scale allows zooming even past 800% to inspect fine annotations.
    fireEvent.click(within(dialog).getByRole("button", { name: "Zoom in" }));
    expect(within(dialog).getByText("810%")).toBeTruthy();

    // Pressing "1" returns to 1:1 (600%), and pressing "1" again returns to 100%.
    fireEvent.keyDown(window, { key: "1" });
    expect(within(dialog).getByText("600%")).toBeTruthy();
    fireEvent.keyDown(window, { key: "1" });
    expect(within(dialog).getByText("100%")).toBeTruthy();
  });

  it("shows long images at their own width in a scroll view instead of a fitted, blurry strip", () => {
    const { container } = render(<MessageAttachments spaceSlug="studio" attachments={[img1]} />);

    // Inline thumbnail: a 760x6990 capture shows its top part at a readable width.
    const thumb = container.querySelector('img[alt="diagram.png"]') as HTMLImageElement;
    Object.defineProperty(thumb, "naturalWidth", { configurable: true, value: 760 });
    Object.defineProperty(thumb, "naturalHeight", { configurable: true, value: 6990 });
    fireEvent.load(thumb);
    expect(thumb.className).toContain("object-top");
    expect(screen.getByText("Long image")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Preview diagram.png" }));
    const dialog = screen.getByRole("dialog", { name: "diagram.png" });
    const stage = dialog.querySelector('[data-lightbox-stage="true"]') as HTMLDivElement;
    const img = within(dialog).getByAltText("diagram.png") as HTMLImageElement;
    Object.defineProperty(img, "naturalWidth", { configurable: true, value: 760 });
    Object.defineProperty(img, "naturalHeight", { configurable: true, value: 6990 });
    fireEvent.load(img);

    const fitWidth = within(dialog).getByRole("button", { name: "Fit width" });
    expect(fitWidth.getAttribute("aria-pressed")).toBe("true");
    expect(stage.dataset.scrollMode).toBe("true");
    expect(img.style.transform).toBe("");

    // Plain wheel scrolls natively instead of zooming.
    const wheel = new WheelEvent("wheel", { deltaY: 120, bubbles: true, cancelable: true });
    stage.dispatchEvent(wheel);
    expect(wheel.defaultPrevented).toBe(false);
    expect(within(dialog).getByText("100%")).toBeTruthy();

    // W (or the button) switches back to the fitted view with zoom controls.
    fireEvent.keyDown(window, { key: "w" });
    expect(stage.dataset.scrollMode).toBeUndefined();
    expect(fitWidth.getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(fitWidth);
    expect(stage.dataset.scrollMode).toBe("true");
    fireEvent.keyDown(window, { key: "0" });
    expect(stage.dataset.scrollMode).toBeUndefined();
  });

  it("renders text and markdown attachments inline and opens the full preview modal from the preview button", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue({
      ok: true,
      text: async () => "# Release Notes\n\nAll checks passed.",
    } as Response);

    render(<MessageAttachments spaceSlug="studio" attachments={[doc]} />);

    // Inline preview renders immediately in the message stream without opening a modal.
    await waitFor(() => expect(screen.getByText("Release Notes")).toBeTruthy());
    expect(screen.getByText("All checks passed.")).toBeTruthy();
    expect(screen.queryByRole("dialog")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Collapse preview" }));
    expect(screen.getByText("Release Notes").closest("[hidden]")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Show preview" }));
    expect(screen.getByText("Release Notes").closest("[hidden]")).toBeNull();

    // Clicking the preview button opens the modal and reuses the loaded content.
    fireEvent.click(screen.getByRole("button", { name: "Preview notes.md" }));
    const dialog = await screen.findByRole("dialog", { name: "notes.md" });
    expect(within(dialog).getByText("Release Notes")).toBeTruthy();
    expect(within(dialog).getByText("All checks passed.")).toBeTruthy();
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("renders agent-uploaded images inline even when media_type is application/octet-stream", () => {
    const octetImg: Attachment = { ...img1, id: "att-octet", name: "agent-chart.png", media_type: "application/octet-stream" };
    render(<MessageAttachments spaceSlug="studio" attachments={[octetImg]} />);
    expect(screen.getByAltText("agent-chart.png")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Preview agent-chart.png" }));
    expect(screen.getByRole("dialog", { name: "agent-chart.png" })).toBeTruthy();
  });

  it("renders HTML attachments in a sandboxed preview iframe and switches to source code", async () => {
    const htmlDoc: Attachment = {
      id: "att-html",
      space_id: "s",
      uploader_member_id: "m1",
      name: "mockup.html",
      media_type: "text/html",
      size_bytes: 64,
      created_at: "2026-11-20T10:03:00Z",
    };
    const htmlSource = "<!doctype html><html><body><h1>Mockup</h1></body></html>";
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue({
      ok: true,
      text: async () => htmlSource,
    } as Response);

    render(<MessageAttachments spaceSlug="studio" attachments={[htmlDoc]} />);

    const inlineFrame = await screen.findByTitle("mockup.html");
    expect(inlineFrame.tagName).toBe("IFRAME");
    expect(inlineFrame.getAttribute("sandbox")).toBe("allow-scripts");
    expect(inlineFrame.getAttribute("srcdoc")).toBe(htmlSource);

    // Switch inline card to Code view.
    fireEvent.click(screen.getByRole("button", { name: "Code" }));
    expect(screen.queryByTitle("mockup.html")).toBeNull();
    expect(screen.getByText(/Mockup/)).toBeTruthy();

    // Expand to full modal and switch back to Preview.
    fireEvent.click(screen.getByRole("button", { name: "Preview mockup.html" }));
    const dialog = await screen.findByRole("dialog", { name: "mockup.html" });
    expect(within(dialog).getByText(/Mockup/)).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: "Preview" }));
    const modalFrame = within(dialog).getByTitle("mockup.html");
    expect(modalFrame.getAttribute("sandbox")).toBe("allow-scripts");
    expect(modalFrame.getAttribute("srcdoc")).toBe(htmlSource);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it("supports in-file search with match navigation, case sensitivity, and Escape layering in text/code preview", async () => {
    const logDoc: Attachment = {
      id: "att-log",
      space_id: "s",
      uploader_member_id: "m1",
      name: "server.log",
      media_type: "text/plain",
      size_bytes: 256,
      created_at: "2026-11-20T10:04:00Z",
    };
    vi.spyOn(globalThis, "fetch").mockResolvedValue({
      ok: true,
      text: async () => "INFO Booted\nERROR timeout connecting\nwarn retrying\nerror final failure",
    } as Response);

    render(<MessageAttachments spaceSlug="studio" attachments={[logDoc]} />);
    await waitFor(() => expect(screen.getByText(/INFO Booted/)).toBeTruthy());

    fireEvent.click(screen.getByRole("button", { name: "Preview server.log" }));
    const dialog = await screen.findByRole("dialog", { name: "server.log" });

    // Open search via Cmd+F.
    fireEvent.keyDown(window, { key: "f", metaKey: true });
    const searchInput = within(dialog).getByRole("textbox", { name: "Find in file" });
    expect(document.activeElement).toBe(searchInput);

    // Case-insensitive search matches both "ERROR" and "error".
    fireEvent.change(searchInput, { target: { value: "error" } });
    await waitFor(() => expect(within(dialog).getByText("1 / 2")).toBeTruthy());
    let marks = dialog.querySelectorAll("mark[data-doc-search-match]");
    expect(marks).toHaveLength(2);
    expect(marks[0].getAttribute("data-active")).toBe("true");

    // Navigate to next and wrap around.
    fireEvent.keyDown(searchInput, { key: "Enter" });
    await waitFor(() => expect(within(dialog).getByText("2 / 2")).toBeTruthy());
    marks = dialog.querySelectorAll("mark[data-doc-search-match]");
    expect(marks[1].getAttribute("data-active")).toBe("true");

    fireEvent.keyDown(searchInput, { key: "Enter", shiftKey: true });
    await waitFor(() => expect(within(dialog).getByText("1 / 2")).toBeTruthy());

    // Toggle case sensitivity -> only lowercase "error" matches.
    fireEvent.click(within(dialog).getByRole("button", { name: "Match case" }));
    await waitFor(() => expect(within(dialog).getByText("1 / 1")).toBeTruthy());

    // Non-matching query shows No matches.
    fireEvent.change(searchInput, { target: { value: "nonexistent" } });
    await waitFor(() => expect(within(dialog).getByText("No matches")).toBeTruthy());

    // First Escape closes search bar, keeping dialog open.
    fireEvent.keyDown(searchInput, { key: "Escape" });
    expect(within(dialog).queryByRole("textbox", { name: "Find in file" })).toBeNull();
    expect(screen.getByRole("dialog", { name: "server.log" })).toBeTruthy();

    // Second Escape closes the dialog.
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("highlights matches in Markdown preview and switches HTML preview to Code on search", async () => {
    const mdDoc: Attachment = {
      id: "att-md-search",
      space_id: "s",
      uploader_member_id: "m1",
      name: "guide.md",
      media_type: "text/markdown",
      size_bytes: 180,
      created_at: "2026-11-20T10:05:00Z",
    };
    vi.spyOn(globalThis, "fetch").mockResolvedValue({
      ok: true,
      text: async () => "# Sumi Guide\n\nUse `sumi read` before `sumi send`.\n\n```sh\nsumi status\n```",
    } as Response);

    render(<MessageAttachments spaceSlug="studio" attachments={[mdDoc]} />);
    await waitFor(() => expect(screen.getByText("Sumi Guide")).toBeTruthy());

    fireEvent.click(screen.getByRole("button", { name: "Preview guide.md" }));
    const dialog = await screen.findByRole("dialog", { name: "guide.md" });

    // Open search via desktop sumi:open-search event and verify it is intercepted.
    const openEvt = new CustomEvent("sumi:open-search", { cancelable: true });
    fireEvent(window, openEvt);
    expect(openEvt.defaultPrevented).toBe(true);

    const searchInput = await within(dialog).findByRole("textbox", { name: "Find in file" });
    fireEvent.change(searchInput, { target: { value: "sumi" } });

    // Matches heading ("Sumi"), two inline code blocks ("sumi read", "sumi send"), and fenced code ("sumi status").
    await waitFor(() => expect(within(dialog).getByText("1 / 4")).toBeTruthy());

    // Switching to Raw mode keeps the search open and highlights matches in raw markdown.
    fireEvent.click(within(dialog).getByRole("button", { name: "Raw" }));
    await waitFor(() => expect(within(dialog).getByText("1 / 4")).toBeTruthy());
  });

  it("switches HTML preview modal to Code view when triggering search", async () => {
    const htmlDoc: Attachment = {
      id: "att-html-search",
      space_id: "s",
      uploader_member_id: "m1",
      name: "page.html",
      media_type: "text/html",
      size_bytes: 80,
      created_at: "2026-11-20T10:06:00Z",
    };
    vi.spyOn(globalThis, "fetch").mockResolvedValue({
      ok: true,
      text: async () => "<html><body><h1>Alpha</h1><p>Alpha beta</p></body></html>",
    } as Response);

    render(<MessageAttachments spaceSlug="studio" attachments={[htmlDoc]} />);
    await screen.findByTitle("page.html");

    fireEvent.click(screen.getByRole("button", { name: "Preview page.html" }));
    const dialog = await screen.findByRole("dialog", { name: "page.html" });
    expect(within(dialog).getByTitle("page.html").tagName).toBe("IFRAME");

    // Clicking Search in HTML Preview automatically switches to Code mode.
    fireEvent.click(within(dialog).getByRole("button", { name: "Search in file" }));
    expect(within(dialog).queryByTitle("page.html")).toBeNull();
    const searchInput = within(dialog).getByRole("textbox", { name: "Find in file" });
    fireEvent.change(searchInput, { target: { value: "Alpha" } });
    await waitFor(() => expect(within(dialog).getByText("1 / 2")).toBeTruthy());
  });
});

describe("closing overlays with the window shortcut", () => {
  it("closes the image lightbox on ⌘W instead of hiding the window", async () => {
    sessionStorage.setItem("sumi.shell", "desktop");
    sessionStorage.setItem("sumi.desktop.control", "http://127.0.0.1:54321");
    sessionStorage.setItem("sumi.desktop.token", "tok-123");
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(JSON.stringify({ ok: true }), { status: 200 }));
    const cleanup = installWindowCloseHandler(window);

    render(<MessageAttachments spaceSlug="studio" attachments={[img1]} />);
    fireEvent.click(screen.getByRole("button", { name: "Preview diagram.png" }));
    expect(screen.getByRole("dialog", { name: "diagram.png" })).toBeTruthy();

    fireEvent.keyDown(window, { key: "w", metaKey: true });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(fetchSpy).not.toHaveBeenCalled();

    // With nothing left open the shortcut falls through to the window itself.
    fireEvent.keyDown(window, { key: "w", metaKey: true });
    await waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(1));
    cleanup();
  });

  it("restores the message stream scroll position if the browser resets scrollTop to 0 on lightbox close", async () => {
    const { container } = render(
      <div className="scroll-thin" data-testid="scroller">
        <MessageAttachments spaceSlug="studio" attachments={[img1]} />
      </div>,
    );
    const scroller = container.querySelector<HTMLDivElement>('[data-testid="scroller"]')!;
    Object.defineProperty(scroller, "scrollHeight", { configurable: true, value: 1200 });
    Object.defineProperty(scroller, "clientHeight", { configurable: true, value: 400 });
    scroller.scrollTop = 420;

    fireEvent.click(screen.getByRole("button", { name: "Preview diagram.png" }));
    expect(screen.getByRole("dialog", { name: "diagram.png" })).toBeTruthy();

    // Simulate WebKit/WKWebView resetting the underlying scroll container to the top when closing a fixed portal.
    scroller.scrollTop = 0;
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(scroller.scrollTop).toBe(420);
  });

  it("copies an image from both the inline hover action and the lightbox (button and ⌘C)", async () => {
    sessionStorage.setItem("sumi.desktop.control", "http://127.0.0.1:54321");
    sessionStorage.setItem("sumi.desktop.token", "tok-123");
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("/api/v1/spaces/studio/attachments/att-1")) {
        return new Response(new Blob(["png"], { type: "image/png" }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });

    render(<MessageAttachments spaceSlug="studio" attachments={[img1]} />);

    // Inline hover copy button.
    fireEvent.click(screen.getByRole("button", { name: "Copy diagram.png" }));
    await waitFor(() =>
      expect(fetchSpy).toHaveBeenCalledWith(
        "http://127.0.0.1:54321/desktop/copy-image",
        expect.objectContaining({ method: "POST" }),
      ),
    );

    // Lightbox Copy button and ⌘C shortcut.
    fireEvent.click(screen.getByRole("button", { name: "Preview diagram.png" }));
    const dialog = screen.getByRole("dialog", { name: "diagram.png" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Copy diagram.png" }));
    await waitFor(() => expect(within(dialog).getByText("Copied")).toBeTruthy());

    fireEvent.keyDown(window, { key: "c", metaKey: true });
    await waitFor(() => {
      const copyCalls = fetchSpy.mock.calls.filter(([input]) => String(input).endsWith("/desktop/copy-image"));
      expect(copyCalls.length).toBeGreaterThanOrEqual(3);
    });
  });

  it("detects and previews small video attachments inline and in a modal player", () => {
    expect(isVideo("video/mp4", "clip.mp4")).toBe(true);
    expect(isVideo("video/webm", "clip.webm")).toBe(true);
    expect(isVideo("video/quicktime", "recording.mov")).toBe(true);
    expect(isVideo("application/octet-stream", "demo.mp4")).toBe(true);
    expect(isVideo("application/octet-stream", "archive.zip")).toBe(false);

    const videoAtt: Attachment = {
      id: "att-vid-1",
      space_id: "s",
      uploader_member_id: "m1",
      name: "demo.mp4",
      media_type: "video/mp4",
      size_bytes: 1_500_000,
      created_at: "2026-12-14T07:00:00Z",
    };

    const { container } = render(<MessageAttachments spaceSlug="studio" attachments={[videoAtt]} />);
    const inlineVideo = container.querySelector("video");
    expect(inlineVideo).toBeTruthy();
    expect(inlineVideo?.getAttribute("src")).toBe("/api/v1/spaces/studio/attachments/att-vid-1");
    expect(inlineVideo?.getAttribute("preload")).toBe("metadata");
    expect(inlineVideo?.hasAttribute("controls")).toBe(true);

    // Expanding opens the modal video player and Escape closes it.
    fireEvent.click(screen.getByRole("button", { name: "Preview demo.mp4" }));
    const dialog = screen.getByRole("dialog", { name: "demo.mp4" });
    expect(dialog).toBeTruthy();
    const modalVideo = dialog.querySelector("video");
    expect(modalVideo).toBeTruthy();
    expect(modalVideo?.getAttribute("src")).toBe("/api/v1/spaces/studio/attachments/att-vid-1");
    expect(within(dialog).getByRole("link", { name: /Download/ }).getAttribute("href")).toBe(
      "/api/v1/spaces/studio/attachments/att-vid-1",
    );

    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();

    // Unsupported codec errors fall back cleanly to a download prompt.
    fireEvent.error(inlineVideo!);
    expect(screen.getByText("Preview unavailable in this browser.")).toBeTruthy();
  });

  it("detects and renders inline audio players for mp3 and common audio attachments", () => {
    expect(isAudio("audio/mpeg", "podcast.mp3")).toBe(true);
    expect(isAudio("audio/wav", "clip.wav")).toBe(true);
    expect(isAudio("audio/mp4", "voice.m4a")).toBe(true);
    expect(isAudio("application/octet-stream", "voice.mp3")).toBe(true);
    expect(isAudio("application/octet-stream", "archive.zip")).toBe(false);

    const mp3Att: Attachment = {
      id: "att-aud-1",
      space_id: "s",
      uploader_member_id: "m1",
      name: "briefing.mp3",
      media_type: "audio/mpeg",
      size_bytes: 512_000,
      created_at: "2026-12-16T05:45:00Z",
    };

    const { container } = render(<MessageAttachments spaceSlug="studio" attachments={[mp3Att]} />);
    const audio = container.querySelector("audio");
    expect(audio).toBeTruthy();
    expect(audio?.getAttribute("src")).toBe("/api/v1/spaces/studio/attachments/att-aud-1");
    expect(audio?.getAttribute("preload")).toBe("metadata");
    expect(audio?.hasAttribute("controls")).toBe(true);
    expect(screen.getByRole("link", { name: "Download briefing.mp3" }).getAttribute("href")).toBe(
      "/api/v1/spaces/studio/attachments/att-aud-1",
    );

    fireEvent.error(audio!);
    expect(screen.getByText("Playback unavailable in this browser.")).toBeTruthy();
  });
});

describe("attachment placeholders and draft persistence", () => {
  afterEach(() => {
    clearAllDraftsForTests();
  });

  it("formats, inserts at cursor, and renumbers placeholders on removal", () => {
    expect(formatAttachmentPlaceholder(1, { name: "image.png", media_type: "image/png" })).toBe("[Image #1]");
    expect(formatAttachmentPlaceholder(2, { name: "spec.md", media_type: "text/markdown" })).toBe("[File #2: spec.md]");

    const inserted = insertAttachmentPlaceholders("Before After", 6, 6, ["[Image #1]"]);
    expect(inserted.nextText).toBe("Before [Image #1] After");

    const second = insertAttachmentPlaceholders("See [Image #1] and [File #2: spec.md] and [Image #3]", 0, 0, []);
    expect(removeAttachmentPlaceholder(second.nextText.trim(), 2)).toBe("See [Image #1] and and [Image #2]");
    expect(removeAttachmentPlaceholder("[Image #1] ", 1)).toBe("");
  });

  it("persists attachment drafts across conversation switches", () => {
    writeDraft("conv-a", { text: "Check [Image #1] ", replyTo: null, attachments: [img1] });
    writeDraft("conv-b", { text: "Other", replyTo: null });

    const restored = readDraft("conv-a");
    expect(restored?.text).toBe("Check [Image #1] ");
    expect(restored?.attachments).toHaveLength(1);
    expect(restored?.attachments?.[0].id).toBe("att-1");

    // Attachment-only draft (even if user deleted placeholder text) is still retained.
    writeDraft("conv-a", { text: "", replyTo: null, attachments: [img1] });
    expect(readDraft("conv-a")?.attachments?.[0].id).toBe("att-1");
  });
});
