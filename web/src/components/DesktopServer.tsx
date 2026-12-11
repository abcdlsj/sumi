import { useEffect, useState, type FormEvent } from "react";
import { AlertCircle, Check, Globe, Loader2, Server, X } from "lucide-react";
import {
  fetchDesktopServer,
  formatServerLabel,
  getDesktopBridge,
  switchDesktopServer,
  testDesktopProxy,
  updateDesktopProxy,
  type DesktopProxyTestResult,
  type DesktopServerState,
} from "../shell";
import { Button, Modal } from "./ui";

declare global {
  interface Window {
    __SUMI_IOS__?: {
      serverLabel?: string;
      serverUrl?: string;
      openServerPicker: () => void;
      reload?: () => void;
    };
  }
}

export const DEFAULT_LOCAL_SERVER_URL = "http://127.0.0.1:8087";
const RECENT_SERVERS_KEY = "sumi.desktop.recent_servers";
const MAX_RECENT_SERVERS = 6;

function readRecentServers(defaultLocalUrl: string): string[] {
  try {
    const raw = localStorage.getItem(RECENT_SERVERS_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const seen = new Set<string>([defaultLocalUrl]);
    const out: string[] = [];
    for (const item of parsed) {
      if (typeof item !== "string") continue;
      const trimmed = item.trim().replace(/\/+$/, "");
      if (!trimmed || seen.has(trimmed)) continue;
      seen.add(trimmed);
      out.push(trimmed);
      if (out.length >= MAX_RECENT_SERVERS) break;
    }
    return out;
  } catch {
    return [];
  }
}

function writeRecentServers(list: string[]) {
  try {
    localStorage.setItem(RECENT_SERVERS_KEY, JSON.stringify(list.slice(0, MAX_RECENT_SERVERS)));
  } catch {
    // Ignore storage quota / private mode failures.
  }
}

function rememberRemoteServer(url: string, defaultLocalUrl: string): string[] {
  const normalized = url.trim().replace(/\/+$/, "");
  const existing = readRecentServers(defaultLocalUrl);
  if (!normalized || normalized === defaultLocalUrl) return existing;
  const next = [normalized, ...existing.filter((u) => u !== normalized)].slice(0, MAX_RECENT_SERVERS);
  writeRecentServers(next);
  return next;
}

function schemeLabel(rawUrl: string): string | null {
  try {
    const scheme = new URL(rawUrl).protocol.replace(":", "").toUpperCase();
    return scheme === "HTTPS" || scheme === "HTTP" ? scheme : null;
  } catch {
    return null;
  }
}

export function useDesktopServer() {
  const bridge = getDesktopBridge();
  const [state, setState] = useState<DesktopServerState | null>(null);

  useEffect(() => {
    if (!bridge) return;
    let active = true;
    void fetchDesktopServer(bridge)
      .then((s) => {
        if (active) setState(s);
      })
      .catch(() => {
        // Control server is optional if running outside the desktop shell.
      });
    return () => {
      active = false;
    };
  }, [bridge?.controlUrl, bridge?.token]);

  const defaultLocalUrl = state?.default_local_url ?? DEFAULT_LOCAL_SERVER_URL;
  const currentUrl = state?.server_url ?? window.location.origin;
  // Only the managed default local URL is local; other loopback ports (e.g. SSH-forwarded :8088) are remote.
  const isLocal = state ? state.is_local : window.location.origin === defaultLocalUrl;
  const label = formatServerLabel(currentUrl, isLocal);

  return { bridge, state, setState, defaultLocalUrl, currentUrl, isLocal, label };
}

export function DesktopServerTrigger({ variant, surface = "page" }: { variant: "rail" | "pill" | "inline"; surface?: "page" | "nav" }) {
  const { bridge, state, setState, defaultLocalUrl, currentUrl, isLocal, label } = useDesktopServer();
  const [open, setOpen] = useState(false);
  const iosBridge = typeof window !== "undefined" ? window.__SUMI_IOS__ : undefined;

  if (!bridge && !iosBridge) return null;

  const pillClasses =
    surface === "nav"
      ? "inline-flex items-center gap-1.5 px-2.5 h-7 rounded-container text-footnote text-nav-fg-2 hover:text-nav-fg-strong hover:bg-nav-hover border border-nav-line transition-colors"
      : "inline-flex items-center gap-1.5 px-2.5 h-7 rounded-container text-footnote text-fg-2 hover:text-fg hover:bg-hover bg-card border border-line transition-colors";

  const inlineClasses =
    surface === "nav"
      ? "inline-flex items-center gap-1 px-1.5 h-6 -mr-1 rounded-chip text-caption text-nav-fg-3 hover:text-nav-fg-strong hover:bg-nav-hover transition-colors shrink-0"
      : "inline-flex items-center gap-1 px-1.5 h-6 -mr-1 rounded-chip text-caption text-fg-3 hover:text-fg hover:bg-hover transition-colors shrink-0";

  if (!bridge && iosBridge) {
    const iosLabel = iosBridge.serverLabel || formatServerLabel(iosBridge.serverUrl || window.location.origin, false);
    return (
      <button
        type="button"
        onClick={() => iosBridge.openServerPicker()}
        aria-label={`Server: ${iosLabel}`}
        className={variant === "inline" ? inlineClasses : pillClasses}
      >
        <Globe className={`${variant === "inline" ? "size-3" : "size-3.5"} text-accent`} />
        <span className={`font-mono truncate leading-none ${variant === "inline" ? "max-w-[110px]" : "max-w-[220px]"}`}>{iosLabel}</span>
      </button>
    );
  }

  return (
    <>
      {variant === "rail" ? (
        <button
          type="button"
          onClick={() => setOpen(true)}
          title={`Server: ${label} · Switch`}
          aria-label={`Server: ${label}`}
          className="relative mt-1 size-9 rounded-control flex items-center justify-center text-nav-fg-3 hover:bg-nav-hover hover:text-nav-fg-strong transition-colors"
        >
          {isLocal ? <Server className="size-[18px]" /> : <Globe className="size-[18px]" />}
          {!isLocal && <span className="absolute top-1.5 right-1.5 size-2 rounded-full ring-2 ring-[var(--nav-rail)] bg-accent" />}
        </button>
      ) : variant === "inline" ? (
        <button
          type="button"
          onClick={() => setOpen(true)}
          title={`Server: ${label} · Switch`}
          aria-label={`Server: ${label}`}
          className={inlineClasses}
        >
          {isLocal ? (
            <Server className="size-3 opacity-75 shrink-0" />
          ) : (
            <Globe className="size-3 text-accent shrink-0" />
          )}
          <span className="font-mono truncate max-w-[110px] leading-none">{label}</span>
        </button>
      ) : (
        <button
          type="button"
          onClick={() => setOpen(true)}
          aria-label={`Server: ${label}`}
          className={pillClasses}
        >
          {isLocal ? (
            <Server className={`size-3.5 ${surface === "nav" ? "text-nav-fg-3" : "text-fg-3"}`} />
          ) : (
            <Globe className="size-3.5 text-accent" />
          )}
          <span className="font-mono truncate max-w-[220px]">{label}</span>
        </button>
      )}
      <DesktopServerDialog
        open={open}
        onClose={() => setOpen(false)}
        currentUrl={currentUrl}
        defaultLocalUrl={defaultLocalUrl}
        isLocal={isLocal}
        httpProxy={state?.http_proxy ?? ""}
        systemHttpProxy={state?.system_http_proxy ?? ""}
        onSwitch={async (target) => {
          if (!bridge) return;
          const next = await switchDesktopServer(bridge, target);
          if (!next.is_local) {
            rememberRemoteServer(next.server_url, next.default_local_url || defaultLocalUrl);
          }
          setState(next);
          setOpen(false);
        }}
        onSaveProxy={async (proxy) => {
          if (!bridge) return;
          const next = await updateDesktopProxy(bridge, proxy);
          setState(next);
        }}
        onTestProxy={async (proxy) => {
          if (!bridge) return { ok: false, message: "Desktop bridge unavailable" };
          return testDesktopProxy(bridge, proxy);
        }}
      />
    </>
  );
}

function DesktopServerDialog({
  open,
  onClose,
  currentUrl,
  defaultLocalUrl,
  isLocal,
  httpProxy,
  systemHttpProxy,
  onSwitch,
  onSaveProxy,
  onTestProxy,
}: {
  open: boolean;
  onClose: () => void;
  currentUrl: string;
  defaultLocalUrl: string;
  isLocal: boolean;
  httpProxy: string;
  systemHttpProxy: string;
  onSwitch: (target: string) => Promise<void>;
  onSaveProxy: (proxy: string) => Promise<void>;
  onTestProxy: (proxy: string) => Promise<DesktopProxyTestResult>;
}) {
  const [remoteUrl, setRemoteUrl] = useState("");
  const [recentServers, setRecentServers] = useState<string[]>([]);
  const [switchingTarget, setSwitchingTarget] = useState<string | null>(null);
  const [proxyInput, setProxyInput] = useState(httpProxy);
  const [savingProxy, setSavingProxy] = useState(false);
  const [testingProxy, setTestingProxy] = useState(false);
  const [proxySaved, setProxySaved] = useState(false);
  const [proxyTest, setProxyTest] = useState<DesktopProxyTestResult | null>(null);
  const [error, setError] = useState("");

  useEffect(() => {
    if (!open) return;
    const recents = isLocal ? readRecentServers(defaultLocalUrl) : rememberRemoteServer(currentUrl, defaultLocalUrl);
    setRecentServers(recents);
    setRemoteUrl("");
    setProxyInput(httpProxy);
    setSavingProxy(false);
    setTestingProxy(false);
    setProxySaved(false);
    setProxyTest(null);
    setError("");
    setSwitchingTarget(null);
  }, [open, isLocal, currentUrl, defaultLocalUrl]);

  useEffect(() => {
    if (open) setProxyInput(httpProxy);
  }, [httpProxy, open]);

  const busy = switchingTarget !== null || savingProxy || testingProxy;
  const trimmedInput = remoteUrl.trim();
  const normalizedInput = trimmedInput.replace(/\/+$/, "");
  const trimmedProxy = proxyInput.trim();
  const proxyDirty = trimmedProxy !== httpProxy.trim();
  const trimmedSystemProxy = systemHttpProxy.trim();

  async function runSwitch(target: string, displayTarget: string) {
    if (busy) return;
    setSwitchingTarget(displayTarget);
    setError("");
    try {
      await onSwitch(target);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Unable to switch server");
      setSwitchingTarget(null);
    }
  }

  function handleSubmit(e: FormEvent) {
    e.preventDefault();
    if (!trimmedInput || normalizedInput === currentUrl.replace(/\/+$/, "")) return;
    void runSwitch(trimmedInput, "custom");
  }

  async function handleProxySubmit(e: FormEvent) {
    e.preventDefault();
    if (busy || !proxyDirty) return;
    setSavingProxy(true);
    setProxySaved(false);
    setProxyTest(null);
    setError("");
    try {
      await onSaveProxy(trimmedProxy);
      setProxySaved(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Unable to update HTTP proxy");
    } finally {
      setSavingProxy(false);
    }
  }

  async function handleProxyTest() {
    if (busy || !trimmedProxy) return;
    setTestingProxy(true);
    setProxySaved(false);
    setProxyTest(null);
    setError("");
    try {
      const res = await onTestProxy(trimmedProxy);
      setProxyTest(res);
      if (!res.ok && res.message) {
        setError(res.message);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Unable to test HTTP proxy");
    } finally {
      setTestingProxy(false);
    }
  }

  function handleRemoveRecent(url: string) {
    const next = recentServers.filter((item) => item !== url);
    setRecentServers(next);
    writeRecentServers(next);
  }

  return (
    <Modal open={open} onClose={onClose} label="Server" width={460}>
      <div className="pl-6 pr-12 pt-5 pb-3.5 border-b border-line">
        <div className="flex items-center gap-2">
          <h2 className="text-headline font-semibold text-fg">Server</h2>
          <span className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full bg-online-soft text-online text-caption font-medium">
            <span className="size-1.5 rounded-full bg-[var(--dot-online)]" />
            {isLocal ? "Local" : "Remote"}
          </span>
        </div>
        <p className="mt-1 text-footnote font-mono text-fg-3 truncate">{currentUrl}</p>
      </div>

      <div className="px-6 py-5 space-y-5">
        <div className="space-y-2">
          <p className="text-caption font-mono uppercase tracking-[0.06em] text-fg-3">Servers</p>
          <div className="rounded-container border border-line bg-subtle/40 divide-y divide-line overflow-hidden">
            {/* Built-in local server */}
            <button
              type="button"
              disabled={busy || isLocal}
              onClick={() => void runSwitch("local", defaultLocalUrl)}
              className={`w-full flex items-center gap-3 px-3.5 py-2.5 text-left transition-colors ${
                isLocal ? "bg-card cursor-default" : "hover:bg-hover disabled:opacity-60"
              }`}
            >
              <div
                className={`size-8 rounded-control flex items-center justify-center shrink-0 border ${
                  isLocal ? "bg-accent-soft border-accent/25 text-accent-text" : "bg-card border-line text-fg-3"
                }`}
              >
                <Server className="size-4" />
              </div>
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-2">
                  <span className="text-subheadline font-medium text-fg">Local</span>
                  <span className="text-caption text-fg-3">This machine</span>
                </div>
                <p className="text-caption font-mono text-fg-3 truncate">{defaultLocalUrl}</p>
              </div>
              <div className="shrink-0 flex items-center gap-1.5">
                {switchingTarget === defaultLocalUrl ? (
                  <Loader2 className="size-4 text-fg-3 animate-spin" />
                ) : isLocal ? (
                  <span className="inline-flex items-center gap-1 text-caption font-medium text-online">
                    <Check className="size-3.5" />
                    Active
                  </span>
                ) : (
                  <span className="text-caption text-fg-3">Switch</span>
                )}
              </div>
            </button>

            {/* Saved remote servers */}
            {recentServers.map((url) => {
              const active = !isLocal && currentUrl.replace(/\/+$/, "") === url;
              const host = formatServerLabel(url, false);
              const scheme = schemeLabel(url);
              return (
                <div
                  key={url}
                  className={`group flex items-center gap-2 px-3.5 py-2.5 transition-colors ${
                    active ? "bg-card" : "hover:bg-hover"
                  }`}
                >
                  <button
                    type="button"
                    disabled={busy || active}
                    onClick={() => void runSwitch(url, url)}
                    className="min-w-0 flex-1 flex items-center gap-3 text-left disabled:cursor-default"
                  >
                    <div
                      className={`size-8 rounded-control flex items-center justify-center shrink-0 border ${
                        active ? "bg-accent-soft border-accent/25 text-accent-text" : "bg-card border-line text-fg-3"
                      }`}
                    >
                      <Globe className="size-4" />
                    </div>
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5">
                        <span className="text-subheadline font-medium text-fg truncate">{host}</span>
                        {scheme && (
                          <span className="px-1.5 py-px rounded text-[10px] font-mono bg-hover text-fg-3 shrink-0">
                            {scheme}
                          </span>
                        )}
                      </div>
                      <p className="text-caption font-mono text-fg-3 truncate">{url}</p>
                    </div>
                  </button>
                  <div className="shrink-0 flex items-center gap-1">
                    {switchingTarget === url ? (
                      <Loader2 className="size-4 text-fg-3 animate-spin" />
                    ) : active ? (
                      <span className="inline-flex items-center gap-1 text-caption font-medium text-online pr-1">
                        <Check className="size-3.5" />
                        Active
                      </span>
                    ) : (
                      <>
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => void runSwitch(url, url)}
                          className="text-caption text-fg-3 hover:text-fg px-1.5 py-1 rounded transition-colors"
                        >
                          Switch
                        </button>
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => handleRemoveRecent(url)}
                          aria-label={`Remove ${host}`}
                          title="Remove from recent servers"
                          className="size-6 rounded flex items-center justify-center text-fg-4 hover:text-fg hover:bg-press opacity-0 group-hover:opacity-100 focus:opacity-100 transition-opacity"
                        >
                          <X className="size-3.5" />
                        </button>
                      </>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        </div>

        <form onSubmit={handleSubmit} className="space-y-2">
          <label htmlFor="desktop-server-url" className="block text-caption font-mono uppercase tracking-[0.06em] text-fg-3">
            Connect to another server
          </label>
          <div className="flex items-center gap-2">
            <input
              id="desktop-server-url"
              aria-label="Server URL"
              type="url"
              value={remoteUrl}
              onChange={(e) => {
                setRemoteUrl(e.target.value);
                setError("");
              }}
              placeholder="https://sumi.example.com"
              className="flex-1 min-w-0 h-9 px-3 rounded-control border border-line-strong bg-card text-subheadline font-mono text-fg placeholder:text-fg-4 focus:outline-none focus:border-accent focus:shadow-[var(--ring)] transition-colors"
              required
            />
            <Button
              type="submit"
              loading={switchingTarget === "custom"}
              disabled={busy || !trimmedInput || normalizedInput === currentUrl.replace(/\/+$/, "")}
            >
              Connect
            </Button>
          </div>
          <p className="text-caption text-fg-3">Supports HTTPS, Tailscale MagicDNS, or LAN URLs.</p>
        </form>

        <form onSubmit={(e) => void handleProxySubmit(e)} className="pt-4 border-t border-line space-y-2">
          <div className="flex items-center justify-between gap-2">
            <label htmlFor="desktop-http-proxy" className="block text-caption font-mono uppercase tracking-[0.06em] text-fg-3">
              HTTP Proxy
            </label>
            {proxyTest?.ok ? (
              <span className="inline-flex items-center gap-1 text-caption font-medium text-online tabular">
                <Check className="size-3" />
                Reachable{proxyTest.latency_ms ? ` (${proxyTest.latency_ms}ms)` : ""}
              </span>
            ) : proxyTest && !proxyTest.ok ? (
              <span className="inline-flex items-center gap-1 text-caption font-medium text-danger">
                Unreachable
              </span>
            ) : proxySaved && !proxyDirty ? (
              <span className="inline-flex items-center gap-1 text-caption font-medium text-online">
                <Check className="size-3" />
                Saved
              </span>
            ) : null}
          </div>
          <div className="flex items-center gap-2">
            <input
              id="desktop-http-proxy"
              aria-label="HTTP Proxy"
              type="text"
              value={proxyInput}
              onChange={(e) => {
                setProxyInput(e.target.value);
                setProxySaved(false);
                setProxyTest(null);
                setError("");
              }}
              placeholder="http://127.0.0.1:7890"
              className="flex-1 min-w-0 h-9 px-3 rounded-control border border-line-strong bg-card text-subheadline font-mono text-fg placeholder:text-fg-4 focus:outline-none focus:border-accent focus:shadow-[var(--ring)] transition-colors"
            />
            <Button
              type="button"
              variant="secondary"
              loading={testingProxy}
              disabled={busy || !trimmedProxy}
              onClick={() => void handleProxyTest()}
            >
              Test
            </Button>
            <Button type="submit" loading={savingProxy} disabled={busy || !proxyDirty}>
              Save
            </Button>
          </div>
          {trimmedSystemProxy && trimmedProxy !== trimmedSystemProxy && (
            <button
              type="button"
              onClick={() => {
                setProxyInput(trimmedSystemProxy);
                setProxySaved(false);
                setProxyTest(null);
                setError("");
              }}
              className="text-caption text-accent hover:underline font-mono text-left"
            >
              Use system proxy ({trimmedSystemProxy})
            </button>
          )}
          <p className="text-caption text-fg-3">
            Applied to Agent processes and app updates on this machine (loopback bypassed). Leave empty to disable.
          </p>
        </form>

        {error && (
          <div
            role="alert"
            className="flex items-start gap-2 rounded-control border border-danger/25 bg-danger-soft px-3 py-2.5 text-footnote text-danger"
          >
            <AlertCircle className="size-4 shrink-0 mt-0.5" />
            <span className="min-w-0 break-words">{error}</span>
          </div>
        )}
      </div>
    </Modal>
  );
}
