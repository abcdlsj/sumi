import { ChevronRight, FileText, X } from "lucide-react";
import type { Message, MessageRef, Task } from "../api";
import { MemberAvatar } from "./Avatar";
import { taskStatusLabel } from "./ui";

export function MessageQuote({ quote, onOpen, onRemove }: {
  quote: MessageRef;
  onOpen?: (quote: MessageRef) => void;
  onRemove?: () => void;
}) {
  const content = quote.missing ? (
    <span className="truncate">Message no longer available</span>
  ) : (
    <>
      {quote.author_member_id && (
        <span aria-hidden className="flex shrink-0">
          <MemberAvatar id={quote.author_member_id} name={quote.author_display_name ?? "?"} kind={quote.author_kind ?? "human"} size="xxs" />
        </span>
      )}
      <span className="max-w-[min(144px,45%)] truncate font-semibold shrink-0">{quote.author_display_name}</span>
      <span className="min-w-0 truncate">{quote.quote_range ? "…" : ""}{quote.excerpt}</span>
    </>
  );
  const row = "flex flex-1 items-center gap-1.5 h-full min-w-0 px-1.5 text-left rounded-chip";
  return (
    <div className="flex shrink-0 items-center bg-subtle dark:bg-hover rounded-chip text-caption text-fg-3 w-full min-w-0 h-[30px] md:pointer-fine:w-fit md:pointer-fine:max-w-[min(360px,100%)] md:pointer-fine:h-[26px]">
      {onOpen && !quote.missing ? (
        <button type="button" data-ref-kind="message" className={`${row} hover:bg-press hover:text-fg-2`} onClick={() => onOpen(quote)}>
          {content}
        </button>
      ) : <div data-ref-kind="message" className={row}>{content}</div>}
      {onRemove && (
        <button type="button" aria-label={`Remove quote from ${quote.author_display_name}`}
          className="relative shrink-0 h-full w-9 md:pointer-fine:w-6 rounded-chip grid place-items-center hover:bg-press hover:text-fg pointer-coarse:after:absolute pointer-coarse:after:-inset-y-1.5 pointer-coarse:after:inset-x-0"
          onMouseDown={(e) => e.preventDefault()} onClick={onRemove}>
          <X className="size-3.5" />
        </button>
      )}
    </div>
  );
}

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
    <div data-message-refs="true" className="mt-0.5 mb-1.5 flex flex-col items-start gap-1">
      {quotes.map((ref) => <MessageQuote key={ref.id} quote={ref} onOpen={onOpenMessage} />)}
      {artifacts.length > 0 && (
        <div className="w-full max-w-[580px] rounded-container border border-line bg-card divide-y divide-line overflow-hidden">
          {artifacts.map((ref) => (
            <button key={ref.id} type="button" data-ref-kind="artifact" disabled={ref.missing || !onOpenArtifact}
              className="group/ref min-w-0 flex items-center gap-2 text-left text-footnote w-full min-h-8 px-3 py-1.5 enabled:hover:bg-hover enabled:active:bg-press"
              onClick={() => onOpenArtifact?.(ref.id)}>
              {ref.missing ? <span className="truncate text-fg-4">Artifact no longer available</span> : (
                <>
                  <FileText className="size-3.5 text-fg-3 shrink-0" />
                  <span className="min-w-0 flex-1 truncate font-medium text-fg">{ref.title}</span>
                  {ref.version ? <span className="shrink-0 font-mono text-caption text-fg-4">v{ref.version}</span> : null}
                  {onOpenArtifact && <ChevronRight className="size-3.5 text-fg-4 shrink-0 -mr-1 opacity-0 group-hover/ref:opacity-100" />}
                </>
              )}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

function taskLabel(task: Task | MessageRef) {
  return [
    `Task #${task.number}`, task.title, task.status && taskStatusLabel(task.status),
    !("kind" in task) && (task.assignee_display_name || "Unassigned"),
  ].filter(Boolean).join(" · ");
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
    <>
      {!!created?.length && (
        <div className="mt-1.5 w-fit min-w-[min(320px,100%)] max-w-full rounded-container border border-line overflow-hidden divide-y divide-line">
          {created.map((task) => {
            const label = taskLabel(task);
            return (
              <button type="button" key={task.id} data-ref-kind="task" title={label} aria-label={label} onClick={() => onOpenTask(task.id)}
                className="w-full min-h-11 md:pointer-fine:min-h-[34px] flex flex-wrap items-center gap-x-2 gap-y-1 px-3 py-1.5 text-left bg-card hover:bg-hover active:bg-press">
                <span className="shrink-0 font-mono text-caption text-fg-3">#{task.number}</span>
                <span className="min-w-0 flex-1 basis-[min(10rem,70%)] truncate text-callout text-fg">{task.title}</span>
                <span className="ml-auto inline-flex items-center min-w-0 max-w-full gap-2">
                  {task.assignee_display_name && (
                    <span className="flex min-w-0 items-center gap-1.5 text-caption text-fg-3 font-medium">
                      {task.assignee_member_id && <MemberAvatar id={task.assignee_member_id} name={task.assignee_display_name} kind={task.assignee_kind ?? "human"} size="xs" />}
                      <span className="max-w-32 truncate">{task.assignee_display_name}</span>
                    </span>
                  )}
                  <span className="task-mark" data-status={task.status}>{taskStatusLabel(task.status)}</span>
                </span>
              </button>
            );
          })}
        </div>
      )}
      {!!mentions?.length && (
        <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
          {mentions.map((ref) => ref.missing ? (
            <span key={ref.id} data-ref-kind="task" className="text-caption text-fg-4">Task no longer available</span>
          ) : (
            <button type="button" key={ref.id} className="task-mark" data-ref-kind="task" data-status={ref.status} title={taskLabel(ref)}
              aria-label={taskLabel(ref)} onClick={() => onOpenTask(ref.id)}>#{ref.number}</button>
          ))}
        </div>
      )}
    </>
  );
}
