interface Edit {
  at: number;
  removed: number;
  inserted: number;
}

// Keep the same transformations as the server's stripMarkdownForPreview.
function preview(body: string, edits?: Edit[]): string {
  function replace(pattern: RegExp, replacement: string | ((inner: string) => string)) {
    let shift = 0;
    body = body.replace(pattern, (raw, ...args) => {
      const text = typeof replacement === "string" ? replacement : replacement(args[0]);
      if (edits && text !== raw) {
        // Replacement callbacks give offsets in the input to this pass.
        const at = args[args.length - 2] + shift;
        edits.push({ at, removed: raw.length, inserted: text.length });
        shift += text.length - raw.length;
      }
      return text;
    });
  }
  const inner = (s: string) => s;
  replace(/\r\n/g, "\n");
  replace(/```[a-zA-Z0-9_+-]*\s*\n?([\s\S]*?)```/g, (s) => ` ${s} `);
  replace(/!\[([^\]]*)\]\([^)]+\)/g, (alt) => alt.trim() ? alt : "[image]");
  replace(/\[([^\]]+)\]\([^)]+\)/g, inner);
  replace(/`+([^`]+)`+/g, inner);
  replace(/^[ \t]*(?:#{1,6}[ \t]+|>[ \t]?|(?:[-*+]|\d+\.)[ \t]+)+/gm, "");
  replace(/\*\*([^*]+)\*\*/g, inner);
  replace(/__([^_]+)__/g, inner);
  replace(/~~([^~]+)~~/g, inner);
  replace(/\*([^*\n]+)\*/g, inner);
  replace(/\s+/g, " ");
  return body;
}

export function stripMarkdownPreview(body: string): string {
  return preview(body).trim();
}

// Return UTF-16 offsets into the original Markdown, including complete formatting pairs.
export function selectionRange(body: string, text: string): [number, number] | null {
  const literal = body.indexOf(text);
  if (literal >= 0) return [literal, literal + text.length];

  const edits: Edit[] = [];
  const visible = preview(body, edits);
  const needle = text.replace(/\s+/g, " ");
  let start = visible.indexOf(needle);
  if (start < 0 || visible.indexOf(needle, start + 1) >= 0) return null;
  let end = start + needle.length;
  // Undo replacements from last to first. A cut through a marker pair would leave raw syntax in the excerpt.
  for (let i = edits.length - 1; i >= 0; i--) {
    const { at, removed, inserted } = edits[i];
    const after = at + inserted;
    if (start >= after) start += removed - inserted;
    else if (start > at) return null;
    if (end <= at) continue;
    if (end < after) return null;
    end += removed - inserted;
  }
  return stripMarkdownPreview(body.slice(start, end)) === needle ? [start, end] : null;
}
