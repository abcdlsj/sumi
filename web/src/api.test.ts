import { describe, expect, it } from "vitest";
import { activityLabel, channelSlugify, channelSlugInput } from "./api";

describe("activityLabel", () => {
  it("formats retry attempts with reason or running tool", () => {
    expect(activityLabel({ retry_attempt: 2, retry_max: 3, retry_reason: "API Error: 500" })).toBe(
      "Retrying (2/3): API Error: 500",
    );
    expect(activityLabel({ retry_attempt: 2, retry_max: 3, tool: "execute" })).toBe(
      "Retrying (2/3) · Running execute",
    );
    expect(activityLabel({ tool: "read_file" })).toBe("Running read_file");
    expect(activityLabel(undefined)).toBeNull();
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
