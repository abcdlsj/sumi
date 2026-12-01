import { describe, expect, it } from "vitest";
import { channelSlugify, channelSlugInput } from "./api";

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
