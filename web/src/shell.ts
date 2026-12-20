import { dismissTopLayer } from "./layers";

const SHELL_KEY = "sumi.shell";
const CONTROL_KEY = "sumi.desktop.control";
const TOKEN_KEY = "sumi.desktop.token";
const EDITABLE_INPUT_TYPES = new Set(["", "text", "search", "url", "email", "tel", "password", "number"]);

/** True when a right-click target is an enabled text-editing control that should keep the native edit menu. */
export function isEditableTextTarget(target: EventTarget | null): boolean {
  if (!target || typeof target !== "object") return false;
  const node = target as Node;
  const el = node.nodeType === 1 ? (node as HTMLElement) : node.parentElement;
  if (!el || typeof el.closest !== "function") return false;
  const editable = el.closest("textarea, input, [contenteditable]");
  if (!editable) return false;
  if (editable instanceof HTMLTextAreaElement) {
    return !editable.disabled;
  }
  if (editable instanceof HTMLInputElement) {
    return !editable.disabled && EDITABLE_INPUT_TYPES.has((editable.type || "").toLowerCase());
  }
  if (editable instanceof HTMLElement) {
    if (editable.isContentEditable) return true;
    const attr = editable.getAttribute("contenteditable");
    return attr !== null && attr.toLowerCase() !== "false";
  }
  return false;
}

/** Suppresses the default browser context menu outside text inputs while letting Sumi menus run first. */
export function installContextMenuGuard(target: Window = window): () => void {
  const onContextMenu = (e: MouseEvent) => {
    if (e.defaultPrevented) return;
    if (isEditableTextTarget(e.target)) return;
    e.preventDefault();
  };
  target.addEventListener("contextmenu", onContextMenu);
  return () => target.removeEventListener("contextmenu", onContextMenu);
}

export interface DesktopBridge {
  controlUrl: string;
  token: string;
}

export interface DesktopServerState {
  server_url: string;
  default_local_url: string;
  is_local: boolean;
  computer_status: string;
  has_computer_token?: boolean;
  hostname?: string;
  os?: string;
  http_proxy?: string;
  system_http_proxy?: string;
}

export interface DesktopProxyTestResult {
  ok: boolean;
  http_proxy?: string;
  latency_ms?: number;
  message?: string;
}

export interface DesktopPairingTicket {
  id: string;
  code: string;
  expires_at?: string;
  hostname?: string;
  os?: string;
}

export type DesktopUpdateState =
  | "idle"
  | "checking"
  | "available"
  | "downloading"
  | "verifying"
  | "ready_to_restart"
  | "flushing"
  | "installing"
  | "error";

export interface DesktopUpdateStatus {
  current: string;
  latest?: string;
  available: boolean;
  local_replaced?: boolean;
  state: DesktopUpdateState;
  progress: number;
  can_apply: boolean;
  release_url?: string;
  notes?: string;
  error?: string;
}

export interface DesktopUpdateHandoff {
  schema_version: number;
  from_version: string;
  to_version: string;
  created_at_ms: number;
  ttl_ms: number;
  app_state: Record<string, unknown>;
}

/** Moves `?shell=desktop` and `#desktop_control=...&desktop_token=...` into sessionStorage and strips them from the URL. */
export function captureShellFromURL(): void {
  const url = new URL(window.location.href);
  let dirty = false;

  if (url.searchParams.get("shell") === "desktop") {
    sessionStorage.setItem(SHELL_KEY, "desktop");
    url.searchParams.delete("shell");
    dirty = true;
  }

  if (url.hash.length > 1) {
    const hashParams = new URLSearchParams(url.hash.slice(1));
    const control = hashParams.get("desktop_control");
    const token = hashParams.get("desktop_token");
    if (control && token) {
      sessionStorage.setItem(CONTROL_KEY, control);
      sessionStorage.setItem(TOKEN_KEY, token);
      hashParams.delete("desktop_control");
      hashParams.delete("desktop_token");
      const rest = hashParams.toString();
      url.hash = rest ? `#${rest}` : "";
      dirty = true;
    }
  }

  if (dirty) {
    window.history.replaceState(null, "", url.pathname + url.search + url.hash);
  }
  document.documentElement.classList.toggle("desktop", sessionStorage.getItem(SHELL_KEY) === "desktop");
}

export function isDesktopShell(): boolean {
  return sessionStorage.getItem(SHELL_KEY) === "desktop";
}

export function getDesktopBridge(): DesktopBridge | null {
  const controlUrl = sessionStorage.getItem(CONTROL_KEY);
  const token = sessionStorage.getItem(TOKEN_KEY);
  if (!controlUrl || !token) return null;
  return { controlUrl, token };
}

export function formatServerLabel(serverUrl: string, isLocal: boolean): string {
  if (isLocal) return "Local";
  try {
    return new URL(serverUrl).host;
  } catch {
    return serverUrl;
  }
}

export async function fetchDesktopServer(bridge: DesktopBridge): Promise<DesktopServerState> {
  const res = await fetch(`${bridge.controlUrl}/desktop/server`, {
    headers: { Authorization: `Bearer ${bridge.token}` },
  });
  if (!res.ok) {
    throw new Error("Unable to read desktop server state");
  }
  return (await res.json()) as DesktopServerState;
}

export async function switchDesktopServer(bridge: DesktopBridge, serverUrl: string): Promise<DesktopServerState> {
  const res = await fetch(`${bridge.controlUrl}/desktop/server`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${bridge.token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ server_url: serverUrl }),
  });
  const body = (await res.json().catch(() => ({}))) as { message?: string } & Partial<DesktopServerState>;
  if (!res.ok) {
    throw new Error(body.message || "Unable to switch server");
  }
  return body as DesktopServerState;
}

export async function updateDesktopProxy(bridge: DesktopBridge, httpProxy: string): Promise<DesktopServerState> {
  const res = await fetch(`${bridge.controlUrl}/desktop/proxy`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${bridge.token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ http_proxy: httpProxy }),
  });
  const body = (await res.json().catch(() => ({}))) as { message?: string } & Partial<DesktopServerState>;
  if (!res.ok) {
    throw new Error(body.message || "Unable to update HTTP proxy");
  }
  return body as DesktopServerState;
}

export async function testDesktopProxy(bridge: DesktopBridge, httpProxy: string): Promise<DesktopProxyTestResult> {
  const res = await fetch(`${bridge.controlUrl}/desktop/proxy/test`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${bridge.token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ http_proxy: httpProxy }),
  });
  const body = (await res.json().catch(() => ({}))) as Partial<DesktopProxyTestResult>;
  if (!res.ok) {
    throw new Error(body.message || "Unable to test HTTP proxy");
  }
  return {
    ok: Boolean(body.ok),
    http_proxy: body.http_proxy,
    latency_ms: body.latency_ms,
    message: body.message,
  };
}

export async function requestDesktopPairing(bridge: DesktopBridge): Promise<DesktopPairingTicket> {
  const res = await fetch(`${bridge.controlUrl}/desktop/computer/pair`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${bridge.token}`,
    },
  });
  const body = (await res.json().catch(() => ({}))) as { message?: string } & Partial<DesktopPairingTicket>;
  if (!res.ok || !body.id || !body.code) {
    throw new Error(body.message || "Unable to start computer pairing");
  }
  return body as DesktopPairingTicket;
}

export async function openDesktopURL(bridge: DesktopBridge, targetUrl: string): Promise<void> {
  const res = await fetch(`${bridge.controlUrl}/desktop/open-url`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${bridge.token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ url: targetUrl }),
  });
  if (!res.ok) {
    throw new Error("Unable to open URL in browser");
  }
}

/** Saves a downloaded file via the desktop shell's native Save dialog. Returns false if cancelled. */
export async function saveDesktopFile(bridge: DesktopBridge, filename: string, blob: Blob): Promise<boolean> {
  const res = await fetch(`${bridge.controlUrl}/desktop/save-file?filename=${encodeURIComponent(filename)}`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${bridge.token}`,
      "Content-Type": "application/octet-stream",
    },
    body: blob,
  });
  if (!res.ok) {
    throw new Error("Unable to save file");
  }
  const body = (await res.json().catch(() => ({}))) as { saved?: boolean };
  return Boolean(body.saved);
}

/** Downloads a URL using the current session cookies and prompts the desktop Save dialog. */
export async function downloadDesktopURL(bridge: DesktopBridge, rawURL: string, filename: string): Promise<boolean> {
  const res = await fetch(rawURL, { credentials: "include" });
  if (!res.ok) {
    throw new Error(`Unable to download file (HTTP ${res.status})`);
  }
  const blob = await res.blob();
  return saveDesktopFile(bridge, filename, blob);
}

/** Writes an image payload directly to the OS clipboard via the desktop shell. */
export async function copyDesktopImage(bridge: DesktopBridge, blob: Blob): Promise<void> {
  const res = await fetch(`${bridge.controlUrl}/desktop/copy-image`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${bridge.token}`,
      "Content-Type": blob.type || "application/octet-stream",
    },
    body: blob,
  });
  if (!res.ok) {
    throw new Error("Unable to copy image");
  }
}

async function convertImageBlobToPNG(blob: Blob): Promise<Blob> {
  const objectURL = URL.createObjectURL(blob);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error("Unable to decode image"));
      el.src = objectURL;
    });
    const width = img.naturalWidth || img.width;
    const height = img.naturalHeight || img.height;
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("Canvas 2D context unavailable");
    ctx.drawImage(img, 0, 0);
    return await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob((out) => {
        if (out) resolve(out);
        else reject(new Error("Unable to encode PNG"));
      }, "image/png");
    });
  } finally {
    URL.revokeObjectURL(objectURL);
  }
}

/**
 * Copies an image URL to the system clipboard so it can be pasted directly into another
 * conversation. Uses the native desktop clipboard bridge inside Sumi.app (bypassing WKWebView
 * clipboard restrictions) and falls back to the Async Clipboard API in standard browsers.
 */
export async function copyImageURL(rawURL: string): Promise<void> {
  const bridge = getDesktopBridge();
  if (bridge) {
    const res = await fetch(rawURL, { credentials: "include" });
    if (!res.ok) {
      throw new Error(`Unable to load image (HTTP ${res.status})`);
    }
    const blob = await res.blob();
    await copyDesktopImage(bridge, blob);
    return;
  }

  if (!navigator.clipboard?.write || typeof ClipboardItem === "undefined") {
    throw new Error("Image clipboard is not supported in this browser");
  }
  const pngPromise = fetch(rawURL, { credentials: "include" }).then(async (res) => {
    if (!res.ok) {
      throw new Error(`Unable to load image (HTTP ${res.status})`);
    }
    const blob = await res.blob();
    return blob.type === "image/png" ? blob : convertImageBlobToPNG(blob);
  });
  await navigator.clipboard.write([new ClipboardItem({ "image/png": pngPromise })]);
}

export async function fetchDesktopUpdateStatus(bridge: DesktopBridge): Promise<DesktopUpdateStatus> {
  const res = await fetch(`${bridge.controlUrl}/desktop/update`, {
    headers: { Authorization: `Bearer ${bridge.token}` },
  });
  if (!res.ok) {
    throw new Error("Unable to read desktop update status");
  }
  return (await res.json()) as DesktopUpdateStatus;
}

export async function checkDesktopUpdate(bridge: DesktopBridge): Promise<DesktopUpdateStatus> {
  const res = await fetch(`${bridge.controlUrl}/desktop/update/check`, {
    method: "POST",
    headers: { Authorization: `Bearer ${bridge.token}` },
  });
  if (!res.ok) {
    throw new Error("Unable to check for desktop updates");
  }
  return (await res.json()) as DesktopUpdateStatus;
}

export async function applyDesktopUpdate(bridge: DesktopBridge): Promise<DesktopUpdateStatus> {
  const res = await fetch(`${bridge.controlUrl}/desktop/update/apply`, {
    method: "POST",
    headers: { Authorization: `Bearer ${bridge.token}` },
  });
  const body = (await res.json().catch(() => ({}))) as { message?: string } & Partial<DesktopUpdateStatus>;
  if (!res.ok) {
    throw new Error(body.message || "Unable to download update");
  }
  return body as DesktopUpdateStatus;
}

export async function commitDesktopUpdateRestart(
  bridge: DesktopBridge,
  appState: Record<string, unknown>,
): Promise<void> {
  const res = await fetch(`${bridge.controlUrl}/desktop/update/commit`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${bridge.token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ app_state: appState }),
  });
  const body = (await res.json().catch(() => ({}))) as { message?: string };
  if (!res.ok) {
    throw new Error(body.message || "Unable to commit update restart");
  }
}

export async function consumeDesktopUpdateHandoff(bridge: DesktopBridge): Promise<DesktopUpdateHandoff | null> {
  const res = await fetch(`${bridge.controlUrl}/desktop/update/handoff`, {
    method: "POST",
    headers: { Authorization: `Bearer ${bridge.token}` },
  });
  if (!res.ok) {
    throw new Error("Unable to read update handoff");
  }
  const body = (await res.json()) as { handoff?: DesktopUpdateHandoff | null };
  return body.handoff ?? null;
}

/**
 * Resolves an anchor element's href if it should be opened in the OS default browser
 * instead of navigating inside the desktop WebView.
 */
export function resolveExternalHref(anchor: HTMLAnchorElement, currentHref: string = window.location.href): string | null {
  if (anchor.hasAttribute("download")) return null;
  const raw = anchor.getAttribute("href")?.trim();
  if (!raw || raw.startsWith("#")) return null;
  let parsed: URL;
  let current: URL;
  try {
    current = new URL(currentHref);
    parsed = new URL(raw, current);
  } catch {
    return null;
  }
  const protocol = parsed.protocol.toLowerCase();
  if (protocol === "mailto:") {
    return parsed.href;
  }
  if (protocol !== "http:" && protocol !== "https:") {
    return null;
  }
  if (parsed.origin !== current.origin || anchor.target === "_blank") {
    return parsed.href;
  }
  return null;
}

/**
 * Resolves a `<a download>` element so the desktop shell can fetch the resource and open a
 * native Save dialog instead of letting WKWebView silently ignore the `download` attribute.
 */
export function resolveDownloadAnchor(
  anchor: HTMLAnchorElement,
  currentHref: string = window.location.href,
): { url: string; filename: string } | null {
  if (!anchor.hasAttribute("download")) return null;
  const raw = anchor.getAttribute("href")?.trim();
  if (!raw || raw.startsWith("#")) return null;
  let parsed: URL;
  try {
    parsed = new URL(raw, new URL(currentHref));
  } catch {
    return null;
  }
  const protocol = parsed.protocol.toLowerCase();
  if (protocol !== "http:" && protocol !== "https:" && protocol !== "blob:") {
    return null;
  }
  const attrName = anchor.getAttribute("download")?.trim();
  const pathName = parsed.pathname.split("/").filter(Boolean).pop() ?? "";
  let fallback = pathName;
  try {
    fallback = decodeURIComponent(pathName);
  } catch {
    // Keep raw segment if malformed percent-encoding.
  }
  const filename = attrName || fallback || "download";
  return { url: parsed.href, filename };
}

/**
 * In the desktop shell, intercepts external anchor clicks (including `target="_blank"`
 * links that WKWebView otherwise drops) and `<a download>` links (which WKWebView ignores)
 * and delegates them to the desktop shell.
 */
export function installExternalLinkHandler(target: Window = window): () => void {
  const handle = (e: MouseEvent, expectedButton: number) => {
    if (e.defaultPrevented || e.button !== expectedButton) return;
    const bridge = getDesktopBridge();
    if (!bridge) return;
    const node = e.target as Node | null;
    const el = node && node.nodeType === 1 ? (node as HTMLElement) : node?.parentElement;
    if (!el || typeof el.closest !== "function") return;
    const anchor = el.closest("a[href]") as HTMLAnchorElement | null;
    if (!anchor) return;
    if (expectedButton === 0) {
      const download = resolveDownloadAnchor(anchor, target.location.href);
      if (download) {
        e.preventDefault();
        void downloadDesktopURL(bridge, download.url, download.filename).catch(() => {
          // Ignore bridge errors; the desktop shell logs failures locally.
        });
        return;
      }
    }
    const externalUrl = resolveExternalHref(anchor, target.location.href);
    if (!externalUrl) return;
    e.preventDefault();
    void openDesktopURL(bridge, externalUrl).catch(() => {
      // Ignore bridge errors; the desktop shell logs failures locally.
    });
  };
  const onClick = (e: MouseEvent) => handle(e, 0);
  const onAuxClick = (e: MouseEvent) => handle(e, 1);
  target.addEventListener("click", onClick);
  target.addEventListener("auxclick", onAuxClick);
  return () => {
    target.removeEventListener("click", onClick);
    target.removeEventListener("auxclick", onAuxClick);
  };
}

/** Asks the desktop shell to hide its window (the same outcome as the close button). */
export async function hideDesktopWindow(bridge: DesktopBridge): Promise<void> {
  const res = await fetch(`${bridge.controlUrl}/desktop/hide-window`, {
    method: "POST",
    headers: { Authorization: `Bearer ${bridge.token}` },
  });
  if (!res.ok) {
    throw new Error("Unable to hide the desktop window");
  }
}

/** Notifies the desktop shell that the first styled frame has painted so the window can reveal. */
export async function revealDesktopWindow(bridge: DesktopBridge): Promise<void> {
  const res = await fetch(`${bridge.controlUrl}/desktop/reveal-window`, {
    method: "POST",
    headers: { Authorization: `Bearer ${bridge.token}` },
  });
  if (!res.ok) {
    throw new Error("Unable to reveal the desktop window");
  }
}

/** Schedules a first-paint ready callback for the desktop shell without affecting normal browsers. */
export function signalDesktopWindowReady(target: Window = window): void {
  const bridge = getDesktopBridge();
  if (!bridge) return;
  const notify = () => {
    void revealDesktopWindow(bridge).catch(() => {
      // The desktop shell's fallback timer ensures the window still appears on bridge errors.
    });
  };
  if (typeof target.requestAnimationFrame === "function") {
    target.requestAnimationFrame(() => {
      target.requestAnimationFrame(notify);
    });
  } else {
    notify();
  }
}

/**
 * Handles a window-close request (⌘W / Ctrl+W, or the native File > Close item):
 * the topmost overlay closes first, and only an empty overlay stack hides the window.
 * Returns true when the request was consumed.
 */
export function requestWindowClose(): boolean {
  if (dismissTopLayer()) return true;
  const bridge = getDesktopBridge();
  if (!bridge) return false;
  void hideDesktopWindow(bridge).catch(() => {
    // The shell reports bridge failures locally; the shortcut stays silent for the user.
  });
  return true;
}

declare global {
  interface Window {
    /** Entry point for the native Close menu item, which carries no ⌘W key equivalent. */
    __sumiCloseRequest?: () => boolean;
  }
}

/** Routes ⌘W / Ctrl+W to {@link requestWindowClose} in the desktop shell. */
export function installWindowCloseHandler(target: Window = window): () => void {
  if (!isDesktopShell()) return () => {};
  target.__sumiCloseRequest = requestWindowClose;
  const onKeyDown = (e: KeyboardEvent) => {
    if (!(e.metaKey || e.ctrlKey) || e.shiftKey || e.altKey) return;
    if (e.key.toLowerCase() !== "w") return;
    e.preventDefault();
    requestWindowClose();
  };
  target.addEventListener("keydown", onKeyDown);
  return () => {
    target.removeEventListener("keydown", onKeyDown);
    delete target.__sumiCloseRequest;
  };
}

/**
 * Suppresses browser-only shortcuts (⌘R / ⌘⇧R reload, ⌘P print, ⌘S save), routes ⌘F to
 * Sumi's in-app search, and prevents unhandled file drops from navigating the WebView.
 */
export function installDesktopBrowserGuards(target: Window = window): () => void {
  if (!isDesktopShell()) return () => {};
  const onKeyDown = (e: KeyboardEvent) => {
    const mod = e.metaKey || e.ctrlKey;
    if (!mod || e.altKey) return;
    const key = e.key.toLowerCase();
    if (key === "r") {
      e.preventDefault();
      e.stopPropagation();
      return;
    }
    if (!e.shiftKey && (key === "p" || key === "s")) {
      e.preventDefault();
      e.stopPropagation();
      return;
    }
    if (!e.shiftKey && key === "f") {
      e.preventDefault();
      e.stopPropagation();
      target.dispatchEvent(new CustomEvent("sumi:open-search", { cancelable: true }));
    }
  };
  const onDragOver = (e: DragEvent) => {
    if (e.defaultPrevented) return;
    e.preventDefault();
    if (e.dataTransfer) e.dataTransfer.dropEffect = "none";
  };
  const onDrop = (e: DragEvent) => {
    if (e.defaultPrevented) return;
    e.preventDefault();
  };
  target.addEventListener("keydown", onKeyDown, true);
  target.addEventListener("dragover", onDragOver);
  target.addEventListener("drop", onDrop);
  return () => {
    target.removeEventListener("keydown", onKeyDown, true);
    target.removeEventListener("dragover", onDragOver);
    target.removeEventListener("drop", onDrop);
  };
}

export interface DesktopListenStatus {
  available: boolean;
  reason?: string;
  models_ready: boolean;
  preparing: boolean;
  recording: boolean;
  /** The running session is composer dictation, not a meeting. */
  dictation?: boolean;
  meeting_id?: string;
  levels?: Partial<Record<"mic" | "system", number>>;
}

/** One JSON line from the recorder; payload is the raw event object. */
export interface DesktopListenEvent {
  n: number;
  type: "ready" | "segment" | "progress" | "error" | "done" | string;
  payload: Record<string, unknown>;
}

async function listenCall<T>(bridge: DesktopBridge, path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${bridge.controlUrl}/desktop/listen${path}`, {
    ...init,
    headers: { Authorization: `Bearer ${bridge.token}`, ...(init?.body ? { "Content-Type": "application/json" } : {}) },
  });
  const body = (await res.json().catch(() => ({}))) as { message?: string } & T;
  if (!res.ok) throw new Error(body.message || "Meeting recorder is unavailable");
  return body;
}

export const desktopListen = {
  status: (bridge: DesktopBridge) => listenCall<DesktopListenStatus>(bridge, ""),
  prepare: (bridge: DesktopBridge) => listenCall<DesktopListenStatus>(bridge, "/prepare", { method: "POST" }),
  start: (bridge: DesktopBridge, meetingID: string, system: boolean) =>
    listenCall<DesktopListenStatus>(bridge, "/start", { method: "POST", body: JSON.stringify({ meeting_id: meetingID, system }) }),
  stop: (bridge: DesktopBridge) => listenCall<{ ok: boolean }>(bridge, "/stop", { method: "POST" }),
  /** Microphone-only dictation for the composer; keeps no audio. Fails with 409 while a meeting records. */
  dictate: (bridge: DesktopBridge) => listenCall<DesktopListenStatus>(bridge, "/dictate", { method: "POST" }),
  /** Stops dictation only; never ends a meeting recording. */
  stopDictation: (bridge: DesktopBridge) => listenCall<{ ok: boolean }>(bridge, "/stop?dictation=1", { method: "POST" }),
  events: (bridge: DesktopBridge, after: number) =>
    listenCall<{ events: DesktopListenEvent[]; status: DesktopListenStatus }>(bridge, `/events?after=${after}`),
  file: async (bridge: DesktopBridge, meetingID: string, source: "mic" | "system"): Promise<Blob> => {
    const res = await fetch(
      `${bridge.controlUrl}/desktop/listen/file?meeting_id=${encodeURIComponent(meetingID)}&source=${source}`,
      { headers: { Authorization: `Bearer ${bridge.token}` } },
    );
    if (!res.ok) throw new Error("Recording not found");
    return res.blob();
  },
  discard: (bridge: DesktopBridge, meetingID: string) =>
    listenCall<{ ok: boolean }>(bridge, `/discard?meeting_id=${encodeURIComponent(meetingID)}`, { method: "POST" }),
};
