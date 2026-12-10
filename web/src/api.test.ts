import { describe, expect, it } from "vitest";
import { activityIsWarning, activityLabel, channelSlugify, channelSlugInput } from "./api";

describe("activityLabel", () => {
  it("formats retry attempts and drops retry prefix once a tool is running", () => {
    expect(activityLabel({ retry_attempt: 2, retry_max: 3, retry_reason: "API Error: 500" })).toBe(
      "Retrying (2/3): API Error: 500",
    );
    expect(
      activityLabel({
        retry_attempt: 3,
        retry_max: 3,
        retry_reason: "ryn[protocol_error/pi/run_turn]: Request timed out.",
      }),
    ).toBe("Retrying (3/3): Request timed out.");
    expect(activityLabel({ retry_attempt: 5, retry_max: 3, retry_reason: "Connection error." })).toBe(
      "Retrying #5: Connection error.",
    );
    expect(activityLabel({ retry_attempt: 2, retry_max: 3, tool: "execute" })).toBe("Running execute");
    expect(activityLabel({ retry_attempt: 2, retry_max: 3, tool: "execute", stalled_seconds: 120 })).toBe(
      "Retrying (2/3) · execute: no output for 2 min",
    );
    expect(activityLabel({ tool: "read_file" })).toBe("Running read_file");
    expect(activityLabel(undefined)).toBeNull();
  });

  it("only marks activity as warning when stalled or retrying without active tool", () => {
    expect(activityIsWarning({ retry_attempt: 2, retry_max: 3 })).toBe(true);
    expect(activityIsWarning({ retry_attempt: 2, retry_max: 3, tool: "bash" })).toBe(false);
    expect(activityIsWarning({ retry_attempt: 2, retry_max: 3, tool: "bash", stalled_seconds: 180 })).toBe(true);
    expect(activityIsWarning({ tool: "bash" })).toBe(false);
    expect(activityIsWarning(undefined)).toBe(false);
  });
});

describe("channel slug helpers", () => {
  it("preserves single underscores and hyphens while typing", () => {
    expect(channelSlugInput("sumi_dev")).toBe("sumi_dev");
    expect(channelSlugInput("sumi_")).toBe("sumi_");
    expect(channelSlugInput("Design_Review-2")).toBe("design_review-2");
    expect(channelSlugInput("__sumi__dev")).toBe("sumi_dev");
    expect(channelSlugInput("sumi_-dev")).toBe("sumi_dev");
    expect(channelSlugInput("sumi dev")).toBe("sumi-dev");
  });

  it("strips trailing separators on submit", () => {
    expect(channelSlugify("sumi_dev_")).toBe("sumi_dev");
    expect(channelSlugify("design-review-")).toBe("design-review");
    expect(channelSlugify("  Sumi_Dev  ")).toBe("sumi_dev");
  });
});
