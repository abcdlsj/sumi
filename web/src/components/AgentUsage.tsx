import { useEffect, useMemo, useRef } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { api, type AgentUsageSummary } from "../api";

/** Formats a token count compactly: 950, 12k, 86k, 1.2M, 34M. */
export function formatTokenCount(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return "0";
  if (n < 1_000) return String(Math.round(n));
  if (n < 1_000_000) {
    const k = n / 1_000;
    return `${k < 10 ? trimZero(k.toFixed(1)) : Math.round(k)}k`;
  }
  const m = n / 1_000_000;
  return `${m < 10 ? trimZero(m.toFixed(1)) : Math.round(m)}M`;
}

function trimZero(s: string): string {
  return s.endsWith(".0") ? s.slice(0, -2) : s;
}

function localMidnightISO(now: Date): string {
  const d = new Date(now);
  d.setHours(0, 0, 0, 0);
  return d.toISOString();
}

/** One-line summary plus a hover breakdown for the agent detail Runtime section. */
export function describeAgentUsage(s: AgentUsageSummary): { line: string; title: string } | null {
  const last = s.last_turn;
  if (!last) return null;
  const t = s.totals;
  const lastTotal = last.input_tokens + last.output_tokens;
  const line =
    t.turns > 0
      ? `${formatTokenCount(t.input_tokens + t.output_tokens)} today · ${t.turns} ${t.turns === 1 ? "turn" : "turns"} · last ${formatTokenCount(lastTotal)}`
      : `None today · last turn ${formatTokenCount(lastTotal)}`;

  const input = (u: { input_tokens: number; cached_input_tokens: number; cache_write_tokens: number }) => {
    const parts = [`Input ${formatTokenCount(u.input_tokens)}`];
    const read = u.cached_input_tokens - u.cache_write_tokens;
    if (read > 0) parts.push(`${formatTokenCount(read)} cache read`);
    if (u.cache_write_tokens > 0) parts.push(`${formatTokenCount(u.cache_write_tokens)} cache write`);
    return parts.length > 1 ? `${parts[0]} (${parts.slice(1).join(", ")})` : parts[0];
  };
  const lines: string[] = [];
  if (t.turns > 0) {
    lines.push(`Today: ${t.turns} ${t.turns === 1 ? "turn" : "turns"}`, input(t), `Output ${formatTokenCount(t.output_tokens)}`, "");
  }
  const lastBits = [`Last turn: ${input(last)}`, `output ${formatTokenCount(last.output_tokens)}`];
  if (last.outcome !== "completed") lastBits.push(last.outcome);
  lines.push(lastBits.join(" · "));
  if (last.model) lines.push(last.model);
  return { line, title: lines.join("\n") };
}

/** Fetches today's usage for an agent and refreshes it whenever a turn finishes. */
export function useAgentUsage(spaceSlug: string, memberID: string, working: boolean) {
  const qc = useQueryClient();
  const since = localMidnightISO(new Date());
  const q = useQuery({
    queryKey: ["agent-usage", spaceSlug, memberID, since],
    queryFn: () => api.agentUsage(spaceSlug, memberID, since),
    staleTime: 30_000,
    retry: false,
  });
  const prevWorking = useRef(working);
  useEffect(() => {
    if (prevWorking.current && !working) {
      qc.invalidateQueries({ queryKey: ["agent-usage", spaceSlug, memberID] });
    }
    prevWorking.current = working;
  }, [working, qc, spaceSlug, memberID]);
  return useMemo(() => (q.data ? describeAgentUsage(q.data) : null), [q.data]);
}
