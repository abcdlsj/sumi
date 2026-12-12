import { useEffect, useMemo, useState } from "react";
import { Check, ChevronDown, ChevronRight, Minus, Plus, RefreshCw, Search, X } from "lucide-react";
import { hasExtensionsConfig, useAgentTemplates, type AgentTemplate } from "../agentTemplates";
import {
  api,
  type ACPProvider,
  type Computer,
  type HostExtensionsCatalog,
  type HostMCPItem,
  type HostSkillItem,
  type MCPServerConfig,
  type MCPTransport,
  type Member,
} from "../api";
import { splitCommandArgs } from "./AgentForm";
import { ConfigSourcePicker } from "./AgentPresets";
import { Button, useAction, useToast } from "./ui";

function parseKVLines(raw: string, sep: "=" | ":"): Record<string, string> | undefined {
  const out: Record<string, string> = {};
  let n = 0;
  for (const line of raw.split(/\r?\n/)) {
    const t = line.trim();
    if (!t) continue;
    const idx = t.indexOf(sep);
    if (idx <= 0) continue;
    const k = t.slice(0, idx).trim();
    const v = t.slice(idx + 1).trim();
    if (k) {
      out[k] = v;
      n++;
    }
  }
  return n > 0 ? out : undefined;
}

function CheckboxBox({
  checked,
  indeterminate = false,
  disabled,
}: {
  checked: boolean;
  indeterminate?: boolean;
  disabled?: boolean;
}) {
  const active = checked || indeterminate;
  return (
    <span
      aria-hidden
      className={`size-4 rounded-[4px] border flex items-center justify-center shrink-0 transition-colors peer-focus-visible:shadow-[var(--ring)] ${
        active
          ? "bg-accent border-accent text-accent-fg"
          : "bg-card border-line-strong text-transparent"
      } ${disabled ? "opacity-50" : ""}`}
    >
      {indeterminate && !checked ? (
        <Minus className="size-3 stroke-[2.5]" />
      ) : (
        <Check className="size-3 stroke-[2.5]" />
      )}
    </span>
  );
}

function matchesProviderSource(provider: ACPProvider | undefined, source: string): boolean {
  if (!provider) return true;
  const s = source.trim().toLowerCase();
  if (provider === "agy") return s === "agy" || s === "gemini";
  return s === provider;
}

function deriveSkillGroupDir(sk: HostSkillItem): string {
  if (sk.source_dir?.trim()) return sk.source_dir.trim();
  const normalized = sk.path.replace(/\\/g, "/").replace(/\/+$/, "");
  const lastSlash = normalized.lastIndexOf("/");
  const parent = lastSlash > 0 ? normalized.slice(0, lastSlash) : normalized;
  return parent.replace(/^\/(?:Users|home)\/[^/]+(?=\/|$)/, "~");
}

function deriveSkillPackageGroup(sk: HostSkillItem): string {
  if (sk.group?.trim()) return sk.group.trim();
  const normalized = sk.path.replace(/\\/g, "/").replace(/\/+$/, "");
  const parts = normalized.split("/");
  let base = parts[parts.length - 1] ?? "";
  if (base.toLowerCase() === "skill.md" && parts.length >= 2) {
    base = parts[parts.length - 2] ?? "";
  }
  const colon = base.indexOf(":");
  if (colon > 0) {
    const prefix = base.slice(0, colon).trim();
    if (prefix.includes("@")) return prefix;
  }
  return "";
}

interface SkillGroup {
  id: string;
  label: string;
  kind: "package" | "dir";
  skills: HostSkillItem[];
}

function groupSkills(skills: HostSkillItem[]): SkillGroup[] {
  const pkgGroups = new Map<string, HostSkillItem[]>();
  const dirGroups = new Map<string, HostSkillItem[]>();
  for (const sk of skills) {
    const pkg = deriveSkillPackageGroup(sk);
    if (pkg) {
      const list = pkgGroups.get(pkg);
      if (list) list.push(sk);
      else pkgGroups.set(pkg, [sk]);
      continue;
    }
    const dir = deriveSkillGroupDir(sk);
    const list = dirGroups.get(dir);
    if (list) list.push(sk);
    else dirGroups.set(dir, [sk]);
  }
  const out: SkillGroup[] = [];
  for (const [dir, items] of dirGroups.entries()) {
    out.push({ id: `dir:${dir}`, label: dir, kind: "dir", skills: items });
  }
  const sortedPkgs = Array.from(pkgGroups.entries()).sort(([a], [b]) => a.localeCompare(b));
  for (const [pkg, items] of sortedPkgs) {
    out.push({ id: `pkg:${pkg}`, label: pkg, kind: "package", skills: items });
  }
  return out;
}

function splitPackageLabel(label: string): { primary: string; secondary?: string } {
  const at = label.indexOf("@");
  if (at > 0 && at < label.length - 1) {
    return { primary: label.slice(0, at), secondary: label.slice(at) };
  }
  return { primary: label };
}

function HostSkillRow({
  skill,
  checked,
  readOnly,
  onToggle,
}: {
  skill: HostSkillItem;
  checked: boolean;
  readOnly: boolean;
  onToggle: () => void;
}) {
  const [open, setOpen] = useState(false);
  return (
    <div
      className={`group pl-9 pr-2.5 py-2 flex items-start gap-1.5 transition-colors ${
        readOnly ? "" : "hover:bg-subtle/60"
      }`}
    >
      <label
        className={`flex items-start gap-2.5 min-w-0 flex-1 ${
          readOnly ? "" : "cursor-pointer"
        }`}
      >
        <input
          type="checkbox"
          className="sr-only peer"
          disabled={readOnly}
          checked={checked}
          onChange={onToggle}
        />
        <span className="mt-[1px] shrink-0">
          <CheckboxBox checked={checked} disabled={readOnly} />
        </span>
        <span className="min-w-0 flex-1">
          <span className="block text-footnote font-medium text-fg truncate leading-snug">
            {skill.name}
          </span>
          {skill.description && (
            <span
              className={`block text-caption text-fg-3 mt-0.5 leading-snug ${
                open ? "whitespace-normal break-words" : "truncate"
              }`}
            >
              {skill.description}
            </span>
          )}
        </span>
      </label>
      {skill.description && (
        <button
          type="button"
          aria-expanded={open}
          aria-label={open ? `Collapse ${skill.name} description` : `Expand ${skill.name} description`}
          onClick={() => setOpen((v) => !v)}
          className={`size-5 rounded-chip text-fg-4 hover:text-fg hover:bg-hover flex items-center justify-center shrink-0 mt-0.5 transition-opacity ${
            open
              ? "opacity-100"
              : "opacity-0 group-hover:opacity-100 focus-visible:opacity-100"
          }`}
        >
          {open ? <ChevronDown className="size-3.5" /> : <ChevronRight className="size-3.5" />}
        </button>
      )}
    </div>
  );
}

function mcpSummary(item: { transport?: MCPTransport; command?: string; args?: string[]; url?: string }): string {
  if (item.transport === "http" || (item.url && !item.command)) {
    return item.url || "http";
  }
  const parts = [item.command ?? "", ...(item.args ?? [])].filter(Boolean);
  return parts.join(" ") || "stdio";
}

function sameExtensions(
  aSkills: string[],
  aMCP: MCPServerConfig[],
  bSkills: string[],
  bMCP: MCPServerConfig[],
): boolean {
  if (aSkills.length !== bSkills.length || aMCP.length !== bMCP.length) return false;
  for (let i = 0; i < aSkills.length; i++) {
    if (aSkills[i] !== bSkills[i]) return false;
  }
  return JSON.stringify(aMCP) === JSON.stringify(bMCP);
}

function SkillGroupSection({
  group,
  selectedSkillSet,
  readOnly,
  forceExpand,
  onToggleGroup,
  onToggleSkill,
}: {
  group: SkillGroup;
  selectedSkillSet: Set<string>;
  readOnly: boolean;
  forceExpand: boolean;
  onToggleGroup: (paths: string[]) => void;
  onToggleSkill: (path: string) => void;
}) {
  const [expanded, setExpanded] = useState(group.kind === "dir");
  const isExpanded = forceExpand || expanded;
  const paths = useMemo(() => group.skills.map((s) => s.path), [group.skills]);
  const selectedInGroup = group.skills.reduce((acc, sk) => acc + (selectedSkillSet.has(sk.path) ? 1 : 0), 0);
  const allSelected = group.skills.length > 0 && selectedInGroup === group.skills.length;
  const someSelected = selectedInGroup > 0 && !allSelected;
  const pkgParts = group.kind === "package" ? splitPackageLabel(group.label) : null;

  return (
    <div>
      <div
        className={`px-3 py-2 flex items-center gap-2.5 transition-colors ${
          isExpanded ? "bg-subtle/45" : "bg-card hover:bg-subtle/50"
        }`}
      >
        <label className={`flex items-center shrink-0 ${readOnly ? "" : "cursor-pointer"}`}>
          <input
            type="checkbox"
            className="sr-only peer"
            disabled={readOnly}
            checked={allSelected}
            aria-label={`Select all skills in ${group.label}`}
            onChange={() => onToggleGroup(paths)}
          />
          <CheckboxBox checked={allSelected} indeterminate={someSelected} disabled={readOnly} />
        </label>
        <button
          type="button"
          aria-expanded={isExpanded}
          onClick={() => setExpanded((v) => !v)}
          className="flex items-center justify-between gap-2 min-w-0 flex-1 text-left group/btn"
        >
          {pkgParts ? (
            <span className="min-w-0 flex-1" title={group.label}>
              <span className="block text-footnote font-medium text-fg truncate leading-snug">
                {pkgParts.primary}
              </span>
              {pkgParts.secondary && (
                <span className="block font-mono text-label text-fg-4 truncate leading-tight">
                  {pkgParts.secondary}
                </span>
              )}
            </span>
          ) : (
            <span
              className="font-mono text-caption font-medium text-fg-2 truncate min-w-0 flex-1"
              title={group.label}
            >
              {group.label}
            </span>
          )}
          <span className="flex items-center gap-1.5 shrink-0">
            <span
              className={`font-mono text-label tabular ${
                selectedInGroup > 0 ? "text-accent-text font-medium" : "text-fg-4"
              }`}
            >
              {selectedInGroup > 0 ? `${selectedInGroup}/${group.skills.length}` : group.skills.length}
            </span>
            <span className="text-fg-4 group-hover/btn:text-fg transition-colors">
              {isExpanded ? <ChevronDown className="size-3.5" /> : <ChevronRight className="size-3.5" />}
            </span>
          </span>
        </button>
      </div>
      {isExpanded && (
        <div className="border-t border-line/70 divide-y divide-line/60 bg-card max-h-60 overflow-y-auto scroll-thin">
          {group.skills.map((sk) => (
            <HostSkillRow
              key={sk.path}
              skill={sk}
              checked={selectedSkillSet.has(sk.path)}
              readOnly={readOnly}
              onToggle={() => onToggleSkill(sk.path)}
            />
          ))}
        </div>
      )}
    </div>
  );
}

export function AgentExtensionsEditor({
  spaceSlug,
  computer,
  provider,
  skillDirs,
  mcpServers,
  onChange,
  readOnly = false,
  compact = false,
}: {
  spaceSlug: string;
  computer?: Computer;
  provider?: ACPProvider;
  skillDirs: string[];
  mcpServers: MCPServerConfig[];
  onChange: (next: { skillDirs: string[]; mcpServers: MCPServerConfig[] }) => void;
  readOnly?: boolean;
  compact?: boolean;
}) {
  const online = Boolean(computer && computer.connection_status === "online");
  // In compact mode (inside New Agent form), allow collapsing each section independently.
  const [skillsOpen, setSkillsOpen] = useState(!compact);
  const [mcpOpen, setMcpOpen] = useState(!compact);

  const [catalog, setCatalog] = useState<HostExtensionsCatalog | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [reloadNonce, setReloadNonce] = useState(0);

  const shouldFetch = Boolean(spaceSlug && computer?.id && online && (!compact || skillsOpen || mcpOpen));

  useEffect(() => {
    if (!shouldFetch || !computer?.id) return;
    let cancelled = false;
    setLoading(true);
    setLoadError(null);
    void api
      .discoverComputerExtensions(spaceSlug, computer.id)
      .then((res) => {
        if (!cancelled) {
          setCatalog(res);
          setLoading(false);
        }
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setLoadError(err instanceof Error ? err.message : "Could not scan host computer.");
          setLoading(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [shouldFetch, spaceSlug, computer?.id, reloadNonce]);

  const refetch = () => setReloadNonce((n) => n + 1);

  const hostSkills: HostSkillItem[] = useMemo(
    () => (catalog?.skills ?? []).filter((s) => matchesProviderSource(provider, s.source)),
    [catalog?.skills, provider],
  );
  const hostMCPs: HostMCPItem[] = useMemo(
    () => (catalog?.mcp_servers ?? []).filter((m) => matchesProviderSource(provider, m.source)),
    [catalog?.mcp_servers, provider],
  );

  const [skillQuery, setSkillQuery] = useState("");
  const [addingSkill, setAddingSkill] = useState(false);
  const [newSkillPath, setNewSkillPath] = useState("");

  const [addingMCP, setAddingMCP] = useState(false);
  const [mcpName, setMcpName] = useState("");
  const [mcpTransport, setMcpTransport] = useState<MCPTransport>("stdio");
  const [mcpCmd, setMcpCmd] = useState("");
  const [mcpURL, setMcpURL] = useState("");
  const [mcpExtra, setMcpExtra] = useState("");
  const [mcpFormErr, setMcpFormErr] = useState<string | null>(null);

  const selectedSkillSet = useMemo(() => new Set(skillDirs), [skillDirs]);
  const hostSkillPathSet = useMemo(() => new Set(hostSkills.map((s) => s.path)), [hostSkills]);
  const customSkillPaths = useMemo(
    () => skillDirs.filter((p) => !hostSkillPathSet.has(p)),
    [skillDirs, hostSkillPathSet],
  );

  const filteredHostSkills = useMemo(() => {
    const q = skillQuery.trim().toLowerCase();
    if (!q) return hostSkills;
    return hostSkills.filter(
      (s) =>
        s.name.toLowerCase().includes(q) ||
        (s.description ?? "").toLowerCase().includes(q) ||
        deriveSkillPackageGroup(s).toLowerCase().includes(q) ||
        deriveSkillGroupDir(s).toLowerCase().includes(q) ||
        s.source.toLowerCase().includes(q),
    );
  }, [hostSkills, skillQuery]);

  const skillGroups = useMemo(() => groupSkills(filteredHostSkills), [filteredHostSkills]);

  const hostMCPIDSet = useMemo(() => new Set(hostMCPs.map((m) => m.id)), [hostMCPs]);
  const customMCPs = useMemo(
    () =>
      mcpServers.filter((srv) => {
        if (!srv.host_source) return true;
        return !hostMCPIDSet.has(`${srv.host_source}:${srv.name}`);
      }),
    [mcpServers, hostMCPIDSet],
  );

  function toggleSkill(path: string) {
    if (readOnly) return;
    if (selectedSkillSet.has(path)) {
      onChange({ skillDirs: skillDirs.filter((p) => p !== path), mcpServers });
    } else {
      onChange({ skillDirs: [...skillDirs, path], mcpServers });
    }
  }

  function toggleSkillGroup(paths: string[]) {
    if (readOnly || paths.length === 0) return;
    const allSelected = paths.every((p) => selectedSkillSet.has(p));
    if (allSelected) {
      const removeSet = new Set(paths);
      onChange({ skillDirs: skillDirs.filter((p) => !removeSet.has(p)), mcpServers });
    } else {
      const additions = paths.filter((p) => !selectedSkillSet.has(p));
      onChange({ skillDirs: [...skillDirs, ...additions], mcpServers });
    }
  }

  function addCustomSkill() {
    const trimmed = newSkillPath.trim();
    if (!trimmed) return;
    if (!selectedSkillSet.has(trimmed)) {
      onChange({ skillDirs: [...skillDirs, trimmed], mcpServers });
    }
    setNewSkillPath("");
    setAddingSkill(false);
  }

  function isHostMCPSelected(item: HostMCPItem): boolean {
    return mcpServers.some(
      (srv) =>
        srv.enabled !== false &&
        srv.name === item.name &&
        (srv.host_source === item.source || (!srv.host_source && !hostMCPs.some((h) => h.name === item.name && h.id !== item.id))),
    );
  }

  function toggleHostMCP(item: HostMCPItem) {
    if (readOnly) return;
    const selected = isHostMCPSelected(item);
    if (selected) {
      onChange({
        skillDirs,
        mcpServers: mcpServers.filter((srv) => !(srv.name === item.name && (srv.host_source === item.source || !srv.host_source))),
      });
    } else {
      // Replace any other entry with the same name so server names stay unique.
      const filtered = mcpServers.filter((srv) => srv.name !== item.name);
      const nextEntry: MCPServerConfig = {
        name: item.name,
        host_source: item.source,
        transport: item.transport,
        command: item.command,
        args: item.args,
        cwd: item.cwd,
        url: item.url,
        enabled: true,
      };
      onChange({ skillDirs, mcpServers: [...filtered, nextEntry] });
    }
  }

  function toggleCustomMCP(name: string) {
    if (readOnly) return;
    onChange({
      skillDirs,
      mcpServers: mcpServers.map((srv) =>
        srv.name === name ? { ...srv, enabled: srv.enabled === false ? true : false } : srv,
      ),
    });
  }

  function removeCustomMCP(name: string) {
    if (readOnly) return;
    onChange({
      skillDirs,
      mcpServers: mcpServers.filter((srv) => srv.name !== name),
    });
  }

  function addCustomMCP() {
    setMcpFormErr(null);
    const name = mcpName.trim();
    if (!name) {
      setMcpFormErr("Server name is required.");
      return;
    }
    if (mcpServers.some((s) => s.name === name)) {
      setMcpFormErr(`MCP server "${name}" is already in the list.`);
      return;
    }
    let entry: MCPServerConfig;
    if (mcpTransport === "http") {
      const url = mcpURL.trim();
      if (!/^https?:\/\/\S+/.test(url)) {
        setMcpFormErr("Enter a valid http:// or https:// URL.");
        return;
      }
      entry = {
        name,
        transport: "http",
        url,
        headers: parseKVLines(mcpExtra, ":"),
        enabled: true,
      };
    } else {
      const { args, error } = splitCommandArgs(mcpCmd.trim());
      if (error || args.length === 0) {
        setMcpFormErr(error ?? "Enter a command to run.");
        return;
      }
      entry = {
        name,
        transport: "stdio",
        command: args[0],
        args: args.length > 1 ? args.slice(1) : undefined,
        env: parseKVLines(mcpExtra, "="),
        enabled: true,
      };
    }
    onChange({ skillDirs, mcpServers: [...mcpServers, entry] });
    setMcpName("");
    setMcpCmd("");
    setMcpURL("");
    setMcpExtra("");
    setAddingMCP(false);
  }

  const enabledMCPCount = mcpServers.filter((s) => s.enabled !== false).length;
  const discoveryStatus = !computer
    ? "Select a computer to scan host skills and MCP servers."
    : !online
      ? `${computer.name} is offline — host scan unavailable.`
      : loadError;

  return (
    <div className={compact ? "space-y-3" : "divide-y divide-line"}>
      {discoveryStatus && (
        <div className={compact ? "" : "px-5 py-3"}>
          <div className="rounded-control border border-line bg-subtle/45 px-3 py-2 text-footnote text-fg-3 flex items-center justify-between gap-2">
            <span className="min-w-0">{discoveryStatus}</span>
            {online && (
              <button
                type="button"
                onClick={refetch}
                className="text-caption font-medium text-fg-2 hover:text-fg shrink-0"
              >
                Retry
              </button>
            )}
          </div>
        </div>
      )}

      {/* ─── Skills Section ─── */}
      <section className={compact ? "rounded-container border border-line bg-card overflow-hidden" : "px-5 py-4 space-y-2.5"}>
        <div
          className={
            compact
              ? "px-3 py-2.5 flex items-center justify-between gap-2 bg-subtle/30"
              : "flex items-center justify-between gap-2"
          }
        >
          {compact ? (
            <button
              type="button"
              onClick={() => setSkillsOpen((v) => !v)}
              className="flex items-center gap-1.5 text-footnote font-medium text-fg hover:text-fg min-w-0"
            >
              {skillsOpen ? <ChevronDown className="size-3.5 text-fg-3" /> : <ChevronRight className="size-3.5 text-fg-3" />}
              <span>Skills</span>
              <span className="font-mono text-caption text-fg-3 tabular">
                {skillDirs.length}
                {hostSkills.length > 0 ? ` / ${hostSkills.length}` : ""}
              </span>
            </button>
          ) : (
            <div className="flex items-baseline gap-2 min-w-0">
              <h3 className="text-caption font-semibold text-fg-3 uppercase tracking-[0.06em]">Skills</h3>
              <span className="font-mono text-label text-fg-4 tabular">
                {skillDirs.length}
                {hostSkills.length > 0 ? `/${hostSkills.length}` : " selected"}
              </span>
            </div>
          )}
          <div className="flex items-center gap-0.5 shrink-0">
            {online && (
              <button
                type="button"
                title="Rescan host skills & MCP"
                aria-label="Rescan host"
                onClick={refetch}
                className="size-6 rounded-control text-fg-3 hover:text-fg hover:bg-hover flex items-center justify-center transition-colors"
              >
                <RefreshCw className={`size-3.5 ${loading ? "animate-spin" : ""}`} />
              </button>
            )}
            {!readOnly && (
              <button
                type="button"
                onClick={() => {
                  setSkillsOpen(true);
                  setAddingSkill((v) => !v);
                }}
                className="inline-flex items-center gap-1 h-6 px-1.5 rounded-control text-caption font-medium text-fg-3 hover:text-fg hover:bg-hover transition-colors"
              >
                <Plus className="size-3" />
                <span>Add path</span>
              </button>
            )}
          </div>
        </div>

        {skillsOpen && (
          <div className={compact ? "border-t border-line p-2.5 space-y-2" : "space-y-2.5"}>
            {addingSkill && !readOnly && (
              <div className="flex items-center gap-1.5">
                <input
                  type="text"
                  autoFocus
                  value={newSkillPath}
                  onChange={(e) => setNewSkillPath(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      e.preventDefault();
                      addCustomSkill();
                    } else if (e.key === "Escape") {
                      e.preventDefault();
                      setAddingSkill(false);
                    }
                  }}
                  placeholder="/path/to/skill-folder"
                  spellCheck={false}
                  className="flex-1 min-w-0 h-8 px-2.5 rounded-control border border-line-strong bg-card font-mono text-footnote text-fg outline-none placeholder:text-fg-4 focus:border-accent focus:shadow-[var(--ring)]"
                />
                <Button type="button" size="sm" variant="secondary" disabled={!newSkillPath.trim()} onClick={addCustomSkill}>
                  Add
                </Button>
                <Button type="button" size="sm" variant="ghost" onClick={() => setAddingSkill(false)}>
                  Cancel
                </Button>
              </div>
            )}

            {hostSkills.length > 6 && (
              <div className="relative">
                <Search className="size-3.5 text-fg-4 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                <input
                  type="text"
                  value={skillQuery}
                  onChange={(e) => setSkillQuery(e.target.value)}
                  placeholder="Filter skills…"
                  className="w-full h-8 pl-8 pr-7 rounded-control border border-line bg-subtle/40 text-footnote text-fg outline-none placeholder:text-fg-4 focus:bg-card focus:border-accent focus:shadow-[var(--ring)] transition-colors"
                />
                {skillQuery && (
                  <button
                    type="button"
                    aria-label="Clear skill filter"
                    onClick={() => setSkillQuery("")}
                    className="absolute right-2 top-1/2 -translate-y-1/2 text-fg-4 hover:text-fg"
                  >
                    <X className="size-3.5" />
                  </button>
                )}
              </div>
            )}

            {loading && !catalog && customSkillPaths.length === 0 ? (
              <div className="rounded-container border border-line bg-card px-3 py-3 text-footnote text-fg-3">
                Scanning host skills…
              </div>
            ) : skillGroups.length === 0 && customSkillPaths.length === 0 ? (
              <div className="rounded-container border border-line bg-card px-3 py-3 text-footnote text-fg-3">
                {skillQuery
                  ? "No matching skills."
                  : provider
                    ? `No ${provider} skills found on host. Use Add path to mount a skill folder.`
                    : "No host skills found. Use Add path to mount a skill folder."}
              </div>
            ) : (
              <div className="rounded-container border border-line bg-card divide-y divide-line overflow-hidden">
                {customSkillPaths.length > 0 && (
                  <div>
                    <div className="px-3 py-2 flex items-center justify-between gap-2 bg-subtle/45">
                      <span className="font-mono text-caption font-medium text-fg-2 truncate">Custom paths</span>
                      <span className="font-mono text-label text-accent-text font-medium tabular shrink-0">
                        {customSkillPaths.length}
                      </span>
                    </div>
                    <div className="border-t border-line/70 divide-y divide-line/60">
                      {customSkillPaths.map((p) => (
                        <div key={`custom:${p}`} className="pl-9 pr-3 py-2 flex items-center gap-2.5 hover:bg-subtle/60 transition-colors">
                          <button
                            type="button"
                            disabled={readOnly}
                            onClick={() => toggleSkill(p)}
                            className="flex items-center gap-2.5 min-w-0 flex-1 text-left"
                          >
                            <CheckboxBox checked disabled={readOnly} />
                            <span className="font-mono text-caption text-fg truncate min-w-0">{p}</span>
                          </button>
                          {!readOnly && (
                            <button
                              type="button"
                              aria-label={`Remove ${p}`}
                              onClick={() => toggleSkill(p)}
                              className="size-5 rounded-chip text-fg-4 hover:text-fg hover:bg-hover flex items-center justify-center shrink-0"
                            >
                              <X className="size-3.5" />
                            </button>
                          )}
                        </div>
                      ))}
                    </div>
                  </div>
                )}

                {skillGroups.map((group) => (
                  <SkillGroupSection
                    key={group.id}
                    group={group}
                    selectedSkillSet={selectedSkillSet}
                    readOnly={readOnly}
                    forceExpand={skillQuery.trim().length > 0}
                    onToggleGroup={toggleSkillGroup}
                    onToggleSkill={toggleSkill}
                  />
                ))}
              </div>
            )}
          </div>
        )}
      </section>

      {/* ─── MCP Servers Section ─── */}
      <section className={compact ? "rounded-container border border-line bg-card overflow-hidden" : "px-5 py-4 space-y-2.5"}>
        <div
          className={
            compact
              ? "px-3 py-2.5 flex items-center justify-between gap-2 bg-subtle/30"
              : "flex items-center justify-between gap-2"
          }
        >
          {compact ? (
            <button
              type="button"
              onClick={() => setMcpOpen((v) => !v)}
              className="flex items-center gap-1.5 text-footnote font-medium text-fg hover:text-fg min-w-0"
            >
              {mcpOpen ? <ChevronDown className="size-3.5 text-fg-3" /> : <ChevronRight className="size-3.5 text-fg-3" />}
              <span>MCP servers</span>
              <span className="font-mono text-caption text-fg-3 tabular">
                {enabledMCPCount}
                {hostMCPs.length > 0 ? ` / ${hostMCPs.length}` : ""}
              </span>
            </button>
          ) : (
            <div className="flex items-baseline gap-2 min-w-0">
              <h3 className="text-caption font-semibold text-fg-3 uppercase tracking-[0.06em]">MCP servers</h3>
              <span className="font-mono text-label text-fg-4 tabular">
                {enabledMCPCount}
                {hostMCPs.length > 0 ? `/${hostMCPs.length}` : " selected"}
              </span>
            </div>
          )}
          <div className="flex items-center gap-0.5 shrink-0">
            {!readOnly && (
              <button
                type="button"
                onClick={() => {
                  setMcpOpen(true);
                  setAddingMCP((v) => !v);
                  setMcpFormErr(null);
                }}
                className="inline-flex items-center gap-1 h-6 px-1.5 rounded-control text-caption font-medium text-fg-3 hover:text-fg hover:bg-hover transition-colors"
              >
                <Plus className="size-3" />
                <span>Add custom</span>
              </button>
            )}
          </div>
        </div>

        {mcpOpen && (
          <div className={compact ? "border-t border-line p-2.5 space-y-2" : "space-y-2.5"}>
            {addingMCP && !readOnly && (
              <div className="rounded-container border border-line bg-subtle/35 p-2.5 space-y-2">
                <div className="flex items-center gap-2">
                  <input
                    type="text"
                    autoFocus
                    value={mcpName}
                    onChange={(e) => setMcpName(e.target.value)}
                    placeholder="server-name"
                    spellCheck={false}
                    className="flex-1 min-w-0 h-8 px-2.5 rounded-control border border-line-strong bg-card font-mono text-footnote text-fg outline-none placeholder:text-fg-4 focus:border-accent focus:shadow-[var(--ring)]"
                  />
                  <div className="inline-flex rounded-control border border-line bg-card p-0.5 text-caption">
                    {(["stdio", "http"] as const).map((t) => (
                      <button
                        key={t}
                        type="button"
                        onClick={() => setMcpTransport(t)}
                        className={`px-2 py-0.5 rounded-[5px] font-mono transition-colors ${
                          mcpTransport === t ? "bg-subtle text-fg font-medium" : "text-fg-3 hover:text-fg"
                        }`}
                      >
                        {t}
                      </button>
                    ))}
                  </div>
                </div>
                {mcpTransport === "http" ? (
                  <input
                    type="text"
                    value={mcpURL}
                    onChange={(e) => setMcpURL(e.target.value)}
                    placeholder="https://mcp.example.com/sse"
                    spellCheck={false}
                    className="w-full h-8 px-2.5 rounded-control border border-line-strong bg-card font-mono text-footnote text-fg outline-none placeholder:text-fg-4 focus:border-accent focus:shadow-[var(--ring)]"
                  />
                ) : (
                  <input
                    type="text"
                    value={mcpCmd}
                    onChange={(e) => setMcpCmd(e.target.value)}
                    placeholder="npx -y @modelcontextprotocol/server-filesystem /path"
                    spellCheck={false}
                    className="w-full h-8 px-2.5 rounded-control border border-line-strong bg-card font-mono text-footnote text-fg outline-none placeholder:text-fg-4 focus:border-accent focus:shadow-[var(--ring)]"
                  />
                )}
                <textarea
                  rows={2}
                  value={mcpExtra}
                  onChange={(e) => setMcpExtra(e.target.value)}
                  placeholder={mcpTransport === "http" ? "Optional headers (Header: Value, one per line)" : "Optional env (KEY=VALUE, one per line)"}
                  spellCheck={false}
                  className="w-full px-2.5 py-1.5 rounded-control border border-line-strong bg-card font-mono text-footnote text-fg outline-none placeholder:text-fg-4 focus:border-accent focus:shadow-[var(--ring)] resize-y"
                />
                {mcpFormErr && <p className="text-caption text-danger">{mcpFormErr}</p>}
                <div className="flex justify-end gap-1.5">
                  <Button type="button" size="sm" variant="ghost" onClick={() => setAddingMCP(false)}>
                    Cancel
                  </Button>
                  <Button type="button" size="sm" variant="secondary" onClick={addCustomMCP}>
                    Add server
                  </Button>
                </div>
              </div>
            )}

            <div className="rounded-container border border-line bg-card divide-y divide-line overflow-hidden max-h-64 overflow-y-auto scroll-thin">
              {loading && !catalog && customMCPs.length === 0 ? (
                <div className="px-3 py-3 text-footnote text-fg-3">Scanning host MCP servers…</div>
              ) : hostMCPs.length === 0 && customMCPs.length === 0 ? (
                <div className="px-3 py-3 text-footnote text-fg-3">
                  {provider
                    ? `No ${provider} MCP servers found on host. Use Add custom to configure one manually.`
                    : "No host MCP servers found. Use Add custom to configure one manually."}
                </div>
              ) : (
                <>
                  {hostMCPs.map((item) => {
                    const checked = isHostMCPSelected(item);
                    const secretHint =
                      item.env_keys && item.env_keys.length > 0
                        ? `env: ${item.env_keys.join(", ")}`
                        : item.header_keys && item.header_keys.length > 0
                          ? `headers: ${item.header_keys.join(", ")}`
                          : null;
                    return (
                      <label
                        key={item.id}
                        className={`px-3 py-2.5 flex items-start gap-2.5 transition-colors ${
                          readOnly ? "" : "cursor-pointer hover:bg-subtle/60"
                        }`}
                      >
                        <input
                          type="checkbox"
                          className="sr-only peer"
                          disabled={readOnly}
                          checked={checked}
                          onChange={() => toggleHostMCP(item)}
                        />
                        <span className="mt-[1px] shrink-0">
                          <CheckboxBox checked={checked} disabled={readOnly} />
                        </span>
                        <span className="min-w-0 flex-1">
                          <span className="flex items-center justify-between gap-2">
                            <span className="text-footnote font-medium text-fg truncate leading-snug">{item.name}</span>
                            <span className="font-mono text-label text-fg-4 bg-subtle px-1.5 py-0.5 rounded-chip shrink-0">
                              {provider ? item.transport : `${item.source} · ${item.transport}`}
                            </span>
                          </span>
                          <span className="block font-mono text-caption text-fg-3 truncate mt-0.5">
                            {mcpSummary(item)}
                          </span>
                          {secretHint && (
                            <span className="block font-mono text-label text-fg-4 truncate mt-0.5">
                              {secretHint} · resolved locally
                            </span>
                          )}
                        </span>
                      </label>
                    );
                  })}
                  {customMCPs.map((srv) => {
                    const checked = srv.enabled !== false;
                    const transport: MCPTransport = srv.transport ?? (srv.url && !srv.command ? "http" : "stdio");
                    return (
                      <div key={`custom:${srv.name}`} className="px-3 py-2.5 flex items-start gap-2.5 hover:bg-subtle/60 transition-colors">
                        <button
                          type="button"
                          disabled={readOnly}
                          onClick={() => toggleCustomMCP(srv.name)}
                          className="flex items-start gap-2.5 min-w-0 flex-1 text-left"
                        >
                          <span className="mt-[1px] shrink-0">
                            <CheckboxBox checked={checked} disabled={readOnly} />
                          </span>
                          <span className="min-w-0 flex-1">
                            <span className="flex items-center justify-between gap-2">
                              <span className={`text-footnote font-medium truncate leading-snug ${checked ? "text-fg" : "text-fg-4 line-through"}`}>
                                {srv.name}
                              </span>
                              <span className="font-mono text-label text-fg-4 bg-subtle px-1.5 py-0.5 rounded-chip shrink-0">
                                {srv.host_source ?? "custom"} · {transport}
                              </span>
                            </span>
                            <span className="block font-mono text-caption text-fg-3 truncate mt-0.5">
                              {mcpSummary(srv)}
                            </span>
                          </span>
                        </button>
                        {!readOnly && (
                          <button
                            type="button"
                            aria-label={`Remove MCP server ${srv.name}`}
                            onClick={() => removeCustomMCP(srv.name)}
                            className="size-5 rounded-chip text-fg-4 hover:text-fg hover:bg-hover flex items-center justify-center shrink-0 mt-0.5"
                          >
                            <X className="size-3.5" />
                          </button>
                        )}
                      </div>
                    );
                  })}
                </>
              )}
            </div>
          </div>
        )}
      </section>
    </div>
  );
}

export function AgentExtensionsTab({
  spaceSlug,
  member,
  computer,
  existingAgents = [],
  canGovern,
  onSaved,
}: {
  spaceSlug: string;
  member: Member;
  computer?: Computer;
  existingAgents?: Member[];
  canGovern: boolean;
  onSaved: () => Promise<void>;
}) {
  const toast = useToast();
  const act = useAction();
  const { templates } = useAgentTemplates();
  const cfg = member.agent?.driver_config;
  const savedSkills = useMemo(() => cfg?.skill_dirs ?? [], [cfg?.skill_dirs]);
  const savedMCP = useMemo(() => cfg?.mcp_servers ?? [], [cfg?.mcp_servers]);

  const [skillDirs, setSkillDirs] = useState<string[]>(savedSkills);
  const [mcpServers, setMcpServers] = useState<MCPServerConfig[]>(savedMCP);

  useEffect(() => {
    setSkillDirs(savedSkills);
    setMcpServers(savedMCP);
  }, [member.id, savedSkills, savedMCP]);

  const otherAgents = useMemo(
    () => existingAgents.filter((m) => m.id !== member.id && m.kind === "agent" && m.agent?.driver_kind === "acp"),
    [existingAgents, member.id],
  );
  const hasCopySource = useMemo(
    () =>
      otherAgents.some((m) => hasExtensionsConfig(m.agent?.driver_config)) ||
      templates.some((t) => t.driver_kind === "acp" && hasExtensionsConfig(t.driver_config)),
    [otherAgents, templates],
  );

  function copyFromAgent(src: Member) {
    setSkillDirs([...(src.agent?.driver_config?.skill_dirs ?? [])]);
    setMcpServers([...(src.agent?.driver_config?.mcp_servers ?? [])]);
    toast(`Loaded skills & MCP from ${src.display_name} — review and save`, "info");
  }

  function copyFromTemplate(tpl: AgentTemplate) {
    if (tpl.driver_config.skill_dirs && tpl.driver_config.skill_dirs.length > 0) {
      setSkillDirs([...tpl.driver_config.skill_dirs]);
    }
    if (tpl.driver_config.mcp_servers && tpl.driver_config.mcp_servers.length > 0) {
      setMcpServers([...tpl.driver_config.mcp_servers]);
    }
    toast(`Loaded skills & MCP from “${tpl.name}” — review and save`, "info");
  }

  const dirty = !sameExtensions(skillDirs, mcpServers, savedSkills, savedMCP);

  async function save() {
    await act.run(async () => {
      await api.updateAgentExtensions(spaceSlug, member.id, {
        skill_dirs: skillDirs,
        mcp_servers: mcpServers,
      });
      toast(`Updated skills & MCP for ${member.display_name}`, "success");
      await onSaved();
    });
  }

  return (
    <div className="flex-1 flex flex-col min-h-0">
      <div className="flex-1 overflow-y-auto scroll-thin">
        {canGovern && hasCopySource && (
          <div className="px-5 py-2.5 border-b border-line bg-subtle/35 flex items-center justify-between gap-2">
            <span className="text-caption text-fg-3">Reuse mounted skills &amp; MCP</span>
            <ConfigSourcePicker
              scope="extensions"
              label="Copy from…"
              ariaLabel="Copy skills and MCP from template or agent"
              agents={otherAgents}
              templates={templates}
              onPickAgent={copyFromAgent}
              onPickTemplate={copyFromTemplate}
            />
          </div>
        )}
        <AgentExtensionsEditor
          spaceSlug={spaceSlug}
          computer={computer}
          provider={cfg?.provider}
          skillDirs={skillDirs}
          mcpServers={mcpServers}
          onChange={({ skillDirs: nextSkills, mcpServers: nextMCP }) => {
            setSkillDirs(nextSkills);
            setMcpServers(nextMCP);
          }}
          readOnly={!canGovern}
        />
        <p className="px-5 pb-4 text-caption text-fg-4">
          Mounted into <span className="font-mono text-fg-3">@{member.display_name}</span>&apos;s isolated runtime. Saving rebuilds the session.
        </p>
      </div>
      {canGovern && dirty && (
        <div className="px-5 py-3 border-t border-line bg-panel flex items-center justify-between gap-2 shrink-0 animate-fade-in">
          <span className="text-footnote text-fg-3">Unsaved changes</span>
          <div className="flex items-center gap-1.5">
            <Button
              size="sm"
              variant="ghost"
              disabled={act.busy}
              onClick={() => {
                setSkillDirs(savedSkills);
                setMcpServers(savedMCP);
              }}
            >
              Discard
            </Button>
            <Button size="sm" loading={act.busy} onClick={() => void save()}>
              Save changes
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}
