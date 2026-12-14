import { useEffect, useLayoutEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { keepPreviousData, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  ArrowLeft,
  Check,
  ChevronDown,
  Diff,
  FileText,
  Hash,
  Maximize2,
  MessageSquare,
  Minimize2,
  Pencil,
  Pin,
  Plus,
  RotateCcw,
  Search,
  Send,
  Trash2,
  X,
} from "lucide-react";
import {
  api,
  formatClock,
  formatShortTime,
  formatTimestamp,
  type AgentCreateProposal,
  type Artifact,
  type ArtifactAnnotationPayload,
  type ArtifactRefPayload,
  type ArtifactRevision,
  type BootstrapData,
  type Message,
} from "../api";
import { MemberAvatar } from "./Avatar";
import { CompactMessage, memberDetailTarget, PaneHeader, ReplyBox, type DetailTarget } from "./DetailPane";
import { MessageBody } from "./MessageBody";
import { useReactionToggle } from "./Reactions";
import { formatQuoteMarkdown, SelectionQuotePopover, type SelectionCapture } from "./SelectionQuote";
import { DetailSkeleton, RowListSkeleton } from "./Skeletons";
import { Button, EmptyState, ErrorState, Field, HeaderTabs, IconButton, Menu, MenuItem, Modal, Select, TextArea, useAction, useToast, type SelectOption } from "./ui";
import { ViewHeader } from "./Views";
import { mergeMessageIntoCache } from "./scroll";

export type ArtifactFilter = "all" | "pinned" | "trash";

export function parseArtifactRefPayload(raw?: string): ArtifactRefPayload | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<ArtifactRefPayload>;
    if (!parsed || typeof parsed.artifact_id !== "string" || !parsed.artifact_id) return null;
    return {
      artifact_id: parsed.artifact_id,
      slug: typeof parsed.slug === "string" ? parsed.slug : "",
      title: typeof parsed.title === "string" ? parsed.title : "Artifact",
      summary: typeof parsed.summary === "string" ? parsed.summary : "",
      version: typeof parsed.version === "number" && parsed.version > 0 ? parsed.version : 1,
      channel_slug: typeof parsed.channel_slug === "string" ? parsed.channel_slug : "",
      pinned: Boolean(parsed.pinned),
    };
  } catch {
    return null;
  }
}

export function isArtifactRefMessage(m: Message): boolean {
  return m.action_kind === "artifact_ref" && parseArtifactRefPayload(m.payload_json) !== null;
}

export function parseArtifactAnnotationPayload(raw?: string): ArtifactAnnotationPayload | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<ArtifactAnnotationPayload>;
    if (!parsed || typeof parsed.quote !== "string" || !parsed.quote.trim()) return null;
    return {
      quote: parsed.quote,
      prefix: typeof parsed.prefix === "string" ? parsed.prefix : "",
      suffix: typeof parsed.suffix === "string" ? parsed.suffix : "",
      version: typeof parsed.version === "number" && parsed.version > 0 ? parsed.version : 1,
      resolved: Boolean(parsed.resolved),
      resolved_by_member_id: typeof parsed.resolved_by_member_id === "string" ? parsed.resolved_by_member_id : "",
      resolved_by_name: typeof parsed.resolved_by_name === "string" ? parsed.resolved_by_name : "",
      resolved_at: typeof parsed.resolved_at === "string" ? parsed.resolved_at : undefined,
    };
  } catch {
    return null;
  }
}

export function isArtifactAnnotationMessage(m: Message): boolean {
  return m.action_kind === "artifact_annotation" && parseArtifactAnnotationPayload(m.payload_json) !== null;
}

function findQuoteRangeInText(fullText: string, quote: string, prefix?: string, suffix?: string): { start: number; end: number } | null {
  if (!quote) return null;
  if (prefix && suffix) {
    const idx = fullText.indexOf(prefix + quote + suffix);
    if (idx >= 0) return { start: idx + prefix.length, end: idx + prefix.length + quote.length };
  }
  if (prefix) {
    const idx = fullText.indexOf(prefix + quote);
    if (idx >= 0) return { start: idx + prefix.length, end: idx + prefix.length + quote.length };
  }
  if (suffix) {
    const idx = fullText.indexOf(quote + suffix);
    if (idx >= 0) return { start: idx, end: idx + quote.length };
  }
  const idx = fullText.indexOf(quote);
  if (idx >= 0) return { start: idx, end: idx + quote.length };
  return null;
}

function unwrapArtifactMarks(root: HTMLElement) {
  const marks = root.querySelectorAll<HTMLElement>("mark[data-artifact-annotation]");
  const parents = new Set<Node>();
  marks.forEach((mark) => {
    const parent = mark.parentNode;
    if (!parent) return;
    parents.add(parent);
    while (mark.firstChild) {
      parent.insertBefore(mark.firstChild, mark);
    }
    parent.removeChild(mark);
  });
  parents.forEach((p) => p.normalize());
}

function applyArtifactHighlights(
  root: HTMLElement,
  annotations: Array<{ id: string; quote: string; prefix?: string; suffix?: string }>,
  activeID: string | null,
): Set<string> {
  unwrapArtifactMarks(root);
  const anchored = new Set<string>();
  if (annotations.length === 0) return anchored;

  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const segments: Array<{ node: Text; start: number; end: number }> = [];
  let fullText = "";
  let current = walker.nextNode();
  while (current) {
    const textNode = current as Text;
    const val = textNode.nodeValue ?? "";
    if (val.length > 0) {
      segments.push({ node: textNode, start: fullText.length, end: fullText.length + val.length });
      fullText += val;
    }
    current = walker.nextNode();
  }
  if (!fullText) return anchored;

  const ranges: Array<{ id: string; start: number; end: number }> = [];
  for (const ann of annotations) {
    const hit = findQuoteRangeInText(fullText, ann.quote, ann.prefix, ann.suffix);
    if (!hit) continue;
    anchored.add(ann.id);
    const overlaps = ranges.some((r) => !(hit.end <= r.start || hit.start >= r.end));
    if (!overlaps) {
      ranges.push({ id: ann.id, start: hit.start, end: hit.end });
    }
  }

  // Wrap from end to start so earlier text-node offsets stay valid.
  ranges.sort((a, b) => b.start - a.start);
  for (const span of ranges) {
    for (let i = segments.length - 1; i >= 0; i--) {
      const seg = segments[i];
      if (seg.end <= span.start || seg.start >= span.end) continue;
      const localStart = Math.max(0, span.start - seg.start);
      const localEnd = Math.min(seg.node.length, span.end - seg.start);
      if (localEnd <= localStart) continue;
      const targetNode = localStart > 0 ? seg.node.splitText(localStart) : seg.node;
      if (localEnd - localStart < targetNode.length) {
        targetNode.splitText(localEnd - localStart);
      }
      const mark = document.createElement("mark");
      mark.dataset.artifactAnnotation = span.id;
      if (span.id === activeID) mark.dataset.active = "true";
      targetNode.parentNode?.insertBefore(mark, targetNode);
      mark.appendChild(targetNode);
    }
  }
  return anchored;
}

function countOccurrences(haystack: string, needle: string): number {
  if (!needle) return 0;
  let count = 0;
  let pos = 0;
  while (true) {
    const idx = haystack.indexOf(needle, pos);
    if (idx < 0) break;
    count++;
    pos = idx + needle.length;
  }
  return count;
}

export function ArtifactRefCard({
  message,
  boot,
  onOpenArtifact,
}: {
  message: Message;
  boot: BootstrapData;
  onOpenArtifact: (artifactID: string) => void;
}) {
  const payload = useMemo(() => parseArtifactRefPayload(message.payload_json), [message.payload_json]);
  if (!payload) return null;
  const live = boot.artifacts?.find((a) => a.id === payload.artifact_id || (payload.slug && a.slug === payload.slug));
  const title = live?.title ?? payload.title;
  const summary = live?.summary ?? payload.summary ?? "";
  const version = live?.current_version ?? payload.version;
  const channelSlug = live?.channel_slug ?? payload.channel_slug;
  const pinned = live?.pinned ?? payload.pinned;
  const commentCount = live?.message_count ?? 0;

  return (
    <div className="mt-1.5 max-w-[440px] rounded-container border border-line-strong bg-subtle/40 overflow-hidden">
      <div className="px-3 py-2 flex items-center justify-between gap-2 border-b border-line/70">
        <div className="flex items-center gap-2 min-w-0">
          <FileText className="size-3.5 text-fg-3 shrink-0" />
          <span className="text-callout font-semibold text-fg truncate">{title}</span>
        </div>
        <span className="font-mono text-caption text-fg-3 shrink-0">v{version}</span>
      </div>
      {summary && (
        <div className="px-3 py-2 text-footnote text-fg-2 leading-relaxed line-clamp-2">
          {summary}
        </div>
      )}
      <div className="px-3 py-1.5 border-t border-line/70 bg-subtle/30 flex items-center justify-between gap-2 text-caption text-fg-3">
        <span className="truncate">
          {[
            channelSlug ? `#${channelSlug}` : "Space",
            pinned ? "Pinned" : null,
            commentCount > 0 ? `${commentCount} ${commentCount === 1 ? "comment" : "comments"}` : null,
          ]
            .filter(Boolean)
            .join(" · ")}
        </span>
        <button
          type="button"
          onClick={() => onOpenArtifact(live?.id ?? payload.artifact_id)}
          className="text-footnote font-medium text-accent hover:underline underline-offset-2 shrink-0"
        >
          Open
        </button>
      </div>
    </div>
  );
}

interface DiffLine {
  kind: "same" | "add" | "del";
  text: string;
  oldNum?: number;
  newNum?: number;
}

type DiffChunk =
  | { kind: "line"; line: DiffLine; index: number }
  | { kind: "gap"; id: string; hidden: DiffLine[]; startIndex: number };

function computeLineDiff(before: string, after: string): { lines: DiffLine[]; added: number; removed: number } {
  const a = before.replace(/\r\n/g, "\n").split("\n");
  const b = after.replace(/\r\n/g, "\n").split("\n");
  const m = a.length;
  const n = b.length;

  // Guard LCS memory for very large documents with a simple fallback.
  if (m * n > 250000) {
    const lines: DiffLine[] = [
      ...a.map((text, idx): DiffLine => ({ kind: "del", text, oldNum: idx + 1 })),
      ...b.map((text, idx): DiffLine => ({ kind: "add", text, newNum: idx + 1 })),
    ];
    return { lines, added: n, removed: m };
  }

  const dp: number[][] = Array.from({ length: m + 1 }, () => new Array<number>(n + 1).fill(0));
  for (let i = m - 1; i >= 0; i--) {
    for (let j = n - 1; j >= 0; j--) {
      if (a[i] === b[j]) dp[i][j] = dp[i + 1][j + 1] + 1;
      else dp[i][j] = Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }

  const lines: DiffLine[] = [];
  let added = 0;
  let removed = 0;
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (a[i] === b[j]) {
      lines.push({ kind: "same", text: a[i], oldNum: i + 1, newNum: j + 1 });
      i++;
      j++;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      lines.push({ kind: "del", text: a[i], oldNum: i + 1 });
      removed++;
      i++;
    } else {
      lines.push({ kind: "add", text: b[j], newNum: j + 1 });
      added++;
      j++;
    }
  }
  while (i < m) {
    lines.push({ kind: "del", text: a[i], oldNum: i + 1 });
    removed++;
    i++;
  }
  while (j < n) {
    lines.push({ kind: "add", text: b[j], newNum: j + 1 });
    added++;
    j++;
  }
  return { lines, added, removed };
}

function buildDiffChunks(lines: DiffLine[], showFull: boolean, context = 3): DiffChunk[] {
  if (showFull) {
    return lines.map((line, index) => ({ kind: "line", line, index }));
  }
  const keep = new Array<boolean>(lines.length).fill(false);
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].kind !== "same") {
      const start = Math.max(0, i - context);
      const end = Math.min(lines.length - 1, i + context);
      for (let k = start; k <= end; k++) keep[k] = true;
    }
  }
  const chunks: DiffChunk[] = [];
  let i = 0;
  while (i < lines.length) {
    if (keep[i]) {
      chunks.push({ kind: "line", line: lines[i], index: i });
      i++;
      continue;
    }
    const start = i;
    while (i < lines.length && !keep[i]) i++;
    const hidden = lines.slice(start, i);
    if (hidden.length <= 2) {
      for (let k = start; k < i; k++) {
        chunks.push({ kind: "line", line: lines[k], index: k });
      }
    } else {
      chunks.push({ kind: "gap", id: `${start}-${i}`, hidden, startIndex: start });
    }
  }
  return chunks;
}

interface SplitRow {
  left?: DiffLine;
  right?: DiffLine;
}

function buildSplitRows(lines: DiffLine[]): SplitRow[] {
  const rows: SplitRow[] = [];
  let i = 0;
  while (i < lines.length) {
    if (lines[i].kind === "same") {
      rows.push({ left: lines[i], right: lines[i] });
      i++;
      continue;
    }
    const dels: DiffLine[] = [];
    const adds: DiffLine[] = [];
    while (i < lines.length && lines[i].kind === "del") dels.push(lines[i++]);
    while (i < lines.length && lines[i].kind === "add") adds.push(lines[i++]);
    const count = Math.max(dels.length, adds.length);
    for (let k = 0; k < count; k++) {
      rows.push({ left: dels[k], right: adds[k] });
    }
  }
  return rows;
}

function ArtifactDiffView({
  revisions,
  fromRev,
  toRev,
  onChangeFromVersion,
  allowSplit = false,
}: {
  revisions: ArtifactRevision[];
  fromRev: ArtifactRevision;
  toRev: ArtifactRevision;
  onChangeFromVersion?: (version: number) => void;
  allowSplit?: boolean;
}) {
  const [showFull, setShowFull] = useState(false);
  const [layout, setLayout] = useState<"unified" | "split">("unified");
  const [expandedGaps, setExpandedGaps] = useState<Record<string, boolean>>({});

  useEffect(() => {
    setExpandedGaps({});
  }, [fromRev.version, toRev.version]);

  const diff = useMemo(() => computeLineDiff(fromRev.body_markdown, toRev.body_markdown), [fromRev.body_markdown, toRev.body_markdown]);
  const earlierRevs = useMemo(
    () => revisions.filter((r) => r.version < toRev.version).sort((a, b) => b.version - a.version),
    [revisions, toRev.version],
  );
  const chunks = useMemo(() => buildDiffChunks(diff.lines, showFull), [diff.lines, showFull]);
  const visibleLines = useMemo(() => {
    const out: DiffLine[] = [];
    for (const ch of chunks) {
      if (ch.kind === "line") out.push(ch.line);
      else if (expandedGaps[ch.id]) out.push(...ch.hidden);
    }
    return out;
  }, [chunks, expandedGaps]);
  const splitRows = useMemo(() => (layout === "split" && allowSplit ? buildSplitRows(visibleLines) : []), [layout, allowSplit, visibleLines]);
  const hasChanges = diff.added > 0 || diff.removed > 0;
  const effectiveLayout = allowSplit ? layout : "unified";

  return (
    <div className="rounded-container border border-line overflow-hidden bg-panel">
      <div className="px-3 py-2 border-b border-line bg-subtle/50 flex flex-wrap items-center justify-between gap-2 text-caption font-mono">
        <div className="flex items-center gap-1.5 text-fg-3 min-w-0">
          {earlierRevs.length > 1 && onChangeFromVersion ? (
            <>
              <span>Comparing</span>
              <select
                aria-label="Base version"
                value={fromRev.version}
                onChange={(e) => onChangeFromVersion(Number(e.target.value))}
                className="h-6 px-1.5 rounded border border-line bg-card text-fg text-caption font-mono outline-none focus:border-accent"
              >
                {earlierRevs.map((rev) => (
                  <option key={rev.version} value={rev.version}>
                    v{rev.version}
                  </option>
                ))}
              </select>
              <span>→</span>
              <span className="text-fg-2">v{toRev.version}</span>
            </>
          ) : (
            <span>
              Comparing v{fromRev.version} → v{toRev.version}
            </span>
          )}
        </div>
        <div className="flex items-center gap-2.5 shrink-0">
          <span className="flex items-center gap-1.5">
            <span className="text-ok">+{diff.added}</span>
            <span className="text-danger">-{diff.removed}</span>
          </span>
          {hasChanges && (
            <button
              type="button"
              onClick={() => setShowFull((v) => !v)}
              className="px-1.5 py-0.5 rounded border border-line bg-card text-fg-3 hover:text-fg transition-colors"
            >
              {showFull ? "Changes" : "Full"}
            </button>
          )}
          {allowSplit && hasChanges && (
            <button
              type="button"
              onClick={() => setLayout((v) => (v === "unified" ? "split" : "unified"))}
              className="px-1.5 py-0.5 rounded border border-line bg-card text-fg-3 hover:text-fg transition-colors"
            >
              {effectiveLayout === "split" ? "Unified" : "Split"}
            </button>
          )}
        </div>
      </div>

      {!hasChanges ? (
        <div className="px-4 py-6 text-center text-caption text-fg-3 font-mono">
          No content changes between v{fromRev.version} and v{toRev.version}.
        </div>
      ) : effectiveLayout === "split" ? (
        <div className="divide-y divide-line/30 font-mono text-footnote leading-relaxed overflow-x-auto">
          {splitRows.map((row, idx) => (
            <div key={idx} className="grid grid-cols-2 divide-x divide-line">
              <div
                className={`px-2.5 py-0.5 flex gap-2 whitespace-pre-wrap break-words min-w-0 ${
                  row.left?.kind === "del" ? "bg-danger-soft/70 text-danger" : "text-fg-2"
                }`}
              >
                <span className="select-none shrink-0 w-7 text-right text-fg-4 tabular">{row.left?.oldNum ?? ""}</span>
                <span className="select-none shrink-0 w-3">{row.left?.kind === "del" ? "-" : " "}</span>
                <span className={`flex-1 min-w-0 ${row.left?.kind === "del" ? "line-through opacity-85" : ""}`}>
                  {row.left ? row.left.text || " " : " "}
                </span>
              </div>
              <div
                className={`px-2.5 py-0.5 flex gap-2 whitespace-pre-wrap break-words min-w-0 ${
                  row.right?.kind === "add" ? "bg-ok-soft/70 text-fg" : "text-fg-2"
                }`}
              >
                <span className="select-none shrink-0 w-7 text-right text-fg-4 tabular">{row.right?.newNum ?? ""}</span>
                <span className={`select-none shrink-0 w-3 ${row.right?.kind === "add" ? "text-ok" : "text-fg-4"}`}>
                  {row.right?.kind === "add" ? "+" : " "}
                </span>
                <span className="flex-1 min-w-0">{row.right ? row.right.text || " " : " "}</span>
              </div>
            </div>
          ))}
        </div>
      ) : (
        <div className="divide-y divide-line/30 font-mono text-footnote leading-relaxed overflow-x-auto">
          {chunks.map((chunk) => {
            if (chunk.kind === "gap") {
              if (expandedGaps[chunk.id]) {
                return chunk.hidden.map((line, offset) => (
                  <div key={`${chunk.id}:${offset}`} className="px-3 py-0.5 text-fg-2 flex gap-2 whitespace-pre-wrap break-words">
                    <span className="select-none shrink-0 w-7 text-right text-fg-4 tabular">{line.oldNum ?? ""}</span>
                    <span className="select-none shrink-0 w-7 text-right text-fg-4 tabular">{line.newNum ?? ""}</span>
                    <span className="select-none shrink-0 w-3 text-fg-4"> </span>
                    <span className="flex-1">{line.text || " "}</span>
                  </div>
                ));
              }
              return (
                <button
                  key={chunk.id}
                  type="button"
                  onClick={() => setExpandedGaps((prev) => ({ ...prev, [chunk.id]: true }))}
                  className="w-full px-3 py-1.5 bg-subtle/40 hover:bg-subtle text-left text-caption text-fg-3 transition-colors"
                >
                  ⋯ Show {chunk.hidden.length} unchanged lines
                </button>
              );
            }
            const { line, index } = chunk;
            if (line.kind === "del") {
              return (
                <div key={index} className="px-3 py-0.5 bg-danger-soft/70 text-danger flex gap-2 whitespace-pre-wrap break-words">
                  <span className="select-none shrink-0 w-7 text-right text-danger/60 tabular">{line.oldNum ?? ""}</span>
                  <span className="select-none shrink-0 w-7 text-right text-fg-4 tabular" />
                  <span className="select-none shrink-0 w-3">-</span>
                  <span className="line-through opacity-85 flex-1">{line.text || " "}</span>
                </div>
              );
            }
            if (line.kind === "add") {
              return (
                <div key={index} className="px-3 py-0.5 bg-ok-soft/70 text-fg flex gap-2 whitespace-pre-wrap break-words">
                  <span className="select-none shrink-0 w-7 text-right text-fg-4 tabular" />
                  <span className="select-none shrink-0 w-7 text-right text-ok/70 tabular">{line.newNum ?? ""}</span>
                  <span className="select-none shrink-0 w-3 text-ok">+</span>
                  <span className="flex-1">{line.text || " "}</span>
                </div>
              );
            }
            return (
              <div key={index} className="px-3 py-0.5 text-fg-2 flex gap-2 whitespace-pre-wrap break-words">
                <span className="select-none shrink-0 w-7 text-right text-fg-4 tabular">{line.oldNum ?? ""}</span>
                <span className="select-none shrink-0 w-7 text-right text-fg-4 tabular">{line.newNum ?? ""}</span>
                <span className="select-none shrink-0 w-3 text-fg-4"> </span>
                <span className="flex-1">{line.text || " "}</span>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

export function ArtifactsView({
  spaceSlug,
  boot,
  filter,
  onFilter,
  selectedArtifactID,
  onOpenDetail,
}: {
  spaceSlug: string;
  boot: BootstrapData;
  filter: ArtifactFilter;
  onFilter: (f: ArtifactFilter) => void;
  selectedArtifactID?: string;
  onOpenDetail: (t: DetailTarget) => void;
}) {
  const qc = useQueryClient();
  const [searchText, setSearchText] = useState("");
  const [channelID, setChannelID] = useState("");
  const [newOpen, setNewOpen] = useState(false);

  const artifactsQ = useQuery({
    queryKey: ["artifacts", spaceSlug, filter, channelID],
    queryFn: () =>
      api
        .listArtifacts(spaceSlug, {
          pinned: filter === "pinned" ? true : undefined,
          deleted: filter === "trash" ? true : undefined,
          channel_id: channelID || undefined,
        })
        .then((r) => r.artifacts),
    placeholderData: keepPreviousData,
  });

  const channels = useMemo(
    () => boot.conversations.filter((c) => c.kind === "public" || c.kind === "private"),
    [boot.conversations],
  );
  const channelOptions = useMemo<SelectOption[]>(
    () => [{ value: "", label: "All channels" }, ...channels.map((c) => ({ value: c.id, label: `#${c.slug}` }))],
    [channels],
  );

  const filtered = useMemo(() => {
    const list = filter === "trash" ? (artifactsQ.data ?? []) : (artifactsQ.data ?? boot.artifacts ?? []);
    const q = searchText.trim().toLowerCase();
    return list.filter((a) => {
      if (filter === "pinned" && !a.pinned) return false;
      if (filter === "trash" && !a.deleted_at) return false;
      if (filter !== "trash" && a.deleted_at) return false;
      if (channelID && a.channel_id !== channelID) return false;
      if (!q) return true;
      return (
        a.title.toLowerCase().includes(q) ||
        a.slug.toLowerCase().includes(q) ||
        a.summary.toLowerCase().includes(q) ||
        (a.updated_by_display_name ?? "").toLowerCase().includes(q) ||
        (a.creator_display_name ?? "").toLowerCase().includes(q) ||
        (a.deleted_by_display_name ?? "").toLowerCase().includes(q)
      );
    });
  }, [artifactsQ.data, boot.artifacts, filter, channelID, searchText]);

  const pinnedItems = useMemo(() => filtered.filter((a) => a.pinned), [filtered]);
  const recentItems = useMemo(() => filtered.filter((a) => !a.pinned), [filtered]);

  function renderRow(a: Artifact) {
    const active = selectedArtifactID === a.id;
    const isTrashedRow = Boolean(a.deleted_at);
    const actorName = isTrashedRow
      ? a.deleted_by_display_name || a.updated_by_display_name || a.creator_display_name || "?"
      : a.updated_by_display_name || a.creator_display_name || "?";
    const actorKind = isTrashedRow
      ? a.deleted_by_kind || a.updated_by_kind || a.creator_kind || "human"
      : a.updated_by_kind || a.creator_kind || "human";
    const actorID = isTrashedRow
      ? a.deleted_by_member_id || a.updated_by_member_id || a.creator_member_id
      : a.updated_by_member_id || a.creator_member_id;
    const actorMember = boot.members.find((m) => m.id === actorID);
    const rowTime = isTrashedRow ? (a.deleted_at ?? a.updated_at) : a.updated_at;
    return (
      <button
        key={a.id}
        type="button"
        onClick={() => onOpenDetail({ kind: "artifact", artifactID: a.id })}
        className={`w-full text-left px-4 md:px-6 h-11 flex items-center gap-3 border-b border-line/60 transition-colors ${
          active ? "bg-subtle/90" : "hover:bg-subtle/50"
        }`}
      >
        <span className="text-fg-3 shrink-0">
          {isTrashedRow ? <Trash2 className="size-3.5" /> : a.pinned ? <Pin className="size-3.5" /> : <FileText className="size-3.5" />}
        </span>
        <span className={`text-callout font-medium truncate flex-1 min-w-0 ${isTrashedRow ? "text-fg-2" : "text-fg"}`}>{a.title}</span>
        <span className="font-mono text-caption text-fg-3 w-8 text-right shrink-0">v{a.current_version}</span>
        <span className="hidden sm:flex w-10 items-center justify-end gap-1 text-caption text-fg-3 shrink-0 tabular">
          {a.message_count > 0 ? (
            <>
              <MessageSquare className="size-3 text-fg-4" />
              {a.message_count}
            </>
          ) : null}
        </span>
        <span className="hidden sm:inline-block w-28 text-right text-caption font-mono text-fg-3 truncate shrink-0">
          {a.channel_slug ? `#${a.channel_slug}` : "Space"}
        </span>
        <span className="flex items-center gap-1.5 sm:gap-2 w-20 sm:w-28 justify-end shrink-0">
          <MemberAvatar
            id={actorID}
            name={actorName}
            kind={actorKind}
            size="xs"
            state={actorMember?.agent?.runtime_state}
          />
          <span
            className="tabular text-caption text-fg-3 truncate"
            title={isTrashedRow ? `Deleted by ${actorName} · ${formatTimestamp(rowTime)}` : formatTimestamp(rowTime)}
          >
            {formatShortTime(rowTime)}
          </span>
        </span>
      </button>
    );
  }

  return (
    <section className="flex flex-col h-full min-h-0 bg-panel">
      <ViewHeader
        title="Artifacts"
        icon={<FileText />}
        actions={
          <Button size="sm" variant="primary" icon={<Plus />} onClick={() => setNewOpen(true)}>
            New<span className="hidden sm:inline"> artifact</span>
          </Button>
        }
      >
        <span className="hidden md:inline-block w-px h-4 bg-line shrink-0" />
        <HeaderTabs
          value={filter}
          onChange={onFilter}
          options={[
            { value: "all", label: "All" },
            { value: "pinned", label: "Pinned" },
            { value: "trash", label: "Trash" },
          ]}
        />
      </ViewHeader>

      <div className="px-4 md:px-6 py-2.5 border-b border-line flex items-center gap-2.5 bg-panel shrink-0">
        <div className="relative flex-1 max-w-sm">
          <Search className="size-3.5 text-fg-4 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
          <input
            type="search"
            value={searchText}
            onChange={(e) => setSearchText(e.target.value)}
            placeholder="Filter by title or author..."
            className="w-full h-8 pl-8 pr-3 rounded-control bg-panel border border-line-strong text-callout text-fg placeholder:text-fg-4 focus:outline-none focus:border-fg-3"
          />
        </div>
        <div className="w-32 sm:w-40 shrink-0">
          <Select value={channelID} onChange={setChannelID} options={channelOptions} />
        </div>
      </div>

      <div className="px-4 md:px-6 h-8 border-b border-line bg-subtle/40 flex items-center gap-3 text-micro uppercase tracking-wider font-medium text-fg-4 shrink-0 select-none">
        <span className="flex-1 min-w-0 pl-6">Artifact</span>
        <span className="w-8 text-right shrink-0">Ver</span>
        <span className="hidden sm:inline-block w-10 text-right shrink-0" />
        <span className="hidden sm:inline-block w-28 text-right shrink-0">Channel</span>
        <span className="w-20 sm:w-28 text-right shrink-0">{filter === "trash" ? "Deleted" : "Updated"}</span>
      </div>

      <div className="flex-1 overflow-y-auto scroll-thin">
        {artifactsQ.isLoading && !artifactsQ.data ? (
          <RowListSkeleton />
        ) : artifactsQ.isError && !artifactsQ.data ? (
          <ErrorState
            title="Couldn't load artifacts"
            message={artifactsQ.error instanceof Error ? artifactsQ.error.message : "Check your connection and try again."}
            onRetry={() => void artifactsQ.refetch()}
          />
        ) : filtered.length === 0 ? (
          filter === "trash" ? (
            <EmptyState
              icon={<Trash2 />}
              title="Trash is empty"
              body="Deleted artifacts — including documents removed by Agents — are kept here with their full revision history."
            />
          ) : (
            <EmptyState
              icon={<FileText />}
              title={filter === "pinned" ? "No pinned artifacts" : "No artifacts yet"}
              body="Create a shared Markdown document for specs, design guidelines, or postmortems that Humans and Agents can evolve together."
              action={
                <Button size="sm" variant="primary" icon={<Plus />} onClick={() => setNewOpen(true)}>
                  New artifact
                </Button>
              }
            />
          )
        ) : filter === "trash" ? (
          <div>{filtered.map(renderRow)}</div>
        ) : (
          <div>
            {pinnedItems.length > 0 && (
              <div>
                <div className="px-4 md:px-6 h-8 border-b border-line/60 bg-subtle/30 flex items-center justify-between text-caption text-fg-3 font-medium">
                  <span className="flex items-center gap-1.5">
                    <Pin className="size-3 text-fg-4" />
                    Pinned
                  </span>
                  <span className="tabular text-fg-4">{pinnedItems.length}</span>
                </div>
                {pinnedItems.map(renderRow)}
              </div>
            )}
            {recentItems.length > 0 && (
              <div>
                <div className="px-4 md:px-6 h-8 border-b border-line/60 bg-subtle/30 flex items-center justify-between text-caption text-fg-3 font-medium">
                  <span className="flex items-center gap-1.5">
                    <FileText className="size-3 text-fg-4" />
                    Recent
                  </span>
                  <span className="tabular text-fg-4">{recentItems.length}</span>
                </div>
                {recentItems.map(renderRow)}
              </div>
            )}
          </div>
        )}
      </div>

      <NewArtifactModal
        open={newOpen}
        onClose={() => setNewOpen(false)}
        spaceSlug={spaceSlug}
        channels={channels}
        onCreated={(art) => {
          void qc.invalidateQueries({ queryKey: ["artifacts", spaceSlug] });
          void qc.invalidateQueries({ queryKey: ["bootstrap", spaceSlug] });
          onOpenDetail({ kind: "artifact", artifactID: art.id });
        }}
      />
    </section>
  );
}

export function NewArtifactModal({
  open,
  onClose,
  spaceSlug,
  channels,
  defaultChannelID = "",
  onCreated,
}: {
  open: boolean;
  onClose: () => void;
  spaceSlug: string;
  channels: { id: string; slug?: string }[];
  defaultChannelID?: string;
  onCreated: (a: Artifact) => void;
}) {
  const toast = useToast();
  const { busy, run } = useAction();
  const [title, setTitle] = useState("");
  const [channelID, setChannelID] = useState(defaultChannelID);
  const [summary, setSummary] = useState("");
  const [body, setBody] = useState("");
  const [pinned, setPinned] = useState(false);

  useEffect(() => {
    if (open) setChannelID(defaultChannelID);
  }, [open, defaultChannelID]);

  const channelOptions = useMemo<SelectOption[]>(
    () => [{ value: "", label: "Space-wide (all members)" }, ...channels.map((c) => ({ value: c.id, label: `#${c.slug}` }))],
    [channels],
  );

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!title.trim()) return;
    let created: Artifact | null = null;
    const ok = await run(async () => {
      const res = await api.createArtifact(spaceSlug, {
        title: title.trim(),
        summary: summary.trim() || undefined,
        body_markdown: body,
        channel_id: channelID || undefined,
        pinned,
      });
      created = res.artifact;
    });
    if (ok && created) {
      toast("Artifact created", "success");
      setTitle("");
      setSummary("");
      setBody("");
      setChannelID("");
      setPinned(false);
      onClose();
      onCreated(created);
    }
  }

  return (
    <Modal open={open} onClose={onClose} label="New artifact" title="New artifact" width={560}>
      <form onSubmit={(e) => void submit(e)} className="space-y-4">
        <Field label="Title">
          <input
            type="text"
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            placeholder="e.g. Sumi UI Guidelines"
            autoFocus
            required
            className="w-full h-9 px-3 rounded-control bg-panel border border-line-strong text-callout text-fg focus:outline-none focus:border-fg-3"
          />
        </Field>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <Field label="Scope">
            <Select value={channelID} onChange={setChannelID} options={channelOptions} />
          </Field>
          <Field label="Summary (optional)">
            <input
              type="text"
              value={summary}
              onChange={(e) => setSummary(e.target.value)}
              placeholder="One-line summary for cards & directory"
              className="w-full h-9 px-3 rounded-control bg-panel border border-line-strong text-callout text-fg focus:outline-none focus:border-fg-3"
            />
          </Field>
        </div>
        <Field label="Markdown">
          <TextArea
            value={body}
            onChange={(e) => setBody(e.target.value)}
            rows={8}
            placeholder="Write in Markdown..."
            className="font-mono text-footnote"
          />
        </Field>
        <label className="flex items-center gap-2 text-callout text-fg-2 cursor-pointer select-none">
          <input
            type="checkbox"
            checked={pinned}
            onChange={(e) => setPinned(e.target.checked)}
            className="rounded border-line-strong"
          />
          <span>Pin to Space directory (shown to Agents on new sessions)</span>
        </label>
        <div className="flex items-center justify-end gap-2 pt-2">
          <Button type="button" variant="secondary" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" variant="primary" loading={busy} disabled={!title.trim()}>
            Create artifact
          </Button>
        </div>
      </form>
    </Modal>
  );
}

export function ArtifactDetail({
  spaceSlug,
  artifactID,
  boot,
  mode = "pane",
  backLabel = "Artifacts",
  onBack,
  onClose,
  onExpand,
  onCollapse,
  onSelectTarget,
  onReviewAgentProposal,
}: {
  spaceSlug: string;
  artifactID: string;
  boot: BootstrapData;
  mode?: "pane" | "expanded";
  backLabel?: string;
  onBack?: () => void;
  onClose: () => void;
  onExpand?: (artifactID: string) => void;
  onCollapse?: () => void;
  onSelectTarget: (t: DetailTarget) => void;
  onReviewAgentProposal?: (proposal: AgentCreateProposal) => void;
}) {
  const qc = useQueryClient();
  const toast = useToast();
  const saveAct = useAction();
  const pinAct = useAction();
  const delAct = useAction();
  const restoreAct = useAction();
  const permDelAct = useAction();
  const shareAct = useAction();

  const [selectedVersion, setSelectedVersion] = useState<number | null>(null);
  const [diffFromVersion, setDiffFromVersion] = useState<number | null>(null);
  const [diffMode, setDiffMode] = useState(false);
  const [editing, setEditing] = useState(false);
  const [permDeleteOpen, setPermDeleteOpen] = useState(false);
  const [editTitle, setEditTitle] = useState("");
  const [editSummary, setEditSummary] = useState("");
  const [editBody, setEditBody] = useState("");
  const [editNote, setEditNote] = useState("");
  const [shareOpen, setShareOpen] = useState(false);
  const [shareTargetID, setShareTargetID] = useState("");
  const [shareIntro, setShareIntro] = useState("");
  const [pickerMsgID, setPickerMsgID] = useState<string | null>(null);
  const [quoteInsert, setQuoteInsert] = useState<{ text: string; nonce: number } | null>(null);
  const [replyFocusNonce, setReplyFocusNonce] = useState(0);
  const [pendingAnnotation, setPendingAnnotation] = useState<SelectionCapture | null>(null);
  const [commentFilter, setCommentFilter] = useState<"all" | "open" | "resolved">("all");
  const [activeAnnotationID, setActiveAnnotationID] = useState<string | null>(null);
  const [anchoredAnnotationIDs, setAnchoredAnnotationIDs] = useState<Set<string>>(() => new Set());
  const [partialEdit, setPartialEdit] = useState<{
    oldText: string;
    newText: string;
    note: string;
    replaceAll: boolean;
  } | null>(null);
  const partialEditAct = useAction();
  const resolveAct = useAction();
  const bodyContainerRef = useRef<HTMLDivElement | null>(null);
  const bodyContentRef = useRef<HTMLDivElement | null>(null);

  const artQ = useQuery({
    queryKey: ["artifact", spaceSlug, artifactID],
    queryFn: () => api.getArtifact(spaceSlug, artifactID).then((r) => r.artifact),
  });
  const revsQ = useQuery({
    queryKey: ["artifact-revisions", spaceSlug, artifactID],
    queryFn: () => api.listArtifactRevisions(spaceSlug, artifactID).then((r) => r.revisions),
    enabled: Boolean(artQ.data),
  });

  const art = artQ.data;
  const revisions = revsQ.data ?? [];
  const activeVersion = selectedVersion ?? art?.current_version ?? 1;
  const activeRev = useMemo(
    () => revisions.find((r) => r.version === activeVersion) ?? null,
    [revisions, activeVersion],
  );
  const prevRev = useMemo(() => {
    const targetFrom = diffFromVersion !== null && diffFromVersion < activeVersion ? diffFromVersion : activeVersion - 1;
    return revisions.find((r) => r.version === targetFrom) ?? revisions.find((r) => r.version === activeVersion - 1) ?? null;
  }, [revisions, activeVersion, diffFromVersion]);

  const convID = art?.conversation_id || "";
  const msgsQ = useQuery({
    queryKey: ["messages", spaceSlug, convID],
    queryFn: () => api.listMessages(spaceSlug, convID, true),
    enabled: Boolean(convID),
    refetchOnMount: "always",
  });

  useEffect(() => {
    setSelectedVersion(null);
    setDiffFromVersion(null);
    setDiffMode(false);
    setEditing(false);
    setPendingAnnotation(null);
    setPartialEdit(null);
    setActiveAnnotationID(null);
    setCommentFilter("all");
  }, [artifactID]);

  useEffect(() => {
    if (!convID || !msgsQ.data?.messages?.length) return;
    const last = msgsQ.data.messages[msgsQ.data.messages.length - 1];
    void api.markRead(spaceSlug, convID, last.seq).then(() => {
      void qc.invalidateQueries({ queryKey: ["inbox", spaceSlug] });
      void qc.invalidateQueries({ queryKey: ["bootstrap", spaceSlug] });
    });
  }, [convID, msgsQ.data, qc, spaceSlug]);

  const reaction = useReactionToggle(spaceSlug, convID || "artifact-empty");

  const canDelete = Boolean(
    art &&
      (art.creator_member_id === boot.current_member.id ||
        boot.current_member.access_level === "owner" ||
        boot.current_member.access_level === "admin"),
  );

  const shareableConvs = useMemo(
    () =>
      boot.conversations.filter((c) => {
        if (c.archived_at) return false;
        if (art?.channel_id) {
          const artCh = boot.conversations.find((x) => x.id === art.channel_id);
          if (artCh?.kind === "private") return c.id === artCh.id;
        }
        return c.kind === "public" || c.kind === "private" || c.kind === "dm";
      }),
    [boot.conversations, art?.channel_id],
  );

  function startEdit() {
    if (!art) return;
    setEditTitle(art.title);
    setEditSummary(art.summary);
    setEditBody(art.body_markdown ?? "");
    setEditNote("");
    setDiffMode(false);
    setEditing(true);
  }

  async function saveEdit(e: FormEvent) {
    e.preventDefault();
    if (!art || !editTitle.trim()) return;
    const ok = await saveAct.run(async () => {
      await api.updateArtifact(spaceSlug, art.id, {
        title: editTitle.trim(),
        summary: editSummary.trim(),
        body_markdown: editBody,
        change_note: editNote.trim(),
        expected_version: art.current_version,
      });
    });
    if (ok) {
      toast("Artifact saved", "success");
      setEditing(false);
      setSelectedVersion(null);
      void qc.invalidateQueries({ queryKey: ["artifact", spaceSlug, artifactID] });
      void qc.invalidateQueries({ queryKey: ["artifact-revisions", spaceSlug, artifactID] });
      void qc.invalidateQueries({ queryKey: ["artifacts", spaceSlug] });
      void qc.invalidateQueries({ queryKey: ["bootstrap", spaceSlug] });
    }
  }

  async function togglePin() {
    if (!art) return;
    const next = !art.pinned;
    const ok = await pinAct.run(() => api.updateArtifact(spaceSlug, art.id, { pinned: next }));
    if (ok) {
      toast(next ? "Pinned artifact" : "Unpinned artifact", "success");
      void qc.invalidateQueries({ queryKey: ["artifact", spaceSlug, artifactID] });
      void qc.invalidateQueries({ queryKey: ["artifacts", spaceSlug] });
      void qc.invalidateQueries({ queryKey: ["bootstrap", spaceSlug] });
    }
  }

  async function handleDelete() {
    if (!art) return;
    const ok = await delAct.run(() => api.deleteArtifact(spaceSlug, art.id));
    if (ok) {
      toast("Moved to Trash", "success");
      void qc.invalidateQueries({ queryKey: ["artifacts", spaceSlug] });
      void qc.invalidateQueries({ queryKey: ["bootstrap", spaceSlug] });
      onClose();
    }
  }

  async function handleRestore() {
    if (!art) return;
    let restoredSlug = art.slug;
    const ok = await restoreAct.run(async () => {
      const res = await api.restoreArtifact(spaceSlug, art.id);
      restoredSlug = res.artifact.slug;
    });
    if (ok) {
      toast(restoredSlug !== art.slug ? `Restored as ${restoredSlug}` : "Artifact restored", "success");
      void qc.invalidateQueries({ queryKey: ["artifact", spaceSlug, artifactID] });
      void qc.invalidateQueries({ queryKey: ["artifacts", spaceSlug] });
      void qc.invalidateQueries({ queryKey: ["bootstrap", spaceSlug] });
    }
  }

  async function handlePermanentDelete() {
    if (!art) return;
    const ok = await permDelAct.run(() => api.deleteArtifact(spaceSlug, art.id, { permanent: true }));
    if (ok) {
      setPermDeleteOpen(false);
      toast("Artifact deleted permanently", "success");
      void qc.invalidateQueries({ queryKey: ["artifacts", spaceSlug] });
      void qc.invalidateQueries({ queryKey: ["bootstrap", spaceSlug] });
      onClose();
    }
  }

  async function handleShare(e: FormEvent) {
    e.preventDefault();
    if (!art || !shareTargetID) return;
    const ok = await shareAct.run(() => api.shareArtifact(spaceSlug, art.id, shareTargetID, shareIntro.trim()));
    if (ok) {
      toast("Shared artifact card", "success");
      setShareOpen(false);
      setShareIntro("");
      void qc.invalidateQueries({ queryKey: ["messages", spaceSlug, shareTargetID] });
    }
  }

  async function handleSendComment(body: string, attachmentIDs: string[]) {
    if (!art) return;
    if (pendingAnnotation) {
      const res = await api.createArtifactAnnotation(spaceSlug, art.id, {
        quote: pendingAnnotation.text,
        prefix: pendingAnnotation.prefix,
        suffix: pendingAnnotation.suffix,
        body_markdown: body,
      });
      setPendingAnnotation(null);
      if (res.message) {
        const cid = res.message.conversation_id || art.conversation_id;
        if (cid) mergeMessageIntoCache(qc, spaceSlug, cid, res.message);
        setActiveAnnotationID(res.message.id);
      }
      void qc.invalidateQueries({ queryKey: ["artifact", spaceSlug, artifactID] });
      void qc.invalidateQueries({ queryKey: ["artifacts", spaceSlug] });
      void qc.invalidateQueries({ queryKey: ["bootstrap", spaceSlug] });
      return;
    }
    let cid = art.conversation_id;
    if (!cid) {
      const ensured = await api.ensureArtifactConversation(spaceSlug, art.id);
      cid = ensured.artifact.conversation_id;
      void qc.invalidateQueries({ queryKey: ["artifact", spaceSlug, artifactID] });
      void qc.invalidateQueries({ queryKey: ["artifacts", spaceSlug] });
      void qc.invalidateQueries({ queryKey: ["bootstrap", spaceSlug] });
    }
    if (!cid) return;
    const res = await api.sendMessage(spaceSlug, cid, body, undefined, attachmentIDs);
    if (res.message) {
      mergeMessageIntoCache(qc, spaceSlug, cid, res.message);
    }
    void qc.invalidateQueries({ queryKey: ["artifact", spaceSlug, artifactID] });
    void qc.invalidateQueries({ queryKey: ["artifacts", spaceSlug] });
    void qc.invalidateQueries({ queryKey: ["bootstrap", spaceSlug] });
  }

  async function handleToggleResolve(msg: Message, resolved: boolean) {
    if (!art) return;
    const ok = await resolveAct.run(async () => {
      const res = await api.resolveArtifactAnnotation(spaceSlug, art.id, msg.id, resolved);
      if (res.message && convID) {
        mergeMessageIntoCache(qc, spaceSlug, convID, res.message);
      }
    });
    if (ok) {
      toast(resolved ? "Annotation resolved" : "Annotation reopened", "success");
    }
  }

  async function handleSavePartialEdit(e: FormEvent) {
    e.preventDefault();
    if (!art || !partialEdit || !partialEdit.oldText) return;
    const ok = await partialEditAct.run(async () => {
      await api.updateArtifact(spaceSlug, art.id, {
        edits: [
          {
            old_text: partialEdit.oldText,
            new_text: partialEdit.newText,
            replace_all: partialEdit.replaceAll,
          },
        ],
        change_note: partialEdit.note.trim(),
        expected_version: art.current_version,
      });
    });
    if (ok) {
      toast(`Saved v${art.current_version + 1}`, "success");
      setPartialEdit(null);
      setSelectedVersion(null);
      void qc.invalidateQueries({ queryKey: ["artifact", spaceSlug, artifactID] });
      void qc.invalidateQueries({ queryKey: ["artifact-revisions", spaceSlug, artifactID] });
      void qc.invalidateQueries({ queryKey: ["artifacts", spaceSlug] });
      void qc.invalidateQueries({ queryKey: ["bootstrap", spaceSlug] });
    }
  }

  const versionMenu = art && (
    <Menu
      className="shrink-0"
      trigger={(_open, toggle) => (
        <button
          type="button"
          onClick={toggle}
          className="inline-flex items-center gap-1 h-6 px-2 rounded-control border border-line-strong bg-panel hover:bg-subtle text-caption font-mono text-fg-2 shrink-0 whitespace-nowrap"
        >
          v{activeVersion}
          <ChevronDown className="size-3 text-fg-4 shrink-0" />
        </button>
      )}
      align="left"
      width={260}
    >
      {(close) =>
        (revisions.length > 0
          ? revisions
          : [
              {
                version: art.current_version,
                created_at: art.updated_at,
                author_display_name: art.updated_by_display_name,
                change_note: "",
              } as ArtifactRevision,
            ]
        ).map((rev) => (
          <MenuItem
            key={rev.version}
            active={rev.version === activeVersion}
            onSelect={() => {
              setSelectedVersion(rev.version === art.current_version ? null : rev.version);
              if (rev.version <= 1) setDiffMode(false);
              close();
            }}
          >
            <span className="font-mono text-caption text-fg-2 w-7 shrink-0">v{rev.version}</span>
            <span className="min-w-0 truncate flex-1 text-left">
              {rev.change_note || rev.author_display_name || "Revision"}
            </span>
            <span className="tabular text-caption text-fg-4 shrink-0">{formatShortTime(rev.created_at)}</span>
          </MenuItem>
        ))
      }
    </Menu>
  );

  const isTrashed = Boolean(art?.deleted_at);
  const deleterName = art?.deleted_by_display_name || "someone";
  const editorID = art?.updated_by_member_id || art?.creator_member_id || "";
  const editorName = art?.updated_by_display_name || art?.creator_display_name || "?";
  const editorKind = art?.updated_by_kind || art?.creator_kind || "human";
  const editorMember = boot.members.find((m) => m.id === editorID);
  const displayTitle = activeRev?.title ?? art?.title ?? "";
  const displayBody = activeRev?.body_markdown ?? art?.body_markdown ?? "";
  const isLatestVersion = !art || activeVersion === art.current_version;
  const comments = useMemo(() => msgsQ.data?.messages ?? [], [msgsQ.data?.messages]);

  const annotationEntries = useMemo(() => {
    const out: Array<{ msg: Message; payload: ArtifactAnnotationPayload }> = [];
    for (const m of comments) {
      const payload = parseArtifactAnnotationPayload(m.payload_json);
      if (m.action_kind === "artifact_annotation" && payload) {
        out.push({ msg: m, payload });
      }
    }
    return out;
  }, [comments]);

  const openAnnotationCount = useMemo(
    () => annotationEntries.filter((x) => !x.payload.resolved).length,
    [annotationEntries],
  );
  const resolvedAnnotationCount = annotationEntries.length - openAnnotationCount;

  const openHighlights = useMemo(
    () =>
      annotationEntries
        .filter((x) => !x.payload.resolved)
        .map((x) => ({
          id: x.msg.id,
          quote: x.payload.quote,
          prefix: x.payload.prefix,
          suffix: x.payload.suffix,
        })),
    [annotationEntries],
  );

  const visibleComments = useMemo(() => {
    if (commentFilter === "all") return comments;
    return comments.filter((m) => {
      if (m.action_kind !== "artifact_annotation") return false;
      const p = parseArtifactAnnotationPayload(m.payload_json);
      if (!p) return false;
      return commentFilter === "open" ? !p.resolved : Boolean(p.resolved);
    });
  }, [comments, commentFilter]);

  useLayoutEffect(() => {
    const root = bodyContentRef.current;
    const next =
      !root || editing || diffMode || !displayBody.trim()
        ? new Set<string>()
        : applyArtifactHighlights(root, openHighlights, activeAnnotationID);
    setAnchoredAnnotationIDs((prev) => {
      if (prev.size === next.size) {
        let same = true;
        for (const id of next) {
          if (!prev.has(id)) {
            same = false;
            break;
          }
        }
        if (same) return prev;
      }
      return next;
    });
    if (!root || editing || diffMode || !displayBody.trim()) return;
    return () => {
      unwrapArtifactMarks(root);
    };
  }, [displayBody, editing, diffMode, openHighlights, activeAnnotationID]);

  function focusAnnotationCard(messageID: string) {
    setActiveAnnotationID(messageID);
    if (commentFilter === "resolved") setCommentFilter("all");
    requestAnimationFrame(() => {
      const el = document.querySelector<HTMLElement>(`[data-annotation-card="${messageID}"]`);
      el?.scrollIntoView?.({ behavior: "smooth", block: "nearest" });
    });
  }

  function focusAnnotationMark(messageID: string) {
    setActiveAnnotationID(messageID);
    requestAnimationFrame(() => {
      const mark = bodyContentRef.current?.querySelector<HTMLElement>(`mark[data-artifact-annotation="${messageID}"]`);
      mark?.scrollIntoView?.({ behavior: "smooth", block: "center" });
    });
  }

  const partialMatchCount = useMemo(() => {
    if (!partialEdit?.oldText || !art?.body_markdown) return 0;
    return countOccurrences(art.body_markdown, partialEdit.oldText);
  }, [partialEdit?.oldText, art?.body_markdown]);

  const header =
    mode === "expanded" ? (
      <header className="h-[52px] px-4 md:px-6 border-b border-line flex items-center justify-between gap-3 shrink-0 bg-panel titlebar-drag">
        <div className="flex items-center gap-2.5 min-w-0 flex-1">
          <button
            type="button"
            onClick={onCollapse ?? onClose}
            className="inline-flex items-center gap-1.5 text-callout text-fg-3 hover:text-fg shrink-0 whitespace-nowrap"
          >
            <ArrowLeft className="size-3.5 shrink-0" />
            {backLabel}
          </button>
          <span className="w-px h-4 bg-line shrink-0" />
          <FileText className="size-4 text-fg-3 shrink-0" />
          <span className="text-subhead font-semibold text-fg min-w-0 truncate" title={art?.title ?? undefined}>
            {art?.title ?? "Artifact"}
          </span>
          {versionMenu}
        </div>
        <div className="flex items-center gap-1.5 shrink-0">
          {art && (
            <>
              <Button
                size="sm"
                variant={diffMode ? "primary" : "secondary"}
                icon={<Diff />}
                disabled={!prevRev}
                onClick={() => {
                  setEditing(false);
                  setDiffMode((v) => !v);
                }}
              >
                Diff
              </Button>
              {!isTrashed && (
                <>
                  <Button size="sm" variant="secondary" icon={<Pin />} loading={pinAct.busy} onClick={() => void togglePin()}>
                    {art.pinned ? "Pinned" : "Pin"}
                  </Button>
                  <Button
                    size="sm"
                    variant={editing ? "primary" : "secondary"}
                    icon={<Pencil />}
                    onClick={() => (editing ? setEditing(false) : startEdit())}
                  >
                    Edit
                  </Button>
                </>
              )}
              <IconButton label="Collapse to side panel" onClick={onCollapse ?? onClose}>
                <Minimize2 />
              </IconButton>
            </>
          )}
        </div>
      </header>
    ) : (
      <PaneHeader
        onClose={onClose}
        actions={
          art && (
            <>
              <IconButton
                label="Compare diff"
                active={diffMode}
                disabled={!prevRev}
                onClick={() => {
                  setEditing(false);
                  setDiffMode((v) => !v);
                }}
              >
                <Diff />
              </IconButton>
              {!isTrashed && (
                <>
                  <IconButton label={art.pinned ? "Unpin artifact" : "Pin artifact"} active={art.pinned} onClick={() => void togglePin()}>
                    <Pin />
                  </IconButton>
                  <IconButton label="Edit artifact" active={editing} onClick={() => (editing ? setEditing(false) : startEdit())}>
                    <Pencil />
                  </IconButton>
                </>
              )}
              {onExpand && (
                <IconButton label="Expand to main view" onClick={() => onExpand(art.id)}>
                  <Maximize2 />
                </IconButton>
              )}
            </>
          )
        }
      >
        {onBack && (
          <IconButton label="Back to channel artifacts" onClick={onBack}>
            <ArrowLeft />
          </IconButton>
        )}
        <FileText className="size-4 text-fg-3 shrink-0" />
        <span className="font-semibold text-fg shrink-0">Artifact</span>
        {versionMenu}
      </PaneHeader>
    );

  return (
    <div className="flex flex-col h-full min-h-0 bg-panel">
      {header}

      {artQ.isLoading && !art ? (
        <DetailSkeleton />
      ) : artQ.isError || !art ? (
        <ErrorState
          title="Couldn't load artifact"
          message={artQ.error instanceof Error ? artQ.error.message : "Artifact not found."}
          onRetry={() => void artQ.refetch()}
        />
      ) : (
        <>
          <div className="flex-1 overflow-y-auto scroll-thin">
            <div className={mode === "expanded" ? "max-w-[740px] mx-auto px-6 py-6" : "px-4 py-4"}>
              {editing ? (
                <form onSubmit={(e) => void saveEdit(e)} className="space-y-3">
                  <Field label="Title">
                    <input
                      type="text"
                      value={editTitle}
                      onChange={(e) => setEditTitle(e.target.value)}
                      required
                      className="w-full h-9 px-3 rounded-control bg-panel border border-line-strong text-callout text-fg focus:outline-none focus:border-fg-3"
                    />
                  </Field>
                  <Field label="Summary">
                    <input
                      type="text"
                      value={editSummary}
                      onChange={(e) => setEditSummary(e.target.value)}
                      placeholder="Short one-line summary"
                      className="w-full h-8 px-3 rounded-control bg-panel border border-line-strong text-footnote text-fg focus:outline-none focus:border-fg-3"
                    />
                  </Field>
                  <Field label="Markdown">
                    <TextArea
                      value={editBody}
                      onChange={(e) => setEditBody(e.target.value)}
                      rows={mode === "expanded" ? 18 : 12}
                      className="font-mono text-footnote"
                    />
                  </Field>
                  <Field label="Change note (optional)">
                    <input
                      type="text"
                      value={editNote}
                      onChange={(e) => setEditNote(e.target.value)}
                      placeholder="What changed in this revision?"
                      className="w-full h-8 px-3 rounded-control bg-panel border border-line-strong text-footnote text-fg focus:outline-none focus:border-fg-3"
                    />
                  </Field>
                  <div className="flex items-center justify-between gap-2 pt-1">
                    {canDelete ? (
                      <Button type="button" size="sm" variant="danger" icon={<Trash2 />} loading={delAct.busy} onClick={() => void handleDelete()}>
                        Move to Trash
                      </Button>
                    ) : (
                      <span />
                    )}
                    <div className="flex items-center gap-2">
                      <Button type="button" size="sm" variant="secondary" onClick={() => setEditing(false)}>
                        Cancel
                      </Button>
                      <Button type="submit" size="sm" variant="primary" loading={saveAct.busy} disabled={!editTitle.trim()}>
                        Save v{art.current_version + 1}
                      </Button>
                    </div>
                  </div>
                </form>
              ) : (
                <>
                  {isTrashed && art.deleted_at && (
                    <div className="mb-4 px-3.5 py-2.5 rounded-control border border-line-strong bg-subtle/60 flex flex-wrap items-center justify-between gap-2.5">
                      <div className="flex items-start gap-2 min-w-0">
                        <Trash2 className="size-4 text-fg-3 shrink-0 mt-0.5" />
                        <div className="min-w-0">
                          <div className="text-footnote font-medium text-fg">
                            In Trash · Deleted by {deleterName} {formatShortTime(art.deleted_at)}
                          </div>
                          <div className="text-caption text-fg-3">
                            Read-only preview. Restore to edit or comment.
                          </div>
                        </div>
                      </div>
                      {canDelete && (
                        <div className="flex items-center gap-1.5 shrink-0">
                          <Button
                            size="sm"
                            variant="primary"
                            icon={<RotateCcw />}
                            loading={restoreAct.busy}
                            onClick={() => void handleRestore()}
                          >
                            Restore
                          </Button>
                          <Button
                            size="sm"
                            variant="danger"
                            icon={<Trash2 />}
                            onClick={() => setPermDeleteOpen(true)}
                          >
                            Delete permanently
                          </Button>
                        </div>
                      )}
                    </div>
                  )}
                  <div className="pb-3.5 border-b border-line">
                    <h2 className={mode === "expanded" ? "text-title font-semibold text-fg leading-snug" : "text-subhead font-semibold text-fg leading-snug"}>
                      {displayTitle}
                    </h2>
                    <div className="mt-2 flex flex-wrap items-center gap-x-2 gap-y-1 text-caption text-fg-3">
                      {art.channel_slug ? (
                        <span className="inline-flex items-center gap-0.5 font-mono text-fg-2">
                          <Hash className="size-3 text-fg-4" />
                          {art.channel_slug}
                        </span>
                      ) : (
                        <span className="font-mono text-fg-3">Space</span>
                      )}
                      {art.pinned && (
                        <>
                          <span className="text-fg-4">·</span>
                          <span className="px-1.5 py-0.5 rounded-chip border border-line-strong bg-subtle text-fg-2 font-medium">
                            Pinned
                          </span>
                        </>
                      )}
                      <span className="text-fg-4">·</span>
                      <span className="inline-flex items-center gap-1.5">
                        <MemberAvatar
                          id={editorID}
                          name={editorName}
                          kind={editorKind}
                          size="xs"
                          state={editorMember?.agent?.runtime_state}
                        />
                        <span>
                          {editorName} updated {formatShortTime(art.updated_at)}
                        </span>
                      </span>
                      <span className="flex-1" />
                      {!isTrashed && (
                        <button
                          type="button"
                          onClick={() => {
                            setShareTargetID(art.channel_id || shareableConvs[0]?.id || "");
                            setShareOpen(true);
                          }}
                          className="inline-flex items-center gap-1 text-caption text-fg-3 hover:text-fg"
                          title="Share card to a channel"
                        >
                          <Send className="size-3" />
                          Share
                        </button>
                      )}
                    </div>
                  </div>

                  <div
                    className="py-4 relative"
                    ref={bodyContainerRef}
                    onClick={(e) => {
                      const mark = (e.target as HTMLElement | null)?.closest<HTMLElement>("mark[data-artifact-annotation]");
                      const id = mark?.dataset.artifactAnnotation;
                      if (id) {
                        e.stopPropagation();
                        focusAnnotationCard(id);
                      }
                    }}
                  >
                    {diffMode && prevRev && activeRev ? (
                      <ArtifactDiffView
                        revisions={revisions}
                        fromRev={prevRev}
                        toRev={activeRev}
                        onChangeFromVersion={setDiffFromVersion}
                        allowSplit={mode === "expanded"}
                      />
                    ) : displayBody.trim() ? (
                      <div
                        ref={bodyContentRef}
                        key={`${art.id}:v${activeVersion}:${displayBody.length}`}
                        data-quote-source="true"
                        className="text-[length:var(--msg-font-size)] leading-[var(--msg-line-height)] text-fg md"
                      >
                        <MessageBody
                          body={displayBody}
                          members={boot.members}
                          tasks={boot.tasks}
                          boot={boot}
                          selfID={boot.current_member.id}
                          preserveLineBreaks={false}
                          onSelectMember={(member) => onSelectTarget(memberDetailTarget(member))}
                          onSelectTask={(tk) => onSelectTarget({ kind: "task", taskID: tk.id })}
                          onSelectArtifact={(idOrSlug) => onSelectTarget({ kind: "artifact", artifactID: idOrSlug })}
                        />
                        {!isTrashed && (
                          <SelectionQuotePopover
                            containerRef={bodyContainerRef}
                            onAnnotate={(cap) => {
                              setPendingAnnotation(cap);
                              setReplyFocusNonce((n) => n + 1);
                            }}
                            onEdit={
                              isLatestVersion
                                ? (cap) => {
                                    setPartialEdit({
                                      oldText: cap.text,
                                      newText: cap.text,
                                      note: "",
                                      replaceAll: false,
                                    });
                                  }
                                : undefined
                            }
                            onQuote={(selectedText) => {
                              const quoted = formatQuoteMarkdown(selectedText);
                              if (quoted) setQuoteInsert({ text: quoted, nonce: Date.now() });
                            }}
                          />
                        )}
                      </div>
                    ) : (
                      <p className="text-footnote text-fg-4 italic">Empty document. Click Edit to start writing.</p>
                    )}
                  </div>
                </>
              )}

              {/* Comments stream reusing Sumi's standard Conversation primitive */}
              <div className="mt-2 pt-3 border-t border-line">
                <div className="flex items-center justify-between gap-2 mb-3">
                  <div className="flex items-center gap-1.5 text-caption font-medium text-fg-3">
                    <MessageSquare className="size-3.5 text-fg-4" />
                    <span>Comments</span>
                    <span className="tabular text-fg-4">{comments.length}</span>
                  </div>
                  {annotationEntries.length > 0 && (
                    <div className="inline-flex items-center gap-1 text-caption">
                      {(
                        [
                          { id: "all", label: `All ${comments.length}` },
                          { id: "open", label: `Open ${openAnnotationCount}` },
                          { id: "resolved", label: `Resolved ${resolvedAnnotationCount}` },
                        ] as const
                      ).map((tab) => (
                        <button
                          key={tab.id}
                          type="button"
                          onClick={() => setCommentFilter(tab.id)}
                          className={`px-2 py-0.5 rounded-chip transition-colors ${
                            commentFilter === tab.id
                              ? "bg-subtle text-fg font-medium border border-line-strong"
                              : "text-fg-3 hover:text-fg hover:bg-hover/60 border border-transparent"
                          }`}
                        >
                          {tab.label}
                        </button>
                      ))}
                    </div>
                  )}
                </div>
                {visibleComments.length === 0 ? (
                  <p className="text-footnote text-fg-4 pb-2">
                    {comments.length === 0
                      ? "No comments yet. Select any passage above to annotate, edit, or quote it."
                      : `No ${commentFilter} annotations.`}
                  </p>
                ) : (
                  <div className="space-y-3 pb-2">
                    {visibleComments.map((m) => {
                      const ann = m.action_kind === "artifact_annotation" ? parseArtifactAnnotationPayload(m.payload_json) : null;
                      if (!ann) {
                        return (
                          <CompactMessage
                            key={m.id}
                            m={m}
                            spaceSlug={spaceSlug}
                            boot={boot}
                            onSelectTarget={onSelectTarget}
                            onReviewAgentProposal={onReviewAgentProposal}
                            pickerOpen={pickerMsgID === m.id}
                            onPickerOpenChange={(open) => setPickerMsgID(open ? m.id : null)}
                            onToggleReaction={reaction.toggle}
                          />
                        );
                      }
                      const isActive = activeAnnotationID === m.id;
                      const isAnchored = !ann.resolved && anchoredAnnotationIDs.has(m.id);
                      const isOutdated = !ann.resolved && isLatestVersion && !diffMode && !editing && !isAnchored;
                      return (
                        <div
                          key={m.id}
                          data-annotation-card={m.id}
                          className={`rounded-container border px-3 py-2.5 transition-colors ${
                            isActive
                              ? "border-accent/60 bg-accent-soft/40"
                              : ann.resolved
                                ? "border-line bg-subtle/25 opacity-75"
                                : "border-line bg-subtle/40"
                          }`}
                        >
                          <div className="flex items-start justify-between gap-2 pb-2 mb-2 border-b border-line/70">
                            <button
                              type="button"
                              onClick={() => {
                                if (isAnchored) focusAnnotationMark(m.id);
                                else setActiveAnnotationID(m.id);
                              }}
                              className={`min-w-0 flex-1 text-left border-l-2 pl-2 text-footnote leading-snug line-clamp-2 ${
                                ann.resolved
                                  ? "border-line-strong text-fg-3 line-through"
                                  : "border-accent text-fg-2 hover:text-fg"
                              }`}
                              title={isAnchored ? "Jump to highlighted passage" : ann.quote}
                            >
                              {ann.quote}
                            </button>
                            <div className="flex items-center gap-1.5 shrink-0">
                              <span className="font-mono text-label text-fg-4">v{ann.version}</span>
                              {isOutdated && (
                                <span className="text-label font-mono text-fg-3 px-1 py-0.5 rounded-chip border border-line bg-panel">
                                  Outdated
                                </span>
                              )}
                              {!isTrashed && (
                                <button
                                  type="button"
                                  disabled={resolveAct.busy}
                                  onClick={() => void handleToggleResolve(m, !ann.resolved)}
                                  className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-chip border border-line-strong bg-panel hover:bg-hover text-label text-fg-2 hover:text-fg transition-colors"
                                  title={ann.resolved ? "Reopen annotation" : "Mark resolved"}
                                >
                                  {ann.resolved ? (
                                    <>
                                      <RotateCcw className="size-3" />
                                      <span>Reopen</span>
                                    </>
                                  ) : (
                                    <>
                                      <Check className="size-3" />
                                      <span>Resolve</span>
                                    </>
                                  )}
                                </button>
                              )}
                            </div>
                          </div>
                          <CompactMessage
                            m={m}
                            spaceSlug={spaceSlug}
                            boot={boot}
                            onSelectTarget={onSelectTarget}
                            onReviewAgentProposal={onReviewAgentProposal}
                            pickerOpen={pickerMsgID === m.id}
                            onPickerOpenChange={(open) => setPickerMsgID(open ? m.id : null)}
                            onToggleReaction={reaction.toggle}
                          />
                          {ann.resolved && ann.resolved_by_name && (
                            <div className="mt-1.5 pl-8 text-caption text-fg-4">
                              Resolved by {ann.resolved_by_name}
                              {ann.resolved_at ? ` · ${formatShortTime(ann.resolved_at)}` : ""}
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            </div>
          </div>

          {!isTrashed && (
            <div className={mode === "expanded" ? "border-t border-line bg-panel" : ""}>
              <div className={mode === "expanded" ? "max-w-[740px] mx-auto" : ""}>
                {pendingAnnotation && (
                  <div className="mx-3 mt-2 px-2.5 py-1.5 rounded-control border border-line-strong bg-subtle/60 flex items-start gap-2">
                    <MessageSquare className="size-3.5 text-accent-text shrink-0 mt-0.5" />
                    <div className="min-w-0 flex-1">
                      <div className="text-label font-medium text-fg-3">Annotating passage</div>
                      <div className="text-footnote text-fg-2 line-clamp-2 border-l-2 border-accent pl-2 mt-0.5">
                        {pendingAnnotation.text}
                      </div>
                    </div>
                    <button
                      type="button"
                      aria-label="Cancel annotation"
                      onClick={() => setPendingAnnotation(null)}
                      className="size-5 rounded-chip text-fg-3 hover:text-fg hover:bg-hover flex items-center justify-center shrink-0"
                    >
                      <X className="size-3.5" />
                    </button>
                  </div>
                )}
                <ReplyBox
                  spaceSlug={spaceSlug}
                  draftKey={`artifact:${art.id}`}
                  placeholder={pendingAnnotation ? "Add inline annotation (supports @mentions)..." : "Comment on this artifact..."}
                  members={boot.members}
                  selfID={boot.current_member.id}
                  quoteInsert={quoteInsert}
                  focusNonce={replyFocusNonce}
                  onSend={handleSendComment}
                />
              </div>
            </div>
          )}
        </>
      )}

      <Modal
        open={Boolean(partialEdit)}
        onClose={() => setPartialEdit(null)}
        label="Edit selection"
        title="Edit selection"
        width={520}
      >
        {partialEdit && art && (
          <form onSubmit={(e) => void handleSavePartialEdit(e)} className="space-y-3.5">
            <Field label="Find in Markdown">
              <TextArea
                value={partialEdit.oldText}
                onChange={(e) => setPartialEdit({ ...partialEdit, oldText: e.target.value })}
                rows={3}
                className="font-mono text-footnote"
              />
              <div className="mt-1 flex items-center justify-between gap-2 text-caption">
                {partialMatchCount === 1 ? (
                  <span className="text-ok">1 exact match in v{art.current_version}</span>
                ) : partialMatchCount > 1 ? (
                  <label className="inline-flex items-center gap-1.5 text-fg-2 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={partialEdit.replaceAll}
                      onChange={(e) => setPartialEdit({ ...partialEdit, replaceAll: e.target.checked })}
                      className="rounded border-line-strong"
                    />
                    <span>Matched {partialMatchCount} times — replace all</span>
                  </label>
                ) : (
                  <span className="text-danger">
                    Not found verbatim (selection may span Markdown syntax)
                  </span>
                )}
                {partialMatchCount === 0 && (
                  <button
                    type="button"
                    onClick={() => {
                      setPartialEdit(null);
                      startEdit();
                    }}
                    className="text-accent hover:underline underline-offset-2 shrink-0"
                  >
                    Full editor
                  </button>
                )}
              </div>
            </Field>
            <Field label="Replace with">
              <TextArea
                value={partialEdit.newText}
                onChange={(e) => setPartialEdit({ ...partialEdit, newText: e.target.value })}
                rows={4}
                className="font-mono text-footnote"
                autoFocus
              />
            </Field>
            <Field label="Change note (optional)">
              <input
                type="text"
                value={partialEdit.note}
                onChange={(e) => setPartialEdit({ ...partialEdit, note: e.target.value })}
                placeholder="What changed?"
                className="w-full h-8 px-2.5 rounded-control border border-line-strong bg-panel text-footnote text-fg placeholder:text-fg-4 focus:outline-none focus:border-accent"
              />
            </Field>
            <div className="flex items-center justify-end gap-2">
              <Button type="button" variant="secondary" onClick={() => setPartialEdit(null)}>
                Cancel
              </Button>
              <Button
                type="submit"
                variant="primary"
                loading={partialEditAct.busy}
                disabled={
                  !partialEdit.oldText ||
                  partialMatchCount === 0 ||
                  (partialMatchCount > 1 && !partialEdit.replaceAll) ||
                  partialEdit.oldText === partialEdit.newText
                }
              >
                Save v{art.current_version + 1}
              </Button>
            </div>
          </form>
        )}
      </Modal>

      <Modal
        open={permDeleteOpen}
        onClose={() => setPermDeleteOpen(false)}
        label="Delete artifact permanently"
        title="Delete artifact permanently"
        width={420}
      >
        {art && (
          <div className="space-y-4">
            <p className="text-callout text-fg-2 leading-relaxed">
              This will permanently remove <span className="font-medium text-fg">{art.title}</span>, all{" "}
              {art.current_version} revision{art.current_version === 1 ? "" : "s"}, and its comments. This action cannot be
              undone.
            </p>
            <div className="flex items-center justify-end gap-2">
              <Button type="button" variant="secondary" onClick={() => setPermDeleteOpen(false)}>
                Cancel
              </Button>
              <Button
                type="button"
                variant="danger"
                icon={<Trash2 />}
                loading={permDelAct.busy}
                onClick={() => void handlePermanentDelete()}
              >
                Delete permanently
              </Button>
            </div>
          </div>
        )}
      </Modal>

      <Modal open={shareOpen} onClose={() => setShareOpen(false)} label="Share artifact card" title="Share artifact card" width={420}>
        <form onSubmit={(e) => void handleShare(e)} className="space-y-4">
          <Field label="Conversation">
            <Select
              value={shareTargetID}
              onChange={setShareTargetID}
              options={shareableConvs.map((c) => ({
                value: c.id,
                label: c.kind === "dm" ? `@${c.peer_display_name ?? "DM"}` : `#${c.slug}`,
              }))}
            />
          </Field>
          <Field label="Note (optional)">
            <TextArea
              value={shareIntro}
              onChange={(e) => setShareIntro(e.target.value)}
              rows={3}
              placeholder="Add context or @mention teammates..."
            />
          </Field>
          <div className="flex items-center justify-end gap-2">
            <Button type="button" variant="secondary" onClick={() => setShareOpen(false)}>
              Cancel
            </Button>
            <Button type="submit" variant="primary" loading={shareAct.busy} disabled={!shareTargetID}>
              Share
            </Button>
          </div>
        </form>
      </Modal>
    </div>
  );
}
