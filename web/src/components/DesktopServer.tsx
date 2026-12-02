import { useEffect, useState, type FormEvent } from "react";
import { Globe, Server } from "lucide-react";
import {
  fetchDesktopServer,
  formatServerLabel,
  getDesktopBridge,
  switchDesktopServer,
  type DesktopServerState,
} from "../shell";
import { Button, Field, Modal, Segmented } from "./ui";

export const DEFAULT_LOCAL_SERVER_URL = "http://127.0.0.1:8087";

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

export function DesktopServerTrigger({ variant, surface = "page" }: { variant: "rail" | "pill"; surface?: "page" | "nav" }) {
  const { bridge, setState, defaultLocalUrl, currentUrl, isLocal, label } = useDesktopServer();
  const [open, setOpen] = useState(false);

  if (!bridge) return null;

  const pillClasses =
    surface === "nav"
      ? "inline-flex items-center gap-1.5 px-2.5 h-7 rounded-container text-footnote text-nav-fg-2 hover:text-nav-fg-strong hover:bg-nav-hover border border-nav-line transition-colors"
      : "inline-flex items-center gap-1.5 px-2.5 h-7 rounded-container text-footnote text-fg-2 hover:text-fg hover:bg-hover bg-card border border-line transition-colors";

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
        onSwitch={async (target) => {
          const next = await switchDesktopServer(bridge, target);
          setState(next);
          setOpen(false);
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
  onSwitch,
}: {
  open: boolean;
  onClose: () => void;
  currentUrl: string;
  defaultLocalUrl: string;
  isLocal: boolean;
  onSwitch: (target: string) => Promise<void>;
}) {
  const [mode, setMode] = useState<"local" | "remote">(isLocal ? "local" : "remote");
  const [remoteUrl, setRemoteUrl] = useState(isLocal ? "" : currentUrl);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    if (open) {
      setMode(isLocal ? "local" : "remote");
      setRemoteUrl(isLocal ? "" : currentUrl);
      setError("");
      setBusy(false);
    }
  }, [open, isLocal, currentUrl]);

  const target = mode === "local" ? defaultLocalUrl : remoteUrl.trim();
  const unchanged = target === currentUrl;

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (busy || unchanged) return;
    setBusy(true);
    setError("");
    try {
      await onSwitch(mode === "local" ? "local" : remoteUrl.trim());
    } catch (err) {
      setError(err instanceof Error ? err.message : "Unable to switch server");
      setBusy(false);
    }
  }

  return (
    <Modal open={open} onClose={onClose} label="Server" width={420}>
      <div className="pl-6 pr-12 pt-5 pb-3 border-b border-line">
        <h2 className="text-headline font-semibold text-fg">Server</h2>
        <p className="mt-0.5 text-footnote font-mono text-fg-3 truncate">{currentUrl}</p>
      </div>
      <form onSubmit={(e) => void submit(e)} className="px-6 py-5 space-y-4">
        <Segmented
          value={mode}
          onChange={(v) => {
            setMode(v);
            setError("");
          }}
          options={[
            { value: "local", label: "Local" },
            { value: "remote", label: "Remote" },
          ]}
        />
        {mode === "local" ? (
          <p className="text-footnote text-fg-2">
            Connect to this machine&apos;s built-in server at <span className="font-mono text-fg">{defaultLocalUrl}</span>.
          </p>
        ) : (
          <Field
            label="Server URL"
            autoFocus
            value={remoteUrl}
            onChange={(e) => {
              setRemoteUrl(e.target.value);
              setError("");
            }}
            placeholder="https://sumi.example.com"
            className="font-mono"
            required
          />
        )}
        {error && (
          <p role="alert" className="text-footnote text-danger">
            {error}
          </p>
        )}
        <div className="flex justify-end gap-2 pt-1">
          <Button type="button" variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" loading={busy} disabled={unchanged || (mode === "remote" && !remoteUrl.trim())}>
            Switch
          </Button>
        </div>
      </form>
    </Modal>
  );
}
