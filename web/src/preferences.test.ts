import { afterEach, describe, expect, it } from "vitest";
import { applySpellCheck, clearPreferencesForTests, isComposerSendEvent, readSendKey, readSpellCheck, writeSpellCheck } from "./preferences";

afterEach(() => {
  clearPreferencesForTests();
  applySpellCheck("on");
});

describe("send key preference", () => {
  it("defaults to mod_enter and guards against IME composition", () => {
    expect(readSendKey()).toBe("mod_enter");
    expect(isComposerSendEvent({ key: "Enter", shiftKey: false, metaKey: false, ctrlKey: false }, "mod_enter")).toBe(false);
    expect(isComposerSendEvent({ key: "Enter", shiftKey: false, metaKey: true, ctrlKey: false }, "mod_enter")).toBe(true);
    expect(isComposerSendEvent({ key: "Enter", shiftKey: false, metaKey: false, ctrlKey: true }, "mod_enter")).toBe(true);
    expect(isComposerSendEvent({ key: "Enter", shiftKey: false, metaKey: false, ctrlKey: false, keyCode: 229 }, "enter")).toBe(false);
    expect(isComposerSendEvent({ key: "Enter", shiftKey: false, metaKey: false, ctrlKey: false, nativeEvent: { isComposing: true } }, "enter")).toBe(false);
  });
});

describe("spellcheck preference", () => {
  it("defaults to on and persists off/on with root DOM attributes", () => {
    expect(readSpellCheck()).toBe("on");
    applySpellCheck();
    expect(document.documentElement.dataset.spellcheck).toBeUndefined();
    expect(document.documentElement.getAttribute("spellcheck")).toBeNull();

    writeSpellCheck("off");
    expect(readSpellCheck()).toBe("off");
    expect(document.documentElement.dataset.spellcheck).toBe("off");
    expect(document.documentElement.getAttribute("spellcheck")).toBe("false");

    writeSpellCheck("on");
    expect(readSpellCheck()).toBe("on");
    expect(document.documentElement.dataset.spellcheck).toBeUndefined();
    expect(document.documentElement.getAttribute("spellcheck")).toBeNull();
  });
});
