import { useEffect, useMemo, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Archive, Bot, Check, Hash, Paperclip, X } from "lucide-react";
import {
  api,
  ownComputers,
  type ACPProvider,
  type BootstrapData,
  type RaftImportAgentCandidate,
  type RaftImportChannelCandidate,
  type RaftImportExecuteResult,
  type RaftImportPreviewResult,
} from "../api";
import { Badge, Button, Field, Modal, Select, useAction, useToast } from "./ui";

const PROVIDER_LABELS: Record<ACPProvider, string> = {
  claude: "Claude Code",
  codex: "Codex",
  agy: "Antigravity",
  pi: "pi",
};

interface EditableAgentRow {
  key: string;
  selected: boolean;
  sourceDir: string;
  displayName: string;
  roleText: string;
  hasLocalFiles: boolean;
  hasMemoryMD: boolean;
  memoryBytes: number;
  notesCount: number;
  workspaceFileCount: number;
  alreadyExists: boolean;
  migrateFiles: boolean;
}

interface EditableChannelRow {
  key: string;
  selected: boolean;
  sourceName: string;
  slug: string;
  alreadyExists: boolean;
}

function formatBytesShort(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(kb >= 10 ? 0 : 1)} KB`;
  return `${(kb / 1024).toFixed(1)} MB`;
}

export function RaftImportModal({
  open,
  boot,
  onClose,
}: {
  open: boolean;
  boot: BootstrapData;
  onClose: () => void;
}) {
  const qc = useQueryClient();
  const toast = useToast();
  const previewAct = useAction();
  const importAct = useAction();
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const computers = useMemo(() => ownComputers(boot), [boot]);
  const onlineComputers = useMemo(
    () => computers.filter((c) => c.connection_status === "online"),
    [computers],
  );

  const [step, setStep] = useState<"source" | "review" | "done">("source");
  const [computerID, setComputerID] = useState<string>("");
  const [raftHome, setRaftHome] = useState<string>("");
  const [exportZip, setExportZip] = useState<File | null>(null);
  const [preview, setPreview] = useState<RaftImportPreviewResult | null>(null);
  const [channels, setChannels] = useState<EditableChannelRow[]>([]);
  const [agents, setAgents] = useState<EditableAgentRow[]>([]);
  const [provider, setProvider] = useState<ACPProvider>("claude");
  const [model, setModel] = useState<string>("");
  const [result, setResult] = useState<RaftImportExecuteResult | null>(null);

  useEffect(() => {
    if (!open) return;
    setStep("source");
    setPreview(null);
    setChannels([]);
    setAgents([]);
    setResult(null);
    setExportZip(null);
    setRaftHome("");
    const preferred = onlineComputers[0] ?? computers[0];
    setComputerID(preferred?.id ?? "");
    const firstProv = preferred?.acp_providers?.[0];
    if (firstProv) setProvider(firstProv);
  }, [open, onlineComputers, computers]);

  const selectedComputer = useMemo(
    () => computers.find((c) => c.id === computerID),
    [computers, computerID],
  );

  const availableProviders = useMemo<ACPProvider[]>(() => {
    const detected = selectedComputer?.acp_providers ?? [];
    if (detected.length > 0) return detected;
    return ["claude", "codex", "agy", "pi"];
  }, [selectedComputer]);

  useEffect(() => {
    if (!availableProviders.includes(provider) && availableProviders.length > 0) {
      setProvider(availableProviders[0]);
    }
  }, [availableProviders, provider]);

  const handleScan = () => {
    void previewAct.run(async () => {
      const res = await api.previewRaftImport(boot.space.slug, {
        computerID: computerID || undefined,
        raftHome: raftHome.trim() || undefined,
        exportZip,
      });
      setPreview(res);
      setChannels(
        res.channels.map((ch: RaftImportChannelCandidate, idx: number) => ({
          key: ch.source_id || `${ch.slug}-${idx}`,
          selected: !ch.already_exists,
          sourceName: ch.source_name,
          slug: ch.slug,
          alreadyExists: ch.already_exists,
        })),
      );
      setAgents(
        res.agents.map((ag: RaftImportAgentCandidate, idx: number) => ({
          key: ag.source_dir || ag.source_id || `${ag.display_name}-${idx}`,
          selected: !ag.already_exists,
          sourceDir: ag.source_dir ?? "",
          displayName: ag.display_name,
          roleText: ag.role_text ?? "",
          hasLocalFiles: ag.has_local_files,
          hasMemoryMD: ag.has_memory_md,
          memoryBytes: ag.memory_bytes,
          notesCount: ag.notes_count,
          workspaceFileCount: ag.workspace_file_count,
          alreadyExists: ag.already_exists,
          migrateFiles: ag.has_local_files,
        })),
      );
      setStep("review");
    });
  };

  const selectedChannels = channels.filter((c) => c.selected && c.slug.trim() !== "");
  const selectedAgents = agents.filter((a) => a.selected && a.displayName.trim() !== "");

  const handleExecute = () => {
    void importAct.run(async () => {
      const res = await api.executeRaftImport(boot.space.slug, {
        computer_id: computerID || undefined,
        raft_home: preview?.raft_home || raftHome.trim() || undefined,
        channels: selectedChannels.map((c) => ({ slug: c.slug.trim(), kind: "public" })),
        agents: selectedAgents.map((a) => ({
          source_dir: a.sourceDir || undefined,
          display_name: a.displayName.trim(),
          role_text: a.roleText.trim() || undefined,
          driver_kind: "acp",
          driver_config: {
            provider,
            model: model.trim() || undefined,
          },
          migrate_files: a.hasLocalFiles && a.migrateFiles,
        })),
      });
      setResult(res);
      setStep("done");
      void qc.invalidateQueries({ queryKey: ["bootstrap", boot.space.slug] });
      toast(
        `Imported ${res.channels_created} channel${res.channels_created === 1 ? "" : "s"} and ${res.agents_created} agent${res.agents_created === 1 ? "" : "s"}`,
        "success",
      );
    });
  };

  return (
    <Modal
      open={open}
      onClose={onClose}
      label="Import from Raft"
      title="Import from Raft"
      description="Bring public channels and local Raft agents into this space."
      width={560}
    >
      {step === "source" && (
        <div className="space-y-4">
          {computers.length > 0 ? (
            <div className="space-y-3">
              <div>
                <label className="block text-footnote font-medium text-fg mb-1.5">
                  Computer for local Raft agents
                </label>
                <Select
                  value={computerID}
                  onChange={setComputerID}
                  options={[
                    ...computers.map((c) => ({
                      value: c.id,
                      label: `${c.name}${c.connection_status === "online" ? "" : " (offline)"}`,
                    })),
                    { value: "", label: "Skip local ~/.raft scan" },
                  ]}
                />
              </div>
              {computerID && (
                <Field
                  label="Raft data directory (optional)"
                  value={raftHome}
                  onChange={(e) => setRaftHome(e.target.value)}
                  placeholder="~/.raft"
                  hint="Leave blank to auto-detect ~/.raft or ~/.slock on the selected computer."
                />
              )}
            </div>
          ) : (
            <div className="rounded-control border border-line bg-subtle px-3 py-2.5 text-footnote text-fg-3">
              No computers connected yet. You can still upload a Raft export zip to import channels.
            </div>
          )}

          <div>
            <div className="text-footnote font-medium text-fg mb-1.5">
              Raft export zip (optional)
            </div>
            <input
              ref={fileInputRef}
              type="file"
              accept=".zip,application/zip"
              className="hidden"
              onChange={(e) => setExportZip(e.target.files?.[0] ?? null)}
            />
            {exportZip ? (
              <div className="h-10 px-3 rounded-control border border-line bg-subtle flex items-center gap-2.5">
                <Archive className="size-4 text-fg-3 shrink-0" />
                <span className="text-footnote text-fg truncate flex-1">{exportZip.name}</span>
                <span className="font-mono text-caption text-fg-4 shrink-0">
                  {formatBytesShort(exportZip.size)}
                </span>
                <button
                  type="button"
                  onClick={() => {
                    setExportZip(null);
                    if (fileInputRef.current) fileInputRef.current.value = "";
                  }}
                  aria-label="Remove zip"
                  className="size-6 rounded-chip hover:bg-hover text-fg-3 flex items-center justify-center shrink-0"
                >
                  <X className="size-3.5" />
                </button>
              </div>
            ) : (
              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                className="w-full h-10 px-3 rounded-control border border-dashed border-line-strong hover:border-accent/60 hover:bg-subtle/60 flex items-center justify-center gap-2 text-footnote text-fg-2 transition-colors"
              >
                <Paperclip className="size-3.5 text-fg-3" />
                <span>Choose Raft export .zip (channels.json &amp; users.json)</span>
              </button>
            )}
            <p className="mt-1.5 text-caption text-fg-4">
              Used to import public channels and match exact agent names to local <code className="font-mono">~/.raft/agents/</code> folders.
            </p>
          </div>

          <div className="flex items-center justify-end gap-2 pt-2">
            <Button type="button" variant="ghost" onClick={onClose}>
              Cancel
            </Button>
            <Button
              type="button"
              loading={previewAct.busy}
              disabled={!computerID && !exportZip}
              onClick={handleScan}
            >
              Scan &amp; preview
            </Button>
          </div>
        </div>
      )}

      {step === "review" && (
        <div className="space-y-4">
          {preview?.local_scan_warning && (
            <div className="rounded-control border border-line bg-subtle px-3 py-2 text-footnote text-fg-3">
              Local scan skipped: {preview.local_scan_warning}
            </div>
          )}

          {channels.length === 0 && agents.length === 0 ? (
            <div className="rounded-container border border-line bg-subtle/50 px-4 py-6 text-center space-y-1">
              <div className="text-callout font-medium text-fg">Nothing found to import</div>
              <div className="text-footnote text-fg-3">
                No Raft channels or local <code className="font-mono">agents/</code> directories were found in the selected sources.
              </div>
            </div>
          ) : (
            <div className="space-y-4 max-h-[52vh] overflow-y-auto scroll-thin pr-0.5">
              {channels.length > 0 && (
                <div>
                  <div className="flex items-center justify-between mb-1.5">
                    <span className="text-footnote font-medium text-fg">
                      Channels ({selectedChannels.length} / {channels.length})
                    </span>
                  </div>
                  <div className="rounded-container border border-line bg-card divide-y divide-line">
                    {channels.map((ch, idx) => (
                      <label
                        key={ch.key}
                        className="px-3 py-2 flex items-center gap-2.5 cursor-pointer hover:bg-subtle/60 transition-colors"
                      >
                        <input
                          type="checkbox"
                          checked={ch.selected}
                          onChange={(e) => {
                            const checked = e.target.checked;
                            setChannels((prev) =>
                              prev.map((item, i) => (i === idx ? { ...item, selected: checked } : item)),
                            );
                          }}
                          className="size-3.5 rounded accent-[var(--accent)] shrink-0"
                        />
                        <Hash className="size-3.5 text-fg-4 shrink-0" />
                        <span className="text-footnote font-medium text-fg truncate flex-1">{ch.slug}</span>
                        {ch.alreadyExists && <Badge>Exists</Badge>}
                      </label>
                    ))}
                  </div>
                </div>
              )}

              {agents.length > 0 && (
                <div className="space-y-2.5">
                  <div className="flex items-center justify-between">
                    <span className="text-footnote font-medium text-fg">
                      Agents ({selectedAgents.length} / {agents.length})
                    </span>
                    {preview?.raft_home && (
                      <span className="font-mono text-caption text-fg-4 truncate max-w-[260px]">
                        {preview.raft_home}
                      </span>
                    )}
                  </div>

                  {computerID && (
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                      <div>
                        <label className="block text-caption text-fg-3 mb-1">Runtime for imported agents</label>
                        <Select
                          value={provider}
                          onChange={(v) => setProvider(v as ACPProvider)}
                          options={availableProviders.map((p) => ({
                            value: p,
                            label: PROVIDER_LABELS[p] ?? p,
                          }))}
                        />
                      </div>
                      <Field
                        label="Model (optional)"
                        value={model}
                        onChange={(e) => setModel(e.target.value)}
                        placeholder="Host default"
                      />
                    </div>
                  )}

                  <div className="rounded-container border border-line bg-card divide-y divide-line">
                    {agents.map((ag, idx) => (
                      <div key={ag.key} className="px-3 py-2.5 space-y-2">
                        <div className="flex items-center gap-2.5">
                          <input
                            type="checkbox"
                            checked={ag.selected}
                            disabled={!computerID}
                            onChange={(e) => {
                              const checked = e.target.checked;
                              setAgents((prev) =>
                                prev.map((item, i) => (i === idx ? { ...item, selected: checked } : item)),
                              );
                            }}
                            className="size-3.5 rounded accent-[var(--accent)] shrink-0"
                          />
                          <Bot className="size-3.5 text-fg-4 shrink-0" />
                          <input
                            type="text"
                            value={ag.displayName}
                            aria-label={`Agent name for ${ag.key}`}
                            onChange={(e) => {
                              const val = e.target.value;
                              setAgents((prev) =>
                                prev.map((item, i) => (i === idx ? { ...item, displayName: val } : item)),
                              );
                            }}
                            className="flex-1 min-w-0 h-7 px-2 rounded-control border border-line bg-panel text-footnote font-medium text-fg focus:outline-none focus:border-accent"
                          />
                          {ag.alreadyExists && <Badge>Exists</Badge>}
                        </div>
                        <div className="pl-6 flex items-center gap-2 text-caption text-fg-4 flex-wrap">
                          {ag.hasLocalFiles ? (
                            <span className="font-mono">
                              {ag.hasMemoryMD ? `MEMORY.md (${formatBytesShort(ag.memoryBytes)})` : "No MEMORY.md"}
                              {ag.notesCount > 0 ? ` · ${ag.notesCount} notes` : ""}
                              {ag.workspaceFileCount > 0 ? ` · ${ag.workspaceFileCount} files` : ""}
                            </span>
                          ) : (
                            <span>From export zip (no local files found)</span>
                          )}
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}

          <div className="flex items-center justify-between gap-2 pt-2">
            <Button type="button" variant="ghost" onClick={() => setStep("source")}>
              Back
            </Button>
            <Button
              type="button"
              loading={importAct.busy}
              disabled={selectedChannels.length === 0 && selectedAgents.length === 0}
              onClick={handleExecute}
            >
              Import selected
            </Button>
          </div>
        </div>
      )}

      {step === "done" && result && (
        <div className="space-y-4">
          <div className="rounded-container border border-line bg-subtle/50 px-3.5 py-3 flex items-center gap-2.5 text-footnote text-fg">
            <Check className="size-4 text-online shrink-0" />
            <span>
              Created {result.channels_created} channel{result.channels_created === 1 ? "" : "s"} and {result.agents_created} agent
              {result.agents_created === 1 ? "" : "s"}
              {result.channels_skipped + result.agents_skipped > 0
                ? ` · ${result.channels_skipped + result.agents_skipped} skipped`
                : ""}
              {result.channels_failed + result.agents_failed > 0
                ? ` · ${result.channels_failed + result.agents_failed} failed`
                : ""}
            </span>
          </div>

          {result.items.length > 0 && (
            <div className="rounded-container border border-line bg-card divide-y divide-line max-h-[42vh] overflow-y-auto scroll-thin">
              {result.items.map((item, idx) => (
                <div key={`${item.kind}-${item.name}-${idx}`} className="px-3 py-2 flex items-center justify-between gap-3 text-footnote">
                  <div className="min-w-0">
                    <div className="font-medium text-fg truncate">{item.name}</div>
                    {item.error ? (
                      <div className="text-caption text-danger">{item.error}</div>
                    ) : item.kind === "agent" && (item.memory_copied || (item.notes_copied ?? 0) > 0 || (item.workspace_files_copied ?? 0) > 0) ? (
                      <div className="font-mono text-caption text-fg-4">
                        {item.memory_copied ? "MEMORY.md copied" : ""}
                        {(item.notes_copied ?? 0) > 0 ? `${item.memory_copied ? " · " : ""}${item.notes_copied} notes` : ""}
                        {(item.workspace_files_copied ?? 0) > 0 ? ` · ${item.workspace_files_copied} files` : ""}
                      </div>
                    ) : null}
                  </div>
                  <Badge>{item.status}</Badge>
                </div>
              ))}
            </div>
          )}

          <div className="flex justify-end pt-1">
            <Button type="button" onClick={onClose}>
              Done
            </Button>
          </div>
        </div>
      )}
    </Modal>
  );
}
