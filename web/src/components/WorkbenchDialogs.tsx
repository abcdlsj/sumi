import { useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { FileText, Hash, Keyboard, Loader2, Lock, MessageSquare, Search } from "lucide-react";
import { api, channelSlugInput, channelSlugify, formatShortTime, formatTimestamp, slugInput, slugify, type ArtifactSearchHit, type ChannelGroup, type Conversation, type Member, type SearchHit } from "../api";
import { isMacPlatform, useSendKey, useSpellCheckAttr } from "../preferences";
import { MemberAvatar } from "./Avatar";
import { Button, Field, Modal, MultiSelectList, Segmented, useAction } from "./ui";

export interface JumpItem {
  key: string;
  label: string;
  subtitle?: string;
  keywords?: string;
  group: string;
  icon: ReactNode;
  badge?: ReactNode;
  shortcut?: string;
  run: () => void;
}

/** Subsequence fuzzy score: higher is better, -1 means no match. */
function fuzzyScore(haystack: string, needle: string): number {
  if (!needle) return 0;
  const h = haystack.toLowerCase();
  const n = needle.toLowerCase();
  const idx = h.indexOf(n);
  if (idx === 0) return 1000 - h.length;
  if (idx > 0) return 600 - idx;
  let hi = 0;
  let score = 0;
  let streak = 0;
  for (let ni = 0; ni < n.length; ni++) {
    const found = h.indexOf(n[ni], hi);
    if (found < 0) return -1;
    streak = found === hi ? streak + 1 : 0;
    score += 10 + streak * 5 - (found - hi);
    hi = found + 1;
  }
  return score;
}

export function NewChannelDialog({
  open,
  spaceSlug,
  members,
  currentMemberID,
  onClose,
  onCreated,
}: {
  open: boolean;
  spaceSlug: string;
  members: Member[];
  currentMemberID: string;
  onClose: () => void;
  onCreated: (convID: string) => void;
}) {
  const qc = useQueryClient();
  const [slug, setSlug] = useState("");
  const [topic, setTopic] = useState("");
  const [kind, setKind] = useState<"public" | "private">("public");
  const [selectedMembers, setSelectedMembers] = useState<string[]>([]);
  const { busy, run } = useAction();
  useEffect(() => {
    if (open) {
      setSlug("");
      setTopic("");
      setKind("public");
      setSelectedMembers([]);
    }
  }, [open]);

  const candidates = useMemo(
    () =>
      members
        .filter((m) => m.id !== currentMemberID)
        .sort((a, b) => (a.kind === b.kind ? a.display_name.localeCompare(b.display_name) : a.kind === "agent" ? -1 : 1)),
    [members, currentMemberID],
  );

  async function submit(e: FormEvent) {
    e.preventDefault();
    await run(async () => {
      const r = await api.createChannel(spaceSlug, channelSlugify(slug), kind, topic.trim(), selectedMembers);
      await qc.invalidateQueries({ queryKey: ["bootstrap", spaceSlug] });
      onCreated(r.conversation.id);
    });
  }

  return (
    <Modal open={open} onClose={onClose} label="New channel" title="New channel" description="Start with only the agents and people you invite; you can add more anytime.">
      <form onSubmit={submit} className="px-6 pb-6 pt-4 space-y-4">
        <Field label="Name" autoFocus leading={<Hash />} value={slug} onChange={(e) => setSlug(channelSlugInput(e.target.value))} placeholder="sumi_dev" required />
        <Field label="Topic" optional value={topic} onChange={(e) => setTopic(e.target.value)} placeholder="What is this channel about?" />
        <div className="space-y-1.5">
          <div className="text-footnote font-medium text-fg-2">Visibility</div>
          <Segmented
            full
            value={kind}
            onChange={setKind}
            options={[
              { value: "public", label: <><Hash />Public</> },
              { value: "private", label: <><Lock />Private</> },
            ]}
          />
        </div>
        {candidates.length > 0 && (
          <MultiSelectList
            label={selectedMembers.length > 0 ? `Initial members (${selectedMembers.length})` : "Initial members"}
            optional
            hint="Leave empty to start alone. Agents only see and wake in channels they are added to."
            values={selectedMembers}
            onChange={setSelectedMembers}
            searchPlaceholder="Filter agents and people…"
            options={candidates.map((m) => ({
              value: m.id,
              label: m.display_name,
              description: m.kind === "agent" ? (m.agent?.role_text ?? "").replace(/\s+/g, " ").trim() : undefined,
              icon: <MemberAvatar id={m.id} name={m.display_name} kind={m.kind} size="xs" state={m.kind === "agent" ? m.agent?.runtime_state : undefined} />,
              trailing: m.kind === "agent" ? "Agent" : m.access_level,
            }))}
          />
        )}
        <div className="flex justify-end gap-2 pt-2">
          <Button type="button" variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" loading={busy} disabled={!slug}>
            Create channel
          </Button>
        </div>
      </form>
    </Modal>
  );
}

export function ChannelGroupDialog({
  open,
  spaceSlug,
  group,
  onClose,
}: {
  open: boolean;
  spaceSlug: string;
  group: ChannelGroup | null;
  onClose: () => void;
}) {
  const qc = useQueryClient();
  const [name, setName] = useState("");
  const { busy, run } = useAction();

  useEffect(() => {
    if (open) setName(group?.name ?? "");
  }, [open, group]);

  async function submit(e: FormEvent) {
    e.preventDefault();
    const clean = name.trim();
    if (!clean) return;
    await run(async () => {
      if (group) await api.updateChannelGroup(spaceSlug, group.id, { name: clean });
      else await api.createChannelGroup(spaceSlug, clean);
      await qc.invalidateQueries({ queryKey: ["bootstrap", spaceSlug] });
      onClose();
    });
  }

  return (
    <Modal
      open={open}
      onClose={onClose}
      label={group ? "Rename channel group" : "New channel group"}
      title={group ? "Rename group" : "New channel group"}
      description="Organize your sidebar channels into collapsible groups by dragging them in."
      width={420}
    >
      <form onSubmit={submit} className="px-6 pb-6 pt-4 space-y-4">
        <Field label="Group name" autoFocus value={name} onChange={(e) => setName(e.target.value)} placeholder="Core projects" maxLength={40} required />
        <div className="flex justify-end gap-2 pt-1">
          <Button type="button" variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" loading={busy} disabled={!name.trim()}>
            {group ? "Save" : "Create group"}
          </Button>
        </div>
      </form>
    </Modal>
  );
}

export function NewSpaceDialog({ open, onClose, onCreated }: { open: boolean; onClose: () => void; onCreated: (slug: string) => void }) {
  const [name, setName] = useState("");
  const [slug, setSlug] = useState("");
  const [touched, setTouched] = useState(false);
  const { busy, run } = useAction();
  useEffect(() => {
    if (open) {
      setName("");
      setSlug("");
      setTouched(false);
    }
  }, [open]);
  return (
    <Modal open={open} onClose={onClose} label="New space" title="New space" description="A separate home for channels, tasks, agents and computers.">
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void run(async () => {
            const r = await api.createSpace(slugify(slug), name.trim());
            onCreated(r.space.slug);
          });
        }}
        className="px-6 pb-6 pt-4 space-y-4"
      >
        <Field
          label="Name"
          autoFocus
          value={name}
          onChange={(e) => {
            setName(e.target.value);
            if (!touched) setSlug(slugify(e.target.value));
          }}
          required
        />
        <Field
          label="Address"
          value={slug}
          className="font-mono"
          onChange={(e) => {
            setTouched(true);
            setSlug(slugInput(e.target.value));
          }}
          required
        />
        <div className="flex justify-end gap-2 pt-2">
          <Button type="button" variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" loading={busy} disabled={!slug || !name.trim()}>
            Create space
          </Button>
        </div>
      </form>
    </Modal>
  );
}

function HighlightText({ text, query }: { text: string; query: string }) {
  const q = query.trim();
  if (!q) return <>{text}</>;
  const lower = text.toLowerCase();
  const idx = lower.indexOf(q.toLowerCase());
  if (idx < 0) return <>{text}</>;
  return (
    <>
      {text.slice(0, idx)}
      <mark className="bg-accent-soft text-accent-text rounded-[2px] px-0.5 font-medium">{text.slice(idx, idx + q.length)}</mark>
      {text.slice(idx + q.length)}
    </>
  );
}

export function JumpDialog({
  open,
  onClose,
  items,
  spaceSlug,
  channels = [],
  members = [],
  onSelectMessageHit,
  onSelectArtifactHit,
}: {
  open: boolean;
  onClose: () => void;
  items: JumpItem[];
  spaceSlug?: string;
  channels?: Conversation[];
  members?: Member[];
  onSelectMessageHit?: (hit: SearchHit) => void;
  onSelectArtifactHit?: (hit: ArtifactSearchHit) => void;
}) {
  const [q, setQ] = useState("");
  const spellCheck = useSpellCheckAttr();
  const [sel, setSel] = useState(0);
  const [scope, setScope] = useState<"all" | "messages" | "artifacts" | "jump">("all");
  const [channelID, setChannelID] = useState("");
  const [authorID, setAuthorID] = useState("");
  const [hits, setHits] = useState<SearchHit[]>([]);
  const [artifactHits, setArtifactHits] = useState<ArtifactSearchHit[]>([]);
  const [searching, setSearching] = useState(false);
  const rowRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const pickedRef = useRef(false);
  // Results per query+filters for this open session, so retyping or backspacing is instant.
  const searchCache = useRef(new Map<string, { hits: SearchHit[]; artifacts: ArtifactSearchHit[] }>());
  // Parents pass fresh callbacks on every render (a busy workspace re-renders several times a
  // second). Only whether a handler exists may restart the search, never its identity, or each
  // re-render would cancel the request in flight and results would never arrive.
  const canSearchMessages = Boolean(onSelectMessageHit);
  const canSearchArtifacts = Boolean(onSelectArtifactHit);

  useEffect(() => {
    if (open) {
      pickedRef.current = false;
      setQ("");
      setSel(0);
      setScope("all");
      setChannelID("");
      setAuthorID("");
      setHits([]);
      setArtifactHits([]);
      setSearching(false);
      searchCache.current.clear();
    }
  }, [open]);

  useEffect(() => {
    const term = q.trim();
    if (!open || !spaceSlug || scope === "jump" || (!canSearchMessages && !canSearchArtifacts) || term.length < 2) {
      setHits([]);
      setArtifactHits([]);
      setSearching(false);
      return;
    }
    const apiScope = scope === "messages" ? "messages" : scope === "artifacts" ? "artifacts" : "all";
    const opts: { conversationID?: string; authorMemberID?: string; scope?: "all" | "messages" | "artifacts"; limit: number } = { limit: 8 };
    if (channelID) opts.conversationID = channelID;
    if (authorID && apiScope !== "artifacts") opts.authorMemberID = authorID;
    if (apiScope !== "all") opts.scope = apiScope;
    const cacheKey = JSON.stringify([term, opts]);
    const cached = searchCache.current.get(cacheKey);
    if (cached) {
      setHits(cached.hits);
      setArtifactHits(cached.artifacts);
      setSearching(false);
      return;
    }
    let cancelled = false;
    setSearching(true);
    const timer = window.setTimeout(() => {
      void api
        .searchMessages(spaceSlug, term, opts)
        .then((res) => {
          const next = {
            hits: apiScope === "artifacts" ? [] : (res.hits ?? []),
            artifacts: apiScope === "messages" ? [] : (res.artifacts ?? []),
          };
          searchCache.current.set(cacheKey, next);
          if (cancelled) return;
          setHits(next.hits);
          setArtifactHits(next.artifacts);
        })
        .catch(() => {
          if (!cancelled) {
            setHits([]);
            setArtifactHits([]);
          }
        })
        .finally(() => {
          if (!cancelled) setSearching(false);
        });
    }, 120);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [open, q, spaceSlug, scope, channelID, authorID, canSearchMessages, canSearchArtifacts]);

  const filtered = useMemo(() => {
    if (scope === "messages" || scope === "artifacts") return [];
    const term = q.trim();
    if (!term) return items.slice(0, 16);
    return items
      .map((it) => ({
        it,
        score: Math.max(fuzzyScore(it.label, term), it.keywords ? fuzzyScore(it.keywords, term) - 100 : -1),
      }))
      .filter((x) => x.score >= 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, 12)
      .map((x) => x.it);
  }, [items, q, scope]);

  const totalCount = filtered.length + hits.length + artifactHits.length;

  useEffect(() => {
    if (!open) return;
    setSel((s) => (totalCount === 0 ? 0 : Math.min(s, totalCount - 1)));
  }, [open, totalCount]);

  useEffect(() => {
    if (!open) return;
    rowRefs.current[sel]?.scrollIntoView?.({ block: "nearest" });
  }, [open, sel]);

  const pick = (i: number) => {
    if (i < filtered.length) {
      const it = filtered[i];
      if (!it) return;
      pickedRef.current = true;
      onClose();
      it.run();
      return;
    }
    const msgIdx = i - filtered.length;
    if (msgIdx < hits.length) {
      const hit = hits[msgIdx];
      if (!hit) return;
      pickedRef.current = true;
      onClose();
      onSelectMessageHit?.(hit);
      return;
    }
    const artHit = artifactHits[msgIdx - hits.length];
    if (!artHit) return;
    pickedRef.current = true;
    onClose();
    onSelectArtifactHit?.(artHit);
  };

  const hasFilters = Boolean(channelID || authorID || scope !== "all");

  return (
    <Modal open={open} onClose={onClose} label="Command palette" width={600} shouldRestoreFocus={() => !pickedRef.current}>
      <div className="border-b border-line flex items-center gap-3 px-4 h-14">
        {searching ? <Loader2 className="size-4.5 text-fg-3 shrink-0 animate-spin" /> : <Search className="size-4.5 text-fg-3 shrink-0" />}
        <input
          autoFocus
          value={q}
          spellCheck={spellCheck}
          onChange={(e) => {
            setQ(e.target.value);
            setSel(0);
          }}
          onKeyDown={(e) => {
            if (e.key === "ArrowDown") {
              e.preventDefault();
              setSel((s) => (totalCount ? (s + 1) % totalCount : 0));
            } else if (e.key === "ArrowUp") {
              e.preventDefault();
              setSel((s) => (totalCount ? (s - 1 + totalCount) % totalCount : 0));
            } else if (e.key === "Enter") {
              e.preventDefault();
              pick(sel);
            }
          }}
          placeholder="Search channels, agents, tasks, artifacts, or messages…"
          className="flex-1 h-full text-subhead bg-transparent outline-none placeholder:text-fg-4 pr-8"
        />
      </div>
      {(q.trim().length > 0 || hasFilters) && (
        <div className="px-4 py-2 border-b border-line bg-subtle/40 flex flex-wrap items-center gap-2 text-caption">
          <div className="flex items-center gap-1" role="tablist" aria-label="Search scope">
            {(
              [
                ["all", "All"],
                ["messages", "Messages"],
                ["artifacts", "Artifacts"],
                ["jump", "Jump"],
              ] as const
            ).map(([val, label]) => (
              <button
                key={val}
                type="button"
                role="tab"
                aria-selected={scope === val}
                onClick={() => {
                  setScope(val);
                  setSel(0);
                }}
                className={`px-2 py-0.5 rounded-chip font-medium transition-colors ${
                  scope === val ? "bg-accent-soft text-accent" : "text-fg-3 hover:text-fg hover:bg-hover"
                }`}
              >
                {label}
              </button>
            ))}
          </div>
          {scope !== "jump" && channels.length > 0 && (
            <select
              aria-label="Filter by channel"
              value={channelID}
              onChange={(e) => {
                setChannelID(e.target.value);
                setSel(0);
              }}
              className="h-6 px-1.5 rounded-chip border border-line bg-card text-fg-2 text-caption outline-none focus:border-accent max-w-[140px]"
            >
              <option value="">All channels</option>
              {channels.map((c) => (
                <option key={c.id} value={c.id}>
                  #{c.slug || c.id}
                </option>
              ))}
            </select>
          )}
          {scope !== "jump" && scope !== "artifacts" && members.length > 0 && (
            <select
              aria-label="Filter by author"
              value={authorID}
              onChange={(e) => {
                setAuthorID(e.target.value);
                setSel(0);
              }}
              className="h-6 px-1.5 rounded-chip border border-line bg-card text-fg-2 text-caption outline-none focus:border-accent max-w-[140px]"
            >
              <option value="">Any author</option>
              {members.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.display_name}
                </option>
              ))}
            </select>
          )}
          {hasFilters && (
            <button
              type="button"
              onClick={() => {
                setScope("all");
                setChannelID("");
                setAuthorID("");
                setSel(0);
              }}
              className="ml-auto text-fg-4 hover:text-fg transition-colors"
            >
              Reset
            </button>
          )}
        </div>
      )}
      <div className="max-h-[400px] overflow-y-auto scroll-thin p-2">
        {totalCount === 0 && !searching ? (
          <div className="py-10 text-center text-callout text-fg-3">No matches</div>
        ) : (
          <>
            {filtered.map((it, i) => (
              <div key={it.key}>
                {(i === 0 || filtered[i - 1].group !== it.group) && (
                  <div className="px-2.5 pt-2 pb-1 text-caption font-semibold uppercase tracking-[0.04em] text-fg-4">{it.group}</div>
                )}
                <button
                  ref={(el) => {
                    rowRefs.current[i] = el;
                  }}
                  type="button"
                  onMouseEnter={() => setSel(i)}
                  onClick={() => pick(i)}
                  className={`w-full h-10 px-2.5 rounded-container flex items-center gap-3 text-callout text-left transition-colors ${
                    i === sel ? "bg-accent-soft text-fg" : "text-fg-2 hover:bg-hover"
                  }`}
                >
                  <span className="size-5 flex items-center justify-center text-fg-3 shrink-0">{it.icon}</span>
                  <span className="flex-1 min-w-0 flex items-baseline gap-2">
                    <span className="min-w-0 truncate">{it.label}</span>
                    {it.subtitle && <span className="min-w-0 truncate text-caption text-fg-4 font-normal">{it.subtitle}</span>}
                  </span>
                  {it.badge}
                  {it.shortcut && (
                    <kbd className="text-label font-kbd font-medium tracking-[0.04em] px-1.5 py-0.5 rounded-chip bg-subtle border border-line text-fg-3 leading-none shrink-0">{it.shortcut}</kbd>
                  )}
                </button>
              </div>
            ))}
            {hits.length > 0 && (
              <div>
                <div className="px-2.5 pt-2.5 pb-1 text-caption font-semibold uppercase tracking-[0.04em] text-fg-4">Messages</div>
                {hits.map((h, idx) => {
                  const rowIdx = filtered.length + idx;
                  return (
                    <button
                      key={h.message_id}
                      ref={(el) => {
                        rowRefs.current[rowIdx] = el;
                      }}
                      type="button"
                      onMouseEnter={() => setSel(rowIdx)}
                      onClick={() => pick(rowIdx)}
                      className={`w-full px-2.5 py-2 rounded-container flex items-start gap-2.5 text-left transition-colors ${
                        rowIdx === sel ? "bg-accent-soft text-fg" : "text-fg-2 hover:bg-hover"
                      }`}
                    >
                      <span className="size-5 mt-0.5 flex items-center justify-center text-fg-3 shrink-0">
                        <MessageSquare className="size-3.5" />
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="flex items-center gap-1.5 text-caption text-fg-3 min-w-0">
                          <span className="font-semibold text-fg shrink-0 max-w-[40%] truncate">{h.author_display_name}</span>
                          <span className="shrink-0">in</span>
                          <span className="font-medium text-fg-2 min-w-0 truncate">{h.conversation_title}</span>
                          <span className="ml-auto tabular text-label text-fg-4 shrink-0 whitespace-nowrap" title={formatTimestamp(h.created_at)}>
                            {formatShortTime(h.created_at)}
                          </span>
                        </span>
                        <span className="mt-0.5 block text-footnote text-fg-2 truncate font-body">
                          <HighlightText text={h.snippet} query={q} />
                        </span>
                      </span>
                    </button>
                  );
                })}
              </div>
            )}
            {artifactHits.length > 0 && (
              <div>
                <div className="px-2.5 pt-2.5 pb-1 text-caption font-semibold uppercase tracking-[0.04em] text-fg-4">Artifacts</div>
                {artifactHits.map((a, idx) => {
                  const rowIdx = filtered.length + hits.length + idx;
                  return (
                    <button
                      key={a.artifact_id}
                      ref={(el) => {
                        rowRefs.current[rowIdx] = el;
                      }}
                      type="button"
                      onMouseEnter={() => setSel(rowIdx)}
                      onClick={() => pick(rowIdx)}
                      className={`w-full px-2.5 py-2 rounded-container flex items-start gap-2.5 text-left transition-colors ${
                        rowIdx === sel ? "bg-accent-soft text-fg" : "text-fg-2 hover:bg-hover"
                      }`}
                    >
                      <span className="size-5 mt-0.5 flex items-center justify-center text-fg-3 shrink-0">
                        <FileText className="size-3.5" />
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="flex items-center gap-1.5 text-caption text-fg-3 min-w-0">
                          <span className="font-semibold text-fg min-w-0 truncate">
                            <HighlightText text={a.title} query={q} />
                          </span>
                          {a.channel_slug && <span className="font-mono text-fg-3 shrink-0">#{a.channel_slug}</span>}
                          <span className="font-mono text-fg-4 shrink-0">v{a.version}</span>
                          <span className="ml-auto tabular text-label text-fg-4 shrink-0 whitespace-nowrap" title={formatTimestamp(a.updated_at)}>
                            {formatShortTime(a.updated_at)}
                          </span>
                        </span>
                        {a.snippet && (
                          <span className="mt-0.5 block text-footnote text-fg-2 truncate font-body">
                            <HighlightText text={a.snippet} query={q} />
                          </span>
                        )}
                      </span>
                    </button>
                  );
                })}
              </div>
            )}
          </>
        )}
      </div>
      <div className="px-4 py-2 border-t border-line bg-subtle/40 flex items-center justify-between text-caption text-fg-4">
        <span className="font-kbd">↑↓ Navigate · ↵ Select · Esc Close</span>
        <span className="font-kbd tracking-[0.04em]">{isMacPlatform() ? "⌘K" : "Ctrl+K"}</span>
      </div>
    </Modal>
  );
}

export function ShortcutsDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const [sendKey] = useSendKey();
  const mac = isMacPlatform();
  const mod = mac ? "⌘" : "Ctrl";
  const groups = [
    {
      title: "Navigation",
      rows: [
        { label: "Command palette & global search", keys: `${mod} K` },
        { label: "Search in conversation", keys: `${mod} F` },
        { label: "Next / previous unread conversation", keys: mac ? "⌥ ⇧ ↓ / ↑" : "Alt Shift ↓ / ↑" },
        { label: "Toggle sidebar", keys: `${mod} B` },
        { label: "Back / forward in history", keys: mac ? "⌘ [ / ⌘ ]" : "Alt ← / Alt →" },
        { label: "Switch space", keys: `${mod} 1–9` },
        { label: "Close detail panel or dialog", keys: "Esc" },
      ],
    },
    {
      title: "Composer & Reading",
      rows: [
        { label: "Send message", keys: sendKey === "mod_enter" ? `${mod} Enter` : "Enter" },
        { label: "New line", keys: sendKey === "mod_enter" ? "Enter" : "Shift Enter" },
        { label: "Mention agent or person", keys: "@" },
        { label: "Keyboard shortcuts", keys: `${mod} /` },
      ],
    },
  ];
  return (
    <Modal open={open} onClose={onClose} label="Keyboard shortcuts" title="Keyboard shortcuts" width={460}>
      <div className="px-6 pb-6 pt-3 space-y-5">
        {groups.map((g) => (
          <div key={g.title}>
            <div className="mb-2 flex items-center gap-1.5 text-caption font-semibold uppercase tracking-[0.05em] text-fg-4">
              <Keyboard className="size-3.5" />
              {g.title}
            </div>
            <div className="rounded-container border border-line bg-card divide-y divide-line overflow-hidden">
              {g.rows.map((r) => (
                <div key={r.label} className="px-3.5 h-10 flex items-center justify-between gap-3 text-callout">
                  <span className="text-fg-2">{r.label}</span>
                  <kbd className="font-kbd font-medium tracking-[0.04em] text-caption px-2 py-0.5 rounded-chip bg-subtle border border-line text-fg leading-none shrink-0">
                    {r.keys}
                  </kbd>
                </div>
              ))}
            </div>
          </div>
        ))}
      </div>
    </Modal>
  );
}
