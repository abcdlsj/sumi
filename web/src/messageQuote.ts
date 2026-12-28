import type { Message, MessageRef } from "./api";
import { selectionRange, stripMarkdownPreview } from "./markdownPreview";

export type DraftQuote = MessageRef & { kind: "message"; conversation_id: string; seq: number };
export const maxQuotes = 8;

export function messageQuote(source: Message, selection?: string): DraftQuote | null {
  if (source.id.startsWith("optimistic:") || source.seq < 1) return null;
  const body = source.body_markdown;
  const text = selection?.trim();
  const span = text ? selectionRange(body, text) : [0, body.length];
  if (!span) return null;
  const [from, to] = span;
  const raw = body.slice(from, to);
  const excerpt = Array.from(stripMarkdownPreview(raw));
  const quote: DraftQuote = {
    kind: "message", id: source.id, conversation_id: source.conversation_id, seq: source.seq,
    author_member_id: source.author_member_id, author_kind: source.author_kind, author_display_name: source.author_display_name,
    excerpt: excerpt.length > 120 ? excerpt.slice(0, 120).join("") + "…" : excerpt.join(""),
  };
  if (from !== 0 || to !== body.length) {
    const start = Array.from(body.slice(0, from)).length;
    quote.quote_range = [start, start + Array.from(raw).length];
  }
  return quote;
}

export function quoteSpec(quote: DraftQuote): string {
  return `msg:${quote.seq}${quote.quote_range ? "@" + quote.quote_range.join(":") : ""}`;
}
