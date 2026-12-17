import { useState, type FormEvent } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Clock, Plus, RefreshCw, Sparkles, Square, Trash2 } from "lucide-react";
import { api, formatTimestamp } from "../api";
import { Button, Field, Modal, useAction, useToast } from "./ui";

const CRON_PRESETS = [
  { label: "Weekdays 09:00", expr: "0 9 * * 1-5" },
  { label: "Daily 09:00", expr: "0 9 * * *" },
  { label: "Hourly", expr: "@hourly" },
  { label: "Every 30m", expr: "@every 30m" },
];

function detectLocalTimezone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
}

export function ChannelSchedulesModal({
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
  const [cronExpr, setCronExpr] = useState("0 9 * * 1-5");
  const [timezone, setTimezone] = useState(detectLocalTimezone);
  const [prompt, setPrompt] = useState("");
  const createAct = useAction();
  const mutateAct = useAction();

  const listQ = useQuery({
    queryKey: ["channel-schedules", spaceSlug, convID],
    queryFn: () => api.listChannelSchedules(spaceSlug, convID),
    enabled: open,
  });

  const handleCreate = (e: FormEvent) => {
    e.preventDefault();
    if (!name.trim() || !cronExpr.trim() || !prompt.trim()) return;
    void createAct.run(async () => {
      const res = await api.createChannelSchedule(spaceSlug, convID, {
        name: name.trim(),
        cron_expr: cronExpr.trim(),
        timezone: timezone.trim() || "UTC",
        prompt_markdown: prompt.trim(),
      });
      setName("");
      setPrompt("");
      toast(`Created schedule "${res.schedule.name}"`, "success");
      await qc.invalidateQueries({ queryKey: ["channel-schedules", spaceSlug, convID] });
    });
  };

  return (
    <Modal
      open={open}
      onClose={onClose}
      label="Scheduled triggers"
      title={`Schedules for #${channelSlug}`}
      description="Post recurring prompts into this channel on a cron or interval schedule. Mentions like @Ink wake agents automatically."
      width={560}
    >
      <div className="px-6 pb-6 pt-3 space-y-4">
        <form onSubmit={handleCreate} className="space-y-3 rounded-container border border-line bg-panel p-3.5">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
            <Field
              label="Name"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="e.g. Morning PR Digest"
              maxLength={80}
            />
            <Field
              label="Cron or interval"
              value={cronExpr}
              onChange={(e) => setCronExpr(e.target.value)}
              placeholder="0 9 * * 1-5 or @every 2h"
              maxLength={64}
            />
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            {CRON_PRESETS.map((p) => (
              <button
                key={p.expr}
                type="button"
                onClick={() => setCronExpr(p.expr)}
                className={`px-2 py-0.5 rounded border text-caption font-mono transition-colors ${
                  cronExpr.trim() === p.expr
                    ? "border-accent bg-accent-soft text-accent"
                    : "border-line bg-card text-fg-3 hover:text-fg"
                }`}
              >
                {p.label}
              </button>
            ))}
            <span className="ml-auto text-caption font-mono text-fg-4">{timezone}</span>
          </div>
          <div className="space-y-1">
            <label className="block text-caption font-medium text-fg-2">Prompt</label>
            <textarea
              value={prompt}
              onChange={(e) => setPrompt(e.target.value)}
              rows={3}
              maxLength={4000}
              placeholder="e.g. @Ink review open PRs and CI status, then post a brief summary."
              className="w-full px-2.5 py-2 rounded-control border border-line-strong bg-card text-callout text-fg outline-none focus:border-accent shadow-[var(--ring)] resize-y placeholder:text-fg-4"
            />
          </div>
          <div className="flex items-center justify-between gap-2">
            <input
              type="text"
              aria-label="Timezone"
              value={timezone}
              onChange={(e) => setTimezone(e.target.value)}
              placeholder="UTC"
              className="h-7 w-40 px-2 rounded-control border border-line bg-card text-caption font-mono text-fg-2 outline-none focus:border-accent"
            />
            <Button
              type="submit"
              variant="primary"
              size="sm"
              icon={<Plus />}
              loading={createAct.busy}
              disabled={!name.trim() || !cronExpr.trim() || !prompt.trim()}
            >
              Add schedule
            </Button>
          </div>
        </form>

        <div className="space-y-1.5">
          <div className="text-caption font-medium text-fg-3">Configured schedules</div>
          {listQ.isLoading ? (
            <div className="py-4 text-footnote text-fg-4">Loading…</div>
          ) : (listQ.data?.schedules.length ?? 0) === 0 ? (
            <div className="py-5 px-3 rounded-container border border-dashed border-line text-center text-footnote text-fg-4">
              No scheduled triggers for #{channelSlug}.
            </div>
          ) : (
            <div className="divide-y divide-line rounded-container border border-line bg-card overflow-hidden">
              {listQ.data?.schedules.map((sc) => (
                <div key={sc.id} className="px-3 py-2.5 space-y-1.5">
                  <div className="flex items-center justify-between gap-2">
                    <div className="min-w-0 flex items-center gap-2">
                      <Clock className={`size-3.5 shrink-0 ${sc.enabled ? "text-accent" : "text-fg-4"}`} />
                      <span className={`text-footnote font-medium truncate ${sc.enabled ? "text-fg" : "text-fg-3 line-through"}`}>
                        {sc.name}
                      </span>
                      <span className="font-mono text-caption text-fg-3 shrink-0">{sc.cron_expr || "once"}</span>
                    </div>
                    <div className="flex items-center gap-1 shrink-0">
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        icon={<Sparkles />}
                        loading={mutateAct.busy}
                        onClick={() =>
                          void mutateAct.run(async () => {
                            await api.runChannelScheduleNow(spaceSlug, convID, sc.id);
                            toast(`Ran "${sc.name}"`, "success");
                            await qc.invalidateQueries({ queryKey: ["channel-schedules", spaceSlug, convID] });
                          })
                        }
                      >
                        Run
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        icon={sc.enabled ? <Square /> : <RefreshCw />}
                        loading={mutateAct.busy}
                        onClick={() =>
                          void mutateAct.run(async () => {
                            await api.updateChannelSchedule(spaceSlug, convID, sc.id, { enabled: !sc.enabled });
                            await qc.invalidateQueries({ queryKey: ["channel-schedules", spaceSlug, convID] });
                          })
                        }
                      >
                        {sc.enabled ? "Pause" : "Resume"}
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        icon={<Trash2 className="text-danger" />}
                        loading={mutateAct.busy}
                        onClick={() =>
                          void mutateAct.run(async () => {
                            await api.deleteChannelSchedule(spaceSlug, convID, sc.id);
                            toast(`Deleted "${sc.name}"`, "success");
                            await qc.invalidateQueries({ queryKey: ["channel-schedules", spaceSlug, convID] });
                          })
                        }
                      >
                        Delete
                      </Button>
                    </div>
                  </div>
                  <p className="text-caption text-fg-2 line-clamp-2 pl-5">{sc.prompt_markdown}</p>
                  <div className="pl-5 text-caption font-mono text-fg-4 flex flex-wrap items-center gap-x-2 gap-y-0.5">
                    <span>{sc.enabled ? `Next ${formatTimestamp(sc.next_run_at)}` : "Paused"}</span>
                    <span>·</span>
                    <span>{sc.last_run_at ? `Last ${formatTimestamp(sc.last_run_at)}` : "Never run"}</span>
                    <span>·</span>
                    <span>{sc.timezone}</span>
                    {sc.created_by_display_name && (
                      <>
                        <span>·</span>
                        <span>by {sc.created_by_display_name}</span>
                      </>
                    )}
                  </div>
                  {sc.last_error && (
                    <div className="pl-5 text-caption font-mono text-danger truncate">{sc.last_error}</div>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </Modal>
  );
}
