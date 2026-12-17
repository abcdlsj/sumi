import { describe, expect, it } from "vitest";
import { describeAgentUsage, formatTokenCount } from "./AgentUsage";
import type { AgentTurnUsage, AgentUsageSummary } from "../api";

const last: AgentTurnUsage = {
  turn_id: "t2",
  model: "claude-opus-5-5",
  input_tokens: 84_000,
  cached_input_tokens: 80_000,
  cache_write_tokens: 6_000,
  output_tokens: 1_800,
  tool_calls: 4,
  duration_ms: 60_000,
  outcome: "completed",
  ended_at: "2026-12-17T09:00:00.000000Z",
};

describe("formatTokenCount", () => {
  it("compacts counts", () => {
    expect(formatTokenCount(0)).toBe("0");
    expect(formatTokenCount(950)).toBe("950");
    expect(formatTokenCount(1_000)).toBe("1k");
    expect(formatTokenCount(1_250)).toBe("1.3k");
    expect(formatTokenCount(86_400)).toBe("86k");
    expect(formatTokenCount(1_200_000)).toBe("1.2M");
    expect(formatTokenCount(34_400_000)).toBe("34M");
  });
});

describe("describeAgentUsage", () => {
  it("hides the row before any turn is recorded", () => {
    expect(describeAgentUsage({ since: "", totals: { turns: 0, input_tokens: 0, cached_input_tokens: 0, cache_write_tokens: 0, output_tokens: 0 } })).toBeNull();
  });

  it("summarizes today and the last turn", () => {
    const s: AgentUsageSummary = {
      since: "",
      totals: { turns: 18, input_tokens: 1_180_000, cached_input_tokens: 1_050_000, cache_write_tokens: 40_000, output_tokens: 20_000 },
      last_turn: last,
    };
    const d = describeAgentUsage(s)!;
    expect(d.line).toBe("1.2M today · 18 turns · last 86k");
    expect(d.title).toContain("Input 1.2M (1M cache read, 40k cache write)");
    expect(d.title).toContain("Last turn: Input 84k (74k cache read, 6k cache write) · output 1.8k");
  });

  it("notes when nothing ran today and flags failed turns", () => {
    const d = describeAgentUsage({
      since: "",
      totals: { turns: 0, input_tokens: 0, cached_input_tokens: 0, cache_write_tokens: 0, output_tokens: 0 },
      last_turn: { ...last, outcome: "failed", cached_input_tokens: 0, cache_write_tokens: 0 },
    })!;
    expect(d.line).toBe("None today · last turn 86k");
    expect(d.title).toBe("Last turn: Input 84k · output 1.8k · failed\nclaude-opus-5-5");
  });
});
