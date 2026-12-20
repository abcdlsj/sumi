import { afterEach, describe, expect, it, vi } from "vitest";
import { joinDictation, startDesktopDictation } from "./desktopDictation";

describe("joinDictation", () => {
  it("joins CJK sentences without a space and Latin words with one", () => {
    expect(joinDictation("", "你好。")).toBe("你好。");
    expect(joinDictation("我先看一下代码。", "然后给你方案？")).toBe("我先看一下代码。然后给你方案？");
    expect(joinDictation("好的。", "OK, ship it.")).toBe("好的。OK, ship it.");
    expect(joinDictation("Okay.", "Let's go.")).toBe("Okay. Let's go.");
    expect(joinDictation("draft ", "Next.")).toBe("draft Next.");
  });
});

describe("startDesktopDictation", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("starts, accumulates segments, and ends on done", async () => {
    const batches = [
      { events: [{ n: 1, type: "ready", payload: {} }], status: { recording: true } },
      {
        events: [
          { n: 2, type: "segment", payload: { text: "明天开会。" } },
          { n: 3, type: "segment", payload: { text: "Okay." } },
        ],
        status: { recording: true },
      },
      { events: [{ n: 4, type: "done", payload: {} }], status: { recording: false } },
    ];
    const calls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        calls.push(url.replace("http://bridge/desktop/listen", ""));
        const body = url.includes("/events") ? batches.shift() ?? { events: [], status: { recording: false } } : { ok: true };
        return new Response(JSON.stringify(body), { status: 200 });
      }),
    );
    const phases: string[] = [];
    const texts: string[] = [];
    const ended = new Promise<string | undefined>((resolve) => {
      const s = startDesktopDictation({ controlUrl: "http://bridge", token: "t" }, {
        onPhase: (p) => phases.push(p),
        onText: (t) => texts.push(t),
        onEnd: resolve,
      });
      setTimeout(() => s.stop(), 300);
    });
    expect(await ended).toBeUndefined();
    expect(calls[0]).toBe("/dictate");
    expect(calls).toContain("/stop?dictation=1");
    expect(phases.slice(0, 2)).toEqual(["starting", "listening"]);
    expect(texts.at(-1)).toBe("明天开会。Okay.");
  });

  it("reports a busy recorder as an error", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({ error: "busy", message: "Voice input is unavailable while a meeting is recording." }), { status: 409 })),
    );
    const err = await new Promise<string | undefined>((resolve) =>
      startDesktopDictation({ controlUrl: "http://bridge", token: "t" }, { onPhase: () => {}, onText: () => {}, onEnd: resolve }),
    );
    expect(err).toContain("meeting is recording");
  });
});
