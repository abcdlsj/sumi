import { useEffect, useState, type FormEvent, type ReactNode } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Apple, Bot, Laptop, Monitor, Terminal } from "lucide-react";
import { api, ApiError, ownComputers, type Computer, type Member } from "../api";
import { clearPendingPairing, readPendingPairing, type PendingPairing } from "../pairing";
import { fetchDesktopServer, getDesktopBridge, requestDesktopPairing } from "../shell";
import { AgentForm } from "./AgentForm";
import { Button, CopyButton, Field, Segmented, Skeleton, useAction } from "./ui";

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
  const command = issued ? `sumi computer --server ${effectiveServerURL} --token ${issued}` : "";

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
          <div className="text-callout font-medium text-fg">Run this on {compName}</div>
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
