import { useState, type FormEvent } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Check, Copy, Plus, Trash2, Webhook } from "lucide-react";
import { api, formatTimestamp } from "../api";
import { Button, Field, Modal, useAction, useToast } from "./ui";

export function ChannelWebhooksModal({
  open,
  onClose,
  spaceSlug,
  convID,
  channelSlug,
}: {
  open: boolean;
  onClose: () => void;
  spaceSlug: string;
  convID: string;
  channelSlug: string;
}) {
  const qc = useQueryClient();
  const toast = useToast();
  const [name, setName] = useState("");
  const [created, setCreated] = useState<{ name: string; path: string } | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const createAct = useAction();
  const deleteAct = useAction();

  const listQ = useQuery({
    queryKey: ["channel-webhooks", spaceSlug, convID],
    queryFn: () => api.listChannelWebhooks(spaceSlug, convID),
    enabled: open,
  });

  const origin = typeof window !== "undefined" ? window.location.origin : "";
  const fullURL = created ? `${origin}${created.path}` : "";
  const curlSnippet = created
    ? `curl -X POST '${fullURL}' -H 'Content-Type: application/json' -d '{"title":"CI","body":"Build failed on main @Ink"}'`
    : "";

  const copyText = async (key: string, value: string) => {
    try {
      await navigator.clipboard.writeText(value);
      setCopiedKey(key);
      toast("Copied to clipboard", "success");
      setTimeout(() => setCopiedKey((cur) => (cur === key ? null : cur)), 1800);
    } catch {
      toast("Failed to copy", "error");
    }
  };

  const handleCreate = (e: FormEvent) => {
    e.preventDefault();
    const trimmed = name.trim();
    if (!trimmed) return;
    void createAct.run(async () => {
      const res = await api.createChannelWebhook(spaceSlug, convID, trimmed);
      setName("");
      setCreated({ name: res.webhook.name, path: res.path });
      toast(`Created webhook "${res.webhook.name}"`, "success");
      await qc.invalidateQueries({ queryKey: ["channel-webhooks", spaceSlug, convID] });
    });
  };

  return (
    <Modal
      open={open}
      onClose={() => {
        setCreated(null);
        onClose();
      }}
      label="Incoming webhooks"
      title={`Webhooks for #${channelSlug}`}
      description="Post CI alerts, GitHub webhooks, or cron notifications into this channel. Supports GitHub X-GitHub-Event payloads natively and optional ?mention=AgentName to wake agents."
      width={540}
    >
      <div className="px-6 pb-6 pt-3 space-y-4">
        <form onSubmit={handleCreate} className="flex items-end gap-2">
          <div className="flex-1 min-w-0">
            <Field
              label="New webhook name"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="e.g. GitHub Actions, Sentry, Nightly Cron"
              maxLength={80}
            />
          </div>
          <Button type="submit" variant="primary" icon={<Plus />} loading={createAct.busy} disabled={!name.trim()}>
            Create
          </Button>
        </form>

        {created && (
          <div className="rounded-container border border-accent/40 bg-accent-soft/40 p-3.5 space-y-2.5">
            <div className="flex items-center justify-between gap-2">
              <span className="text-footnote font-semibold text-fg">
                Webhook URL for “{created.name}” (shown once)
              </span>
              <Button
                type="button"
                size="sm"
                variant="secondary"
                icon={copiedKey === "url" ? <Check /> : <Copy />}
                onClick={() => void copyText("url", fullURL)}
              >
                {copiedKey === "url" ? "Copied" : "Copy URL"}
              </Button>
            </div>
            <pre className="p-2 rounded-chip bg-card border border-line text-caption font-mono text-fg-2 overflow-x-auto select-all">
              {fullURL}
            </pre>
            <div className="flex items-center justify-between gap-2 pt-1">
              <span className="text-caption text-fg-3">Example curl</span>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                icon={copiedKey === "curl" ? <Check /> : <Copy />}
                onClick={() => void copyText("curl", curlSnippet)}
              >
                {copiedKey === "curl" ? "Copied" : "Copy curl"}
              </Button>
            </div>
            <pre className="p-2 rounded-chip bg-card border border-line text-caption font-mono text-fg-3 overflow-x-auto select-all">
              {curlSnippet}
            </pre>
          </div>
        )}

        <div className="space-y-1.5">
          <div className="text-caption font-medium text-fg-3">Active webhooks</div>
          {listQ.isLoading ? (
            <div className="py-4 text-footnote text-fg-4">Loading…</div>
          ) : (listQ.data?.webhooks.length ?? 0) === 0 ? (
            <div className="py-5 px-3 rounded-container border border-dashed border-line text-center text-footnote text-fg-4">
              No incoming webhooks configured for #{channelSlug}.
            </div>
          ) : (
            <div className="divide-y divide-line rounded-container border border-line bg-card overflow-hidden">
              {listQ.data?.webhooks.map((wh) => (
                <div key={wh.id} className="px-3 py-2.5 flex items-center justify-between gap-3">
                  <div className="min-w-0 flex items-center gap-2.5">
                    <Webhook className="size-3.5 text-fg-4 shrink-0" />
                    <div className="min-w-0">
                      <div className="text-footnote font-medium text-fg truncate">{wh.name}</div>
                      <div className="text-caption text-fg-4 font-mono flex items-center gap-2 flex-wrap">
                        <span>{wh.token_prefix}…</span>
                        <span>·</span>
                        <span>{wh.last_used_at ? `Last used ${formatTimestamp(wh.last_used_at)}` : "Never used"}</span>
                      </div>
                    </div>
                  </div>
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    icon={<Trash2 className="text-danger" />}
                    loading={deleteAct.busy}
                    onClick={() =>
                      void deleteAct.run(async () => {
                        await api.deleteChannelWebhook(spaceSlug, convID, wh.id);
                        toast(`Revoked webhook "${wh.name}"`, "success");
                        await qc.invalidateQueries({ queryKey: ["channel-webhooks", spaceSlug, convID] });
                      })
                    }
                  >
                    Revoke
                  </Button>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </Modal>
  );
}
