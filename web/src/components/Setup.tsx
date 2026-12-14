import { useEffect, useState, type FormEvent, type ReactNode } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Apple, Bot, Check, Laptop, Loader2, Monitor, RefreshCw, Terminal } from "lucide-react";
import { api, ApiError, ownComputers, type Computer, type Member, type TailnetPeer } from "../api";
import { clearPendingPairing, readPendingPairing, type PendingPairing } from "../pairing";
import { fetchDesktopServer, getDesktopBridge, requestDesktopPairing } from "../shell";
import { AgentForm } from "./AgentForm";
import { Button, CopyButton, Field, IconButton, Modal, Segmented, Skeleton, useAction, useToast } from "./ui";

function useSpaceBoot(spaceSlug: string, poll: boolean) {
  return useQuery({
    queryKey: ["bootstrap", spaceSlug],
    queryFn: () => api.bootstrap(spaceSlug),
    refetchInterval: poll ? 2000 : false,
  });
}

export function StepHeading({ icon, title, body }: { icon: ReactNode; title: string; body: ReactNode }) {
  return (
    <div className="flex items-start gap-3.5">
      <div className="size-10 rounded-container bg-accent-soft text-accent-text flex items-center justify-center shrink-0 [&>svg]:size-5">{icon}</div>
      <div className="pt-0.5">
        <h1 className="font-display text-title font-semibold text-fg leading-tight">{title}</h1>
        <p className="mt-1 text-callout text-fg-3 leading-relaxed">{body}</p>
      </div>
    </div>
  );
}

export function ComputerRow({ c }: { c: Computer }) {
  const online = c.connection_status === "online";
  return (
    <div className="h-14 px-4 flex items-center gap-3 animate-rise-in">
      <span className="size-9 rounded-container bg-subtle text-fg-2 flex items-center justify-center shrink-0">
        <Monitor className="size-4" />
      </span>
      <span className="min-w-0 flex-1">
        <span className="block text-callout font-medium text-fg truncate">{c.name}</span>
        <span className="block text-footnote text-fg-3 truncate">
          {c.hostname} · {c.os === "macos" ? "macOS" : "Linux"}
        </span>
      </span>
      <span className={`inline-flex items-center gap-2 text-footnote font-medium ${online ? "text-online" : "text-fg-3"}`}>
        <span className={`size-2 rounded-full ${online ? "bg-online" : "bg-fg-4 animate-breathe"}`} />
        {online ? "Online" : "Waiting for connection"}
      </span>
    </div>
  );
}

/** Confirmation card for a pairing requested by the desktop app on this machine. */
export function PairingCard({
  spaceSlug,
  pairing,
  onConfirmed,
  onDismiss,
}: {
  spaceSlug: string;
  pairing: PendingPairing;
  onConfirmed: () => void;
  onDismiss?: () => void;
}) {
  const qc = useQueryClient();
  const { busy, run } = useAction();
  const infoQ = useQuery({
    queryKey: ["pairing", pairing.id],
    queryFn: () => api.getPairing(pairing.id, pairing.code).then((r) => r.pairing),
    retry: false,
  });
  const [name, setName] = useState("");
  useEffect(() => {
    if (infoQ.data && !name) setName(infoQ.data.hostname.replace(/\.local$/, ""));
  }, [infoQ.data]);

  const dismiss = () => {
    clearPendingPairing();
    onDismiss?.();
  };

  if (infoQ.isLoading) {
    return (
      <div className="rounded-dialog border border-line p-5 space-y-3">
        <Skeleton className="h-5 w-44" />
        <Skeleton className="h-4 w-60" />
        <Skeleton className="h-10 w-full rounded-container" />
      </div>
    );
  }

  const gone = (infoQ.error instanceof ApiError && infoQ.error.status === 404) || (infoQ.data && infoQ.data.status !== "pending");
  if (gone || !infoQ.data) {
    return (
      <div className="rounded-dialog border border-line bg-subtle p-5 text-callout text-fg-2 animate-fade-in">
        {infoQ.data?.status === "confirmed"
          ? "This computer is already connected."
          : "This pairing request has expired. The desktop app issues a new one automatically."}
        {onDismiss && (
          <div className="mt-4">
            <Button variant="secondary" size="sm" onClick={dismiss}>
              Dismiss
            </Button>
          </div>
        )}
      </div>
    );
  }

  const info = infoQ.data;
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        void run(async () => {
          await api.confirmPairing(pairing.id, pairing.code, name.trim() || info.hostname);
          clearPendingPairing();
          void qc.invalidateQueries({ queryKey: ["bootstrap", spaceSlug] });
          void qc.invalidateQueries({ queryKey: ["desktop-server"] });
          onConfirmed();
        });
      }}
      className="rounded-container border border-accent shadow-[var(--ring)] bg-card overflow-hidden animate-rise-in"
    >
      <div className="px-5 py-4 flex items-center gap-3.5 border-b border-line">
        <span className="size-11 rounded-container bg-accent-soft text-accent-text flex items-center justify-center shrink-0">
          <Laptop className="size-5" />
        </span>
        <div className="min-w-0 flex-1">
          <div className="text-subhead font-semibold text-fg truncate">{info.hostname}</div>
          <div className="text-footnote text-fg-3 flex items-center gap-1.5">
            {info.os === "macos" && <Apple className="size-3.5" />}
            {info.os === "macos" ? "macOS" : "Linux"} · Sumi desktop app
          </div>
        </div>
        <div className="text-right">
          <div className="text-caption text-fg-3">Code</div>
          <div className="font-mono text-headline font-semibold tracking-[0.18em] text-fg">{pairing.code}</div>
        </div>
      </div>
      <div className="p-5 space-y-4">
        <Field label="Computer name" value={name} onChange={(e) => setName(e.target.value)} maxLength={64} />
        <p className="text-footnote text-fg-3 leading-relaxed">
          Confirm only if this code matches the one in the Sumi app on your computer. It joins your account, and agents you create in any of your spaces can run on it.
        </p>
        <div className="flex items-center gap-2">
          <Button type="submit" size="lg" loading={busy} className="flex-1">
            Connect this computer
          </Button>
          {onDismiss && (
            <Button type="button" variant="ghost" size="lg" onClick={dismiss}>
              Not now
            </Button>
          )}
        </div>
      </div>
    </form>
  );
}

/**
 * Non-intrusive inline card shown in the Computers management page when running
 * inside the Sumi desktop app and this machine has not yet been connected to the
 * active server. Pairing is strictly on-demand.
 */
export function ThisComputerBanner({ spaceSlug }: { spaceSlug: string }) {
  const bridge = getDesktopBridge();
  const [pairing, setPairing] = useState<PendingPairing | null>(null);
  const { busy, run } = useAction();
  const stateQ = useQuery({
    queryKey: ["desktop-server"],
    queryFn: () => fetchDesktopServer(bridge!),
    enabled: Boolean(bridge),
    staleTime: 10_000,
    retry: false,
  });

  if (!bridge) return null;
  if (!pairing && (!stateQ.data || stateQ.data.has_computer_token)) return null;

  const host = stateQ.data?.hostname?.replace(/\.local$/, "") || "This computer";
  const osLabel = stateQ.data?.os === "macos" ? "macOS" : stateQ.data?.os === "linux" ? "Linux" : "Desktop";

  if (pairing) {
    return (
      <div className="px-6 py-4 border-b border-line bg-subtle/40">
        <PairingCard
          spaceSlug={spaceSlug}
          pairing={pairing}
          onConfirmed={() => setPairing(null)}
          onDismiss={() => setPairing(null)}
        />
      </div>
    );
  }

  return (
    <div className="px-6 py-3.5 border-b border-line bg-subtle/40 flex items-center justify-between gap-4 flex-wrap">
      <div className="flex items-center gap-3 min-w-0">
        <span className="size-9 rounded-control bg-accent-soft text-accent-text flex items-center justify-center shrink-0">
          <Laptop className="size-4" />
        </span>
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <span className="text-callout font-semibold text-fg truncate">{host}</span>
            <span className="h-5 px-1.5 rounded-chip bg-card border border-line text-caption font-medium text-fg-2 inline-flex items-center shrink-0">
              This computer · {osLabel}
            </span>
          </div>
          <p className="text-footnote text-fg-3 truncate">
            Not connected to this server yet. Connect it if you want to run agents on this machine.
          </p>
        </div>
      </div>
      <Button
        size="sm"
        variant="secondary"
        loading={busy}
        onClick={() => {
          void run(async () => {
            const ticket = await requestDesktopPairing(bridge);
            setPairing({ id: ticket.id, code: ticket.code });
          });
        }}
      >
        Connect this computer
      </Button>
    </div>
  );
}

export function ComputerStep({ spaceSlug, onNext, nextLabel = "Continue" }: { spaceSlug: string; onNext: () => void; nextLabel?: string }) {
  const qc = useQueryClient();
  const bridge = getDesktopBridge();
  const [pairing, setPairing] = useState<PendingPairing | null>(() => readPendingPairing());
  const [compName, setCompName] = useState("my-computer");
  const [osName, setOsName] = useState<"macos" | "linux">("macos");
  const [serverURL, setServerURL] = useState(() => window.location.origin);
  const [issued, setIssued] = useState<string | null>(null);
  const [includeInstall, setIncludeInstall] = useState(false);
  const [manual, setManual] = useState(false);
  const { busy, run } = useAction();
  const pairAction = useAction();
  const bootQ = useSpaceBoot(spaceSlug, true);
  const desktopQ = useQuery({
    queryKey: ["desktop-server"],
    queryFn: () => fetchDesktopServer(bridge!),
    enabled: Boolean(bridge),
    staleTime: 10_000,
    retry: false,
  });
  const computers = bootQ.data ? ownComputers(bootQ.data) : [];
  const anyOnline = computers.some((c) => c.connection_status === "online");
  const canPairThisComputer = Boolean(bridge && desktopQ.data && !desktopQ.data.has_computer_token);
  const effectiveServerURL = serverURL.trim().replace(/\/+$/, "") || window.location.origin;
  const command = issued ? buildManualConnectCommand(effectiveServerURL, issued, includeInstall) : "";

  return (
    <div className="space-y-6">
      <StepHeading
        icon={<Monitor />}
        title="Connect a computer"
        body="Agents run on a computer you own. Their workspace, memory and coding-agent logins stay on that machine."
      />

      {pairing ? (
        <PairingCard spaceSlug={spaceSlug} pairing={pairing} onConfirmed={() => setPairing(null)} onDismiss={() => setPairing(null)} />
      ) : issued ? (
        <div className="space-y-3 animate-rise-in">
          <Field
            label="Server URL reachable from this computer"
            value={serverURL}
            onChange={(e) => setServerURL(e.target.value)}
            placeholder="http://100.x.y.z:8087"
            hint="Edit if this machine reaches your server via Tailscale, LAN IP, or a public URL."
          />
          <div className="flex items-center justify-between gap-2">
            <div className="text-callout font-medium text-fg">Run this on {compName}</div>
            <label className="inline-flex items-center gap-1.5 text-caption text-fg-3 cursor-pointer select-none">
              <input
                type="checkbox"
                checked={includeInstall}
                onChange={(e) => setIncludeInstall(e.target.checked)}
                className="size-3.5 rounded accent-[var(--accent)]"
              />
              Include install curl
            </label>
          </div>
          <div className="rounded-container border border-line bg-subtle p-3.5 flex items-start gap-3">
            <Terminal className="size-4 text-fg-3 mt-0.5 shrink-0" />
            <code className="flex-1 font-mono text-footnote break-all text-fg-2 leading-relaxed">{command}</code>
            <CopyButton text={command} />
          </div>
          <p className="text-footnote text-fg-3">The token is shown once. Keep it private.</p>
        </div>
      ) : computers.length > 0 && !manual ? null : (
        <div className="space-y-4">
          {canPairThisComputer && (
            <div className="rounded-container border border-line bg-subtle px-4 py-3.5 flex items-center justify-between gap-3 flex-wrap">
              <div className="flex items-start gap-3 min-w-0">
                <Laptop className="size-5 text-accent-text shrink-0 mt-0.5" />
                <div className="text-callout text-fg-2 leading-relaxed">
                  <span className="font-medium text-fg">
                    {desktopQ.data?.hostname?.replace(/\.local$/, "") || "This computer"}
                  </span>{" "}
                  is not connected to this server yet.
                </div>
              </div>
              <Button
                type="button"
                size="sm"
                variant="secondary"
                loading={pairAction.busy}
                onClick={() => {
                  void pairAction.run(async () => {
                    const ticket = await requestDesktopPairing(bridge!);
                    setPairing({ id: ticket.id, code: ticket.code });
                  });
                }}
              >
                Connect this computer
              </Button>
            </div>
          )}
          <form
            onSubmit={(e: FormEvent) => {
              e.preventDefault();
              void run(async () => {
                const res = await api.pairComputer(compName.trim(), compName.trim(), osName);
                setIssued(res.token);
                void qc.invalidateQueries({ queryKey: ["bootstrap", spaceSlug] });
              });
            }}
            className="space-y-3"
          >
            <div className="text-footnote font-medium text-fg-2">Connect any machine with a command</div>
            <div className="flex items-end gap-2">
              <div className="flex-1">
                <Field label="Computer name" value={compName} onChange={(e) => setCompName(e.target.value)} required />
              </div>
              <Segmented
                value={osName}
                onChange={setOsName}
                options={[
                  { value: "macos", label: "macOS" },
                  { value: "linux", label: "Linux" },
                ]}
              />
            </div>
            <Field
              label="Server URL"
              value={serverURL}
              onChange={(e) => setServerURL(e.target.value)}
              placeholder="http://100.x.y.z:8087"
              hint="Address the computer can reach (e.g. Tailscale or LAN IP). Computers connect outbound via WebSocket."
            />
            <label className="inline-flex items-center gap-1.5 text-footnote text-fg-2 cursor-pointer select-none">
              <input
                type="checkbox"
                checked={includeInstall}
                onChange={(e) => setIncludeInstall(e.target.checked)}
                className="size-3.5 rounded accent-[var(--accent)]"
              />
              Include install curl
            </label>
            <Button type="submit" variant="secondary" loading={busy} icon={<Terminal />} className="w-full">
              Generate connect command
            </Button>
          </form>
        </div>
      )}

      {computers.length > 0 && (
        <div className="rounded-container border border-line bg-card divide-y divide-line overflow-hidden">
          {computers.map((c) => (
            <ComputerRow key={c.id} c={c} />
          ))}
        </div>
      )}
      {computers.length > 0 && !manual && !issued && !pairing && (
        <button type="button" onClick={() => setManual(true)} className="text-callout text-accent-text hover:underline underline-offset-2">
          Connect another computer
        </button>
      )}

      <div className="flex items-center justify-between pt-1">
        <button type="button" onClick={onNext} className="text-callout text-fg-3 hover:text-fg">
          Skip for now
        </button>
        <Button size="lg" disabled={computers.length === 0} onClick={onNext}>
          {anyOnline || computers.length === 0 ? nextLabel : `${nextLabel} while it connects`}
        </Button>
      </div>
    </div>
  );
}

export function AgentStep({
  spaceSlug,
  onDone,
  onSkip,
}: {
  spaceSlug: string;
  onDone: (agent: Member) => void;
  onSkip: () => void;
}) {
  const qc = useQueryClient();
  const bootQ = useSpaceBoot(spaceSlug, false);
  const computers = bootQ.data ? ownComputers(bootQ.data) : [];

  return (
    <div className="space-y-6">
      <StepHeading
        icon={<Bot />}
        title="Create your first agent"
        body="An agent is a persistent teammate with its own role, memory and workspace. You can add more later."
      />
      {bootQ.isLoading ? (
        <div className="space-y-3">
          <Skeleton className="h-14 w-full rounded-dialog" />
          <Skeleton className="h-24 w-full rounded-dialog" />
        </div>
      ) : computers.length === 0 ? (
        <div className="rounded-dialog border border-line bg-subtle p-4 text-callout text-fg-2">
          Connect a computer first. Agents need a computer to run on.
        </div>
      ) : (
        <AgentForm
          spaceSlug={spaceSlug}
          computers={computers}
          onCreated={(agent) => {
            void qc.invalidateQueries({ queryKey: ["bootstrap", spaceSlug] });
            onDone(agent);
          }}
          footer={(submit) => (
            <div className="flex items-center justify-between pt-1">
              <button type="button" onClick={onSkip} className="text-callout text-fg-3 hover:text-fg">
                Skip for now
              </button>
              {submit}
            </div>
          )}
        />
      )}
      {computers.length === 0 && (
        <div className="flex justify-start">
          <button type="button" onClick={onSkip} className="text-callout text-fg-3 hover:text-fg">
            Skip for now
          </button>
        </div>
      )}
    </div>
  );
}

function buildManualConnectCommand(serverURL: string, token: string, includeInstall: boolean): string {
  const base = `sumi computer --server ${serverURL} --token ${token}`;
  if (!includeInstall) return base;
  return `sh -c 'set -e; BIN=$(command -v sumi 2>/dev/null || true); [ -n "$BIN" ] || [ ! -x "$HOME/.sumi/bin/sumi" ] || BIN="$HOME/.sumi/bin/sumi"; if [ -z "$BIN" ]; then OS=$(uname -s | sed "s/Darwin/apple-darwin/;s/Linux/unknown-linux-gnu/"); ARCH=$(uname -m | sed "s/arm64/aarch64/;s/amd64/x86_64/"); VER=$(curl -fsSL https://github.com/abcdlsj/sumi/releases/latest/download/latest.json | sed -n "s/.*\\"version\\"[[:space:]]*:[[:space:]]*\\"\\([^\\"]*\\)\\".*/\\1/p" | head -n 1); mkdir -p "$HOME/.sumi/releases/v$VER" "$HOME/.sumi/bin"; curl -fsSL "https://github.com/abcdlsj/sumi/releases/download/v$VER/sumi-$VER-$ARCH-$OS" -o "$HOME/.sumi/releases/v$VER/sumi"; chmod +x "$HOME/.sumi/releases/v$VER/sumi"; ln -sfn "$HOME/.sumi/releases/v$VER/sumi" "$HOME/.sumi/bin/sumi"; BIN="$HOME/.sumi/bin/sumi"; fi; exec "$BIN" computer --server "${serverURL}" --token "${token}"'`;
}

/**
 * Management-page modal for adding a Computer. Keeps a focused layout without
 * onboarding chrome, and supports optional Tailnet discovery + SSH 1-click connect/install.
 */
export function ConnectComputerModal({
  open,
  onClose,
  onConnected,
  spaceSlug,
}: {
  open: boolean;
  onClose: () => void;
  onConnected?: () => void;
  spaceSlug: string;
}) {
  const qc = useQueryClient();
  const toast = useToast();
  const bridge = getDesktopBridge();

  const [pairing, setPairing] = useState<PendingPairing | null>(null);
  const [scanTailnet, setScanTailnet] = useState(false);
  const [selectedPeerIDs, setSelectedPeerIDs] = useState<string[]>([]);
  const [peerErrors, setPeerErrors] = useState<Record<string, string>>({});
  const [compName, setCompName] = useState("");
  const [osName, setOsName] = useState<"macos" | "linux">("macos");
  const [serverURL, setServerURL] = useState(() => window.location.origin);
  const [serverURLTouched, setServerURLTouched] = useState(false);
  const [issued, setIssued] = useState<{ token: string; name: string } | null>(null);
  const [includeInstall, setIncludeInstall] = useState(false);

  const pairAction = useAction();
  const manualAction = useAction();
  const tailnetAction = useAction();

  useEffect(() => {
    if (!open) {
      setPairing(null);
      setSelectedPeerIDs([]);
      setPeerErrors({});
      setIssued(null);
      setIncludeInstall(false);
      setCompName("");
      setServerURLTouched(false);
      setServerURL(window.location.origin);
    }
  }, [open]);

  const desktopQ = useQuery({
    queryKey: ["desktop-server"],
    queryFn: () => fetchDesktopServer(bridge!),
    enabled: open && Boolean(bridge),
    staleTime: 10_000,
    retry: false,
  });

  const tailnetQ = useQuery({
    queryKey: ["tailnet-computers", spaceSlug],
    queryFn: () => api.discoverTailnetComputers(spaceSlug, true),
    enabled: open && scanTailnet,
    staleTime: 15_000,
    retry: false,
  });

  useEffect(() => {
    if (!serverURLTouched && tailnetQ.data?.suggested_server_url) {
      setServerURL(tailnetQ.data.suggested_server_url);
    }
  }, [tailnetQ.data?.suggested_server_url, serverURLTouched]);

  const canPairThisComputer = Boolean(bridge && desktopQ.data && !desktopQ.data.has_computer_token);
  const effectiveServerURL = serverURL.trim().replace(/\/+$/, "") || window.location.origin;
  const peers = tailnetQ.data?.peers ?? [];
  const selectedPeers = peers.filter((p) => selectedPeerIDs.includes(p.id) && p.ssh_reachable && !p.connected);
  const needsInstallCount = selectedPeers.filter((p) => !p.sumi_installed).length;

  const togglePeer = (peer: TailnetPeer) => {
    if (peer.connected) return;
    if (!peer.ssh_reachable) {
      // Non-SSH peer: prefill the manual form with this peer's hostname, OS, and Tailnet Server URL.
      setCompName(peer.hostname);
      setOsName(peer.os);
      if (tailnetQ.data?.suggested_server_url && !serverURLTouched) {
        setServerURL(tailnetQ.data.suggested_server_url);
      }
      setSelectedPeerIDs([]);
      return;
    }
    setSelectedPeerIDs((prev) => (prev.includes(peer.id) ? prev.filter((id) => id !== peer.id) : [...prev, peer.id]));
  };

  const handleConnectSelectedPeers = () => {
    if (selectedPeers.length === 0) return;
    setPeerErrors({});
    void tailnetAction.run(async () => {
      let connectedCount = 0;
      const nextErrors: Record<string, string> = {};
      for (const peer of selectedPeers) {
        try {
          await api.connectTailnetComputer(spaceSlug, {
            peer_id: peer.id,
            name: peer.hostname,
            server_url: effectiveServerURL,
            install_if_missing: true,
          });
          connectedCount++;
        } catch (err) {
          nextErrors[peer.id] = err instanceof Error ? err.message : "Failed to connect";
        }
      }
      setPeerErrors(nextErrors);
      if (connectedCount > 0) {
        void qc.invalidateQueries({ queryKey: ["bootstrap", spaceSlug] });
        void qc.invalidateQueries({ queryKey: ["tailnet-computers", spaceSlug] });
        toast(
          connectedCount === 1
            ? `Connected ${selectedPeers[0].hostname}`
            : `Connected ${connectedCount} computers`,
          "success",
        );
      }
      if (Object.keys(nextErrors).length === 0) {
        setSelectedPeerIDs([]);
        if (onConnected) onConnected();
        else onClose();
      } else {
        setSelectedPeerIDs(Object.keys(nextErrors));
      }
    });
  };

  return (
    <Modal
      open={open}
      onClose={() => {
        if (!tailnetAction.busy && !manualAction.busy) onClose();
      }}
      label="Connect computer"
      title="Connect computer"
      description="Run agents on your Mac or Linux machines. Workspace and logins stay local."
      width={500}
    >
      <div className="px-4 sm:px-6 pb-5 pt-3 space-y-4">
        {pairing ? (
          <PairingCard
            spaceSlug={spaceSlug}
            pairing={pairing}
            onConfirmed={() => {
              setPairing(null);
              if (onConnected) onConnected();
              else onClose();
            }}
            onDismiss={() => setPairing(null)}
          />
        ) : issued ? (
          <div className="space-y-3.5 animate-rise-in">
            <Field
              label="Server URL"
              value={serverURL}
              onChange={(e) => {
                setServerURLTouched(true);
                setServerURL(e.target.value);
              }}
              placeholder="http://100.x.y.z:8087"
              hint="Editable if this machine reaches your server via a different IP or domain."
            />
            <div className="space-y-2">
              <div className="flex items-center justify-between gap-2">
                <span className="text-footnote font-medium text-fg-2">Run on {issued.name}</span>
                <label className="inline-flex items-center gap-1.5 text-caption text-fg-3 cursor-pointer select-none">
                  <input
                    type="checkbox"
                    checked={includeInstall}
                    onChange={(e) => setIncludeInstall(e.target.checked)}
                    className="size-3.5 rounded accent-[var(--accent)]"
                  />
                  Include install curl
                </label>
              </div>
              <div className="rounded-container border border-line bg-subtle p-3 flex items-start gap-2.5">
                <Terminal className="size-4 text-fg-3 mt-0.5 shrink-0" />
                <code className="flex-1 font-mono text-caption break-all text-fg-2 leading-relaxed">
                  {buildManualConnectCommand(effectiveServerURL, issued.token, includeInstall)}
                </code>
                <CopyButton text={buildManualConnectCommand(effectiveServerURL, issued.token, includeInstall)} />
              </div>
              <p className="text-caption text-fg-4">The token is shown once. Keep it private.</p>
            </div>
            <div className="flex items-center justify-end gap-2 pt-1">
              <Button
                type="button"
                variant="ghost"
                onClick={() => {
                  setIssued(null);
                  setCompName("");
                }}
              >
                Connect another
              </Button>
              <Button
                type="button"
                onClick={() => {
                  if (onConnected) onConnected();
                  else onClose();
                }}
              >
                Done
              </Button>
            </div>
          </div>
        ) : (
          <>
            {canPairThisComputer && (
              <div className="rounded-container border border-line bg-subtle/60 px-3.5 py-2.5 flex items-center justify-between gap-3">
                <div className="flex items-center gap-2.5 min-w-0">
                  <Laptop className="size-4 text-accent-text shrink-0" />
                  <span className="text-footnote text-fg-2 truncate">
                    <span className="font-medium text-fg">
                      {desktopQ.data?.hostname?.replace(/\.local$/, "") || "This computer"}
                    </span>{" "}
                    is not paired yet
                  </span>
                </div>
                <Button
                  type="button"
                  size="sm"
                  variant="secondary"
                  loading={pairAction.busy}
                  onClick={() => {
                    void pairAction.run(async () => {
                      const ticket = await requestDesktopPairing(bridge!);
                      setPairing({ id: ticket.id, code: ticket.code });
                    });
                  }}
                >
                  Pair this machine
                </Button>
              </div>
            )}

            <div className="rounded-container border border-line bg-subtle/40 px-3.5 py-2.5 space-y-2.5">
              <div className="flex items-center justify-between gap-2">
                <label className="inline-flex items-center gap-2 text-footnote font-medium text-fg cursor-pointer select-none">
                  <input
                    type="checkbox"
                    checked={scanTailnet}
                    onChange={(e) => {
                      setScanTailnet(e.target.checked);
                      if (!e.target.checked) {
                        setSelectedPeerIDs([]);
                        setPeerErrors({});
                      }
                    }}
                    className="size-3.5 rounded accent-[var(--accent)]"
                  />
                  <span>Scan Tailnet machines</span>
                </label>
                {scanTailnet && (
                  <IconButton
                    label="Rescan Tailnet"
                    disabled={tailnetQ.isFetching}
                    onClick={() => void tailnetQ.refetch()}
                  >
                    <RefreshCw className={tailnetQ.isFetching ? "animate-spin" : ""} />
                  </IconButton>
                )}
              </div>

              {scanTailnet && (
                <div>
                  {tailnetQ.isLoading ? (
                    <div className="py-2 flex items-center gap-2 text-footnote text-fg-3">
                      <Loader2 className="size-3.5 animate-spin" />
                      <span>Checking online Tailnet peers and SSH…</span>
                    </div>
                  ) : tailnetQ.isError ? (
                    <p className="text-footnote text-danger">
                      {tailnetQ.error instanceof Error ? tailnetQ.error.message : "Failed to scan Tailnet"}
                    </p>
                  ) : !tailnetQ.data?.available ? (
                    <p className="text-footnote text-fg-3">
                      {tailnetQ.data?.reason || "Tailscale is not running on this server."}
                    </p>
                  ) : peers.length === 0 ? (
                    <p className="text-footnote text-fg-3">
                      No other online Mac or Linux machines found on your Tailnet.
                    </p>
                  ) : (
                    <div className="rounded-control border border-line bg-panel divide-y divide-line max-h-[200px] overflow-y-auto scroll-thin">
                      {peers.map((p) => {
                        const checked = selectedPeerIDs.includes(p.id);
                        const errMsg = peerErrors[p.id];
                        return (
                          <div key={p.id} className="px-3 py-2">
                            <button
                              type="button"
                              disabled={p.connected || tailnetAction.busy}
                              onClick={() => togglePeer(p)}
                              className="w-full flex items-center gap-2.5 text-left disabled:opacity-60"
                            >
                              {p.connected ? (
                                <Check className="size-3.5 text-online shrink-0" />
                              ) : p.ssh_reachable ? (
                                <input
                                  type="checkbox"
                                  readOnly
                                  tabIndex={-1}
                                  checked={checked}
                                  aria-label={`Select ${p.hostname}`}
                                  className="size-3.5 rounded accent-[var(--accent)] pointer-events-none shrink-0"
                                />
                              ) : (
                                <Monitor className="size-3.5 text-fg-4 shrink-0" />
                              )}
                              <div className="min-w-0 flex-1">
                                <div className="text-footnote font-medium text-fg truncate">{p.hostname}</div>
                                <div className="font-mono text-caption text-fg-4 truncate">
                                  {p.ip} · {p.os === "macos" ? "macOS" : "Linux"}
                                </div>
                              </div>
                              <div className="shrink-0 text-right">
                                {p.connected ? (
                                  <span className="text-caption text-fg-4">Connected</span>
                                ) : p.ssh_reachable ? (
                                  p.sumi_installed ? (
                                    <span className="inline-flex items-center gap-1.5 text-caption text-online font-medium">
                                      <span className="size-1.5 rounded-full bg-online" />
                                      sumi ready
                                    </span>
                                  ) : (
                                    <span className="text-caption text-fg-2">SSH · auto-install</span>
                                  )
                                ) : (
                                  <span className="text-caption text-fg-4">Manual</span>
                                )}
                              </div>
                            </button>
                            {errMsg && <div className="mt-1 pl-6 text-caption text-danger">{errMsg}</div>}
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              )}
            </div>

            {selectedPeers.length > 0 ? (
              <div className="space-y-3.5">
                <Field
                  label="Server URL"
                  value={serverURL}
                  onChange={(e) => {
                    setServerURLTouched(true);
                    setServerURL(e.target.value);
                  }}
                  placeholder="http://100.x.y.z:8087"
                  hint="Address the selected Tailnet machines will connect back to."
                />
                <div className="flex items-center justify-end gap-2 pt-1">
                  <Button
                    type="button"
                    variant="ghost"
                    disabled={tailnetAction.busy}
                    onClick={() => setSelectedPeerIDs([])}
                  >
                    Back
                  </Button>
                  <Button
                    type="button"
                    loading={tailnetAction.busy}
                    onClick={handleConnectSelectedPeers}
                  >
                    {needsInstallCount > 0
                      ? `Install & connect (${selectedPeers.length})`
                      : `Connect selected (${selectedPeers.length})`}
                  </Button>
                </div>
              </div>
            ) : (
              <form
                onSubmit={(e: FormEvent) => {
                  e.preventDefault();
                  const trimmed = compName.trim();
                  if (!trimmed) return;
                  void manualAction.run(async () => {
                    const res = await api.pairComputer(trimmed, trimmed, osName);
                    setIssued({ token: res.token, name: trimmed });
                    void qc.invalidateQueries({ queryKey: ["bootstrap", spaceSlug] });
                  });
                }}
                className="space-y-3.5"
              >
                <div className="flex items-end gap-2.5">
                  <div className="flex-1 min-w-0">
                    <Field
                      label="Computer name"
                      value={compName}
                      onChange={(e) => setCompName(e.target.value)}
                      placeholder="e.g. dev-box or mac-mini"
                      required
                    />
                  </div>
                  <Segmented
                    value={osName}
                    onChange={setOsName}
                    options={[
                      { value: "macos", label: "macOS" },
                      { value: "linux", label: "Linux" },
                    ]}
                  />
                </div>
                <Field
                  label="Server URL"
                  value={serverURL}
                  onChange={(e) => {
                    setServerURLTouched(true);
                    setServerURL(e.target.value);
                  }}
                  placeholder="http://100.x.y.z:8087"
                  hint="Reachable address from that machine (Tailscale IP, LAN IP, or domain)."
                />
                <div className="flex items-center justify-between gap-3 pt-1 flex-wrap">
                  <label className="inline-flex items-center gap-1.5 text-footnote text-fg-2 cursor-pointer select-none">
                    <input
                      type="checkbox"
                      checked={includeInstall}
                      onChange={(e) => setIncludeInstall(e.target.checked)}
                      className="size-3.5 rounded accent-[var(--accent)]"
                    />
                    <span>Include install curl</span>
                  </label>
                  <div className="flex items-center gap-2 ml-auto">
                    <Button type="button" variant="ghost" disabled={manualAction.busy} onClick={onClose}>
                      Cancel
                    </Button>
                    <Button
                      type="submit"
                      loading={manualAction.busy}
                      disabled={!compName.trim()}
                      icon={<Terminal />}
                    >
                      Generate command
                    </Button>
                  </div>
                </div>
              </form>
            )}
          </>
        )}
      </div>
    </Modal>
  );
}
