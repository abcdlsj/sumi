import { ChevronRight, CircleDot, FileText } from "lucide-react";
import type { Message, MessageRef, Task } from "../api";
import { TaskStatusIcon, taskStatusLabel } from "./ui";

export function MessageRefs({
  refs,
  onOpenMessage,
  onOpenArtifact,
}: {
  refs?: MessageRef[];
  onOpenMessage?: (ref: MessageRef) => void;
  onOpenArtifact?: (artifactID: string) => void;
}) {
  if (!refs?.length) return null;
  const quotes = refs.filter((ref) => ref.kind === "message");
  const artifacts = refs.filter((ref) => ref.kind === "artifact");
  if (!quotes.length && !artifacts.length) return null;
  return (
    <div data-message-refs="true" className="my-0.5 flex flex-col items-start gap-1">
      {quotes.map((ref) => (
        <RefRow key={ref.id} refItem={ref} onOpen={onOpenMessage && (() => onOpenMessage(ref))} />
      ))}
      {artifacts.length > 0 && (
        <div className="mb-1.5 w-full max-w-[580px] rounded-container border border-line/70 bg-card shadow-card divide-y divide-line/60 overflow-hidden">
          {artifacts.map((ref) => (
            <RefRow key={ref.id} refItem={ref} onOpen={onOpenArtifact && (() => onOpenArtifact(ref.id))} />
          ))}
        </div>
      )}
    </div>
  );
}

function RefRow({ refItem: ref, onOpen }: { refItem: MessageRef; onOpen?: () => void }) {
  const isMessage = ref.kind === "message";
  const base = "group/ref min-w-0 flex items-center gap-2 text-left text-footnote transition-colors";
  const style = isMessage
    ? "max-w-full min-h-[24px] before:h-4 before:w-0.5 before:shrink-0 before:rounded-full before:bg-line-strong text-fg-3 enabled:hover:text-fg-2 enabled:hover:before:bg-accent"
    : "w-full min-h-[32px] px-3 py-1.5 enabled:hover:bg-hover enabled:active:bg-press";
  const content = ref.missing ? (
    <span className="truncate text-fg-4">{isMessage ? "Message" : "Artifact"} no longer available</span>
  ) : isMessage ? (
    <>
      <span className="max-w-[132px] shrink-0 truncate font-medium text-fg-2">{ref.author_display_name}</span>
      <span className="truncate">{ref.excerpt}</span>
    </>
  ) : (
    <>
      <FileText className="size-3.5 text-fg-3 shrink-0" />
      <span className="min-w-0 flex-1 truncate font-medium text-fg">{ref.title}</span>
      {ref.version ? <span className="shrink-0 font-mono text-caption text-fg-4">v{ref.version}</span> : null}
      {onOpen && <ChevronRight className="size-3.5 text-fg-4 shrink-0 -mr-1 opacity-0 group-hover/ref:opacity-100 transition-opacity" />}
    </>
  );
  if (ref.missing || !onOpen) {
    return <div data-ref-kind={ref.kind} className={`${base} ${style}`}>{content}</div>;
  }
  return (
    <button type="button" data-ref-kind={ref.kind} onClick={onOpen} className={`${base} ${style}`}>
      {content}
    </button>
  );
}

export function MessageTaskLinks({
  message,
  onOpenTask,
}: {
  message: Pick<Message, "refs" | "attached_tasks">;
  onOpenTask: (taskID: string) => void;
}) {
  const { refs, attached_tasks: created } = message;
  const mentions = refs?.filter((ref) => ref.kind === "task" && !created?.some((task) => task.id === ref.id));
  if (!created?.length && !mentions?.length) return null;
  return (
    <div className="mt-0.5 flex flex-wrap items-center gap-x-3 gap-y-1">
      {created?.map((task) => <TaskLink key={task.id} task={task} onOpen={onOpenTask} />)}
      {mentions?.map((ref) => <TaskLink key={ref.id} task={ref} onOpen={onOpenTask} />)}
    </div>
  );
}

function TaskLink({ task, onOpen }: { task: Task | MessageRef; onOpen: (id: string) => void }) {
  const mentioned = "kind" in task;
  if (mentioned && task.missing) {
    return <span data-ref-kind="task" className="text-caption text-fg-4">Task no longer available</span>;
  }
  const label = [
    `Task #${task.number}`,
    task.title,
    task.status && taskStatusLabel(task.status),
    !mentioned && (task.assignee_display_name || "Unassigned"),
  ].filter(Boolean).join(" · ");
  return (
    <button
      type="button"
      data-ref-kind="task"
      title={label}
      aria-label={label}
      onClick={() => onOpen(task.id)}
      className="inline-flex items-center min-w-0 max-w-full min-h-8 md:min-h-[24px] gap-1.5 text-fg-2 hover:text-fg hover:underline underline-offset-2 transition-colors"
    >
      {task.status ? <TaskStatusIcon status={task.status} size={14} /> : <CircleDot className="size-3.5 shrink-0" />}
      <span className="shrink-0 font-mono text-caption">#{task.number}</span>
      {!mentioned && <span className="truncate text-footnote">{task.title}</span>}
    </button>
  );
}
