import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Attachment } from "../api";
import { clearAllDraftsForTests, readDraft, writeDraft } from "../drafts";
import { resetLayers } from "../layers";
import { installWindowCloseHandler } from "../shell";
import {
  formatAttachmentPlaceholder,
  insertAttachmentPlaceholders,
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
