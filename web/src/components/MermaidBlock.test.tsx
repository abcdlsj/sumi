import { describe, expect, it } from "vitest";
import { clampView, fitScale, mixHex, parseSvgSize, textOn, zoomViewAt } from "./MermaidBlock";

describe("MermaidBlock geometry", () => {
  it("reads the diagram size from the mermaid viewBox", () => {
    const svg = '<svg width="100%" viewBox="4 4 1556.25 995" style="max-width: 1556.25px;"></svg>';
    expect(parseSvgSize(svg)).toEqual({ w: 1556.25, h: 995 });
    expect(parseSvgSize('<svg width="320" height="180"></svg>')).toEqual({ w: 320, h: 180 });
  });

  it("fits wide diagrams to the container width without upscaling small ones", () => {
    const wide = { w: 1556, h: 995 };
    expect(fitScale(wide, 726, 0, 1)).toBeCloseTo((726 - 32) / 1556);
    expect(fitScale({ w: 300, h: 200 }, 726, 0, 1)).toBe(1);
    expect(fitScale({ w: 300, h: 2000 }, 900, 600, 2)).toBeCloseTo((600 - 32) / 2000);
  });

  it("centers content that fits and keeps zoomed content inside the viewport", () => {
    const n = { w: 400, h: 200 };
    expect(clampView({ scale: 1, x: 0, y: 0, fitted: true }, n, 800, 400)).toMatchObject({ x: 200, y: 100 });
    const far = clampView({ scale: 4, x: 5000, y: -5000, fitted: false }, n, 800, 400);
    expect(far.x).toBe(16);
    expect(far.y).toBe(400 - 800 - 16);
  });

  it("zooms around the cursor point", () => {
    const n = { w: 1000, h: 1000 };
    const v = zoomViewAt({ scale: 1, x: -100, y: -100, fitted: false }, 2, 200, 150, n, 800, 600);
    expect(v.scale).toBe(2);
    // The diagram point under the cursor (300, 250) stays under the cursor.
    expect((200 - v.x) / v.scale).toBeCloseTo(300);
    expect((150 - v.y) / v.scale).toBeCloseTo(250);
  });

  it("tints chart hues over the card and picks readable label ink", () => {
    expect(mixHex("#2a78d6", "#ffffff", 0)).toBe("#ffffff");
    expect(mixHex("#2a78d6", "#ffffff", 1)).toBe("#2a78d6");
    expect(mixHex("#000000", "#ffffff", 0.5)).toBe("#808080");
    expect(mixHex("rgba(0,0,0,0.1)", "#ffffff", 0.5)).toBe("rgba(0,0,0,0.1)");
    expect(textOn("#eda100", "#ffffff", "#171515")).toBe("#171515");
    expect(textOn("#6250d6", "#ffffff", "#171515")).toBe("#ffffff");
  });
});
