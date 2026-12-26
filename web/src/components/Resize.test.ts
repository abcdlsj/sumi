import { describe, expect, it } from "vitest";
import { threadLayout } from "./Resize";

describe("thread column", () => {
  it("keeps 360px per column and uses the full available width below that", () => {
    expect(threadLayout(1120).width).toBe(400);
    expect(threadLayout(720)).toEqual({ width: 360, max: 360, single: false });
    expect(threadLayout(719, 530)).toMatchObject({ width: 719, single: true });
  });

  it("fits remembered widths to the current window without losing the preference", () => {
    expect(threadLayout(910, 600).width).toBe(550);
    expect(threadLayout(1200, 600).width).toBe(600);
    expect(threadLayout(1200, 210).width).toBe(360);
    expect(threadLayout(860, 400, true).width).toBe(500);
  });
});
