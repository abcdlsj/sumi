import { ChevronRight, CircleDot, FileText } from "lucide-react";
import type { MessageRef } from "../api";
import { MemberAvatar } from "./Avatar";

/**
 * References a message points at (earlier messages, tasks, artifacts), shown above its body
 * so the body stays plain text. Each row opens its target; missing targets stay as a muted row.
 */
export function MessageRefs({
  refs,
  onOpenMessage,
  onOpenTask,
  onOpenArtifact,
}: {
  refs?: MessageRef[];
  onOpenMessage?: (ref: MessageRef) => void;
  onOpenTask?: (taskID: string) => void;
  onOpenArtifact?: (artifactID: string) => void;
}) {
  if (!refs || refs.length === 0) return null;
  return (
    <div
      data-message-refs="true"
      className="mb-2 w-full max-w-[580px] rounded-container border border-line/70 bg-card shadow-card divide-y divide-line/60 overflow-hidden"
    >
      {refs.map((ref) => (
        <RefRow
          key={`${ref.kind}:${ref.id}`}
          refItem={ref}
          onOpen={
            ref.missing
              ? undefined
              : ref.kind === "message"
                ? onOpenMessage && (() => onOpenMessage(ref))
                : ref.kind === "task"
                  ? onOpenTask && (() => onOpenTask(ref.id))
                  : onOpenArtifact && (() => onOpenArtifact(ref.id))
          }
        />
      ))}
    </div>
  );
}

function RefRow({ refItem: ref, onOpen }: { refItem: MessageRef; onOpen?: () => void }) {
  const base = "group/ref w-full min-w-0 text-left px-3 py-1.5 flex items-center gap-2 min-h-[32px] transition-colors";
  const content = <RefContent refItem={ref} />;
  if (!onOpen) {
    return (
      <div data-ref-kind={ref.kind} className={`${base} ${ref.missing ? "opacity-60" : ""}`}>
        {content}
      </div>
    );
  }
  return (
    <button type="button" data-ref-kind={ref.kind} onClick={onOpen} className={`${base} hover:bg-hover active:bg-press cursor-pointer`}>
      {content}
      <ChevronRight className="size-3.5 text-fg-4 shrink-0 -mr-1 opacity-0 group-hover/ref:opacity-100 transition-opacity" />
    </button>
  );
}

function RefContent({ refItem: ref }: { refItem: MessageRef }) {
  if (ref.missing) {
    const label = ref.kind === "message" ? "Message" : ref.kind === "task" ? "Task" : "Artifact";
    return <span className="text-footnote text-fg-4 truncate">{label} no longer available</span>;
  }
  if (ref.kind === "message") {
    return (
      <>
        <MemberAvatar id={ref.author_member_id ?? ref.id} name={ref.author_display_name ?? "?"} kind={ref.author_kind ?? "human"} size="xs" />
        <span className="shrink-0 max-w-[132px] truncate text-footnote font-semibold text-fg">{ref.author_display_name}</span>
        <span className="min-w-0 flex-1 truncate text-footnote text-fg-2">{ref.excerpt}</span>
      </>
    );
  }
  if (ref.kind === "task") {
    return (
      <>
        <CircleDot className="size-3.5 text-fg-3 shrink-0" />
        <span className="shrink-0 font-mono text-caption text-fg-3">#{ref.number}</span>
        <span className="min-w-0 flex-1 truncate text-footnote font-medium text-fg">{ref.title}</span>
        {ref.status && <span className="shrink-0 font-mono text-caption text-fg-4">{ref.status.replace("_", " ")}</span>}
      </>
    );
  }
  return (
    <>
      <FileText className="size-3.5 text-fg-3 shrink-0" />
      <span className="min-w-0 flex-1 truncate text-footnote font-medium text-fg">{ref.title}</span>
      {ref.version ? <span className="shrink-0 font-mono text-caption text-fg-4">v{ref.version}</span> : null}
    </>
  );
}
