import { describe, expect, it } from "vitest";
import { selectionRange, stripMarkdownPreview } from "./markdownPreview";

describe("selectionRange", () => {
  it.each([
    ["### 🟠 **Title**\n\n- ", "**First** `one` and `two`", "First one and two"],
    ["**Head**\r\n\r\n> ", "a  [link](https://example.org)\r\n> and ~~b~~", "a link\nand b"],
    ["- 前 ", "__粗体__与*斜体*", "粗体与斜体"],
  ])("maps a formatted selection after %s to the original boundaries", (prefix, source, selected) => {
    const body = prefix + source + "\n- Other";
    expect(selectionRange(body, selected)).toEqual([prefix.length, prefix.length + source.length]);
    expect(stripMarkdownPreview(source)).toBe(selected.replace(/\s+/g, " "));
  });

  it("keeps literal matches within a formatted span", () => {
    expect(selectionRange("**abc**", "bc")).toEqual([3, 5]);
  });

  it("keeps an unlinked quote when formatting cannot be mapped reliably", () => {
    expect(selectionRange("**abc** def", "bc def")).toBeNull();
    expect(selectionRange("**abc** def, **abc** def", "abc def")).toBeNull();
    expect(selectionRange("abc", "unknown")).toBeNull();
  });
});
