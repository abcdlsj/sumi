import { afterEach, describe, expect, it } from "vitest";
import { clearAgentActivityCache, clearAllActivityCacheForTests, readAgentActivityCache, recordAgentActivityCache } from "./activityCache";

afterEach(() => {
  clearAllActivityCacheForTests();
});

describe("activityCache", () => {
  it("persists and merges steps per agent, settles running steps on idle, and clears cleanly", () => {
    recordAgentActivityCache("studio", "ag-1", {
      working: true,
      focusLabel: "#work",
      steps: [
        { id: "s1", tool: "bash", input: "lane-cli status", status: "running", started_at: "2026-12-14T07:00:00Z" },
      ],
    });

    let cached = readAgentActivityCache("studio", "ag-1");
    expect(cached?.focusLabel).toBe("#work");
    expect(cached?.steps).toHaveLength(1);
    expect(cached?.steps[0].status).toBe("running");

    // Subsequent update merges by id and adds new step.
    recordAgentActivityCache("studio", "ag-1", {
      working: true,
      steps: [
        { id: "s1", tool: "bash", input: "lane-cli status", status: "done", duration_ms: 120 },
        { id: "s2", tool: "bash", input: "lane-cli auth --wait", status: "running" },
      ],
    });
    cached = readAgentActivityCache("studio", "ag-1");
    expect(cached?.steps).toHaveLength(2);
    expect(cached?.steps[0].status).toBe("done");
    expect(cached?.steps[1].status).toBe("running");

    // Transitioning to idle settles lingering running steps without wiping history.
    recordAgentActivityCache("studio", "ag-1", { working: false });
    cached = readAgentActivityCache("studio", "ag-1");
    expect(cached?.steps).toHaveLength(2);
    expect(cached?.steps[1].status).toBe("done");

    clearAgentActivityCache("studio", "ag-1");
    expect(readAgentActivityCache("studio", "ag-1")).toBeNull();
  });
});
