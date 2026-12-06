import { isValidElement, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Check, Code2, Copy, GitBranch, ZoomIn, ZoomOut } from "lucide-react";

const LANG_ALIASES: Record<string, string> = {
  sh: "bash",
  shell: "bash",
  zsh: "bash",
  ts: "typescript",
  js: "javascript",
  py: "python",
  rs: "rust",
  yml: "yaml",
  md: "markdown",
  dockerfile: "docker",
  "c++": "cpp",
  "c#": "csharp",
  cs: "csharp",
  rb: "ruby",
  kt: "kotlin",
  gql: "graphql",
};

const LANG_LOADERS: Record<string, () => Promise<{ default: unknown }>> = {
  bash: () => import("@shikijs/langs/bash"),
  c: () => import("@shikijs/langs/c"),
  cpp: () => import("@shikijs/langs/cpp"),
  css: () => import("@shikijs/langs/css"),
  diff: () => import("@shikijs/langs/diff"),
  docker: () => import("@shikijs/langs/docker"),
  go: () => import("@shikijs/langs/go"),
  graphql: () => import("@shikijs/langs/graphql"),
  html: () => import("@shikijs/langs/html"),
  java: () => import("@shikijs/langs/java"),
  javascript: () => import("@shikijs/langs/javascript"),
  json: () => import("@shikijs/langs/json"),
  jsx: () => import("@shikijs/langs/jsx"),
  kotlin: () => import("@shikijs/langs/kotlin"),
  markdown: () => import("@shikijs/langs/markdown"),
  python: () => import("@shikijs/langs/python"),
  ruby: () => import("@shikijs/langs/ruby"),
  rust: () => import("@shikijs/langs/rust"),
  sql: () => import("@shikijs/langs/sql"),
  swift: () => import("@shikijs/langs/swift"),
  toml: () => import("@shikijs/langs/toml"),
  tsx: () => import("@shikijs/langs/tsx"),
  typescript: () => import("@shikijs/langs/typescript"),
  xml: () => import("@shikijs/langs/xml"),
  yaml: () => import("@shikijs/langs/yaml"),
};

export function normalizeCodeLanguage(raw?: string | null): string {
  if (!raw) return "";
  const lower = raw.trim().toLowerCase();
  return LANG_ALIASES[lower] ?? lower;
}

export function languageFromPath(path: string): string {
  const base = path.split("/").pop()?.toLowerCase() ?? "";
  if (base === "dockerfile") return "docker";
  const dot = base.lastIndexOf(".");
  if (dot < 0) return "";
  return normalizeCodeLanguage(base.slice(dot + 1));
}

export interface HighlightToken {
  content: string;
  color?: string;
}

type HighlightLines = HighlightToken[][];

const HIGHLIGHT_CACHE_MAX = 200;
const highlightCache = new Map<string, HighlightLines>();

function cacheGet(key: string): HighlightLines | undefined {
  const hit = highlightCache.get(key);
  if (hit) {
    highlightCache.delete(key);
    highlightCache.set(key, hit);
  }
  return hit;
}

function cacheSet(key: string, value: HighlightLines) {
  highlightCache.delete(key);
  highlightCache.set(key, value);
  while (highlightCache.size > HIGHLIGHT_CACHE_MAX) {
    const oldest = highlightCache.keys().next().value;
    if (!oldest) break;
    highlightCache.delete(oldest);
  }
}

interface HighlighterLike {
  getLoadedLanguages(): string[];
  loadLanguage(...langs: unknown[]): Promise<void>;
  codeToTokens(code: string, opts: { lang: string; theme: string }): { tokens: { content: string; color?: string }[][] };
}

let highlighterPromise: Promise<HighlighterLike> | null = null;
const loadingLangs = new Map<string, Promise<void>>();

async function getHighlighter(): Promise<HighlighterLike> {
  if (!highlighterPromise) {
    highlighterPromise = (async () => {
      const [{ createHighlighterCore }, { createJavaScriptRegexEngine }, githubLight, githubDark] = await Promise.all([
        import("shiki/core"),
        import("shiki/engine/javascript"),
        import("@shikijs/themes/github-light"),
        import("@shikijs/themes/github-dark"),
      ]);
      return (await createHighlighterCore({
        themes: [githubLight.default, githubDark.default],
        langs: [],
        engine: createJavaScriptRegexEngine(),
      })) as unknown as HighlighterLike;
    })();
  }
  return highlighterPromise;
}

async function highlightTokens(code: string, lang: string, dark: boolean): Promise<HighlightLines | null> {
  const norm = normalizeCodeLanguage(lang);
  const loader = LANG_LOADERS[norm];
  if (!loader || code.length > 100_000) return null;

  const theme = dark ? "github-dark" : "github-light";
  const key = `${theme}\0${norm}\0${code}`;
  const cached = cacheGet(key);
  if (cached) return cached;

  const hl = await getHighlighter();
  if (!hl.getLoadedLanguages().includes(norm)) {
    let pending = loadingLangs.get(norm);
    if (!pending) {
      pending = loader().then((mod) => hl.loadLanguage(mod.default));
      loadingLangs.set(norm, pending);
    }
    try {
      await pending;
    } finally {
      loadingLangs.delete(norm);
    }
  }
  if (!hl.getLoadedLanguages().includes(norm)) return null;
  const result = hl.codeToTokens(code, { lang: norm, theme });
  const lines: HighlightLines = result.tokens.map((line) => line.map((t) => ({ content: t.content, color: t.color })));
  cacheSet(key, lines);
  return lines;
}

function useIsDarkTheme(): boolean {
  const [dark, setDark] = useState(() => typeof document !== "undefined" && document.documentElement.classList.contains("dark"));
  useEffect(() => {
    if (typeof document === "undefined" || typeof MutationObserver === "undefined") return;
    const root = document.documentElement;
    const sync = () => setDark(root.classList.contains("dark"));
    sync();
    const obs = new MutationObserver(sync);
    obs.observe(root, { attributes: true, attributeFilter: ["class"] });
    return () => obs.disconnect();
  }, []);
  return dark;
}

function useHighlightedLines(code: string, lang: string, enabled: boolean): HighlightLines | null {
  const dark = useIsDarkTheme();
  const norm = normalizeCodeLanguage(lang);
  const cacheKey = `${dark ? "github-dark" : "github-light"}\0${norm}\0${code}`;
  const [state, setState] = useState<{ key: string; lines: HighlightLines } | null>(() => {
    const hit = enabled ? cacheGet(cacheKey) : undefined;
    return hit ? { key: cacheKey, lines: hit } : null;
  });

  useEffect(() => {
    if (!enabled || !LANG_LOADERS[norm]) return;
    const hit = cacheGet(cacheKey);
    if (hit) {
      setState({ key: cacheKey, lines: hit });
      return;
    }
    let cancelled = false;
    void highlightTokens(code, norm, dark)
      .then((lines) => {
        if (!cancelled && lines) setState({ key: cacheKey, lines });
      })
      .catch(() => {
        // Leave plain text fallback intact if grammar loading fails.
      });
    return () => {
      cancelled = true;
    };
  }, [cacheKey, code, norm, dark, enabled]);

  return state?.key === cacheKey ? state.lines : null;
}

export function extractText(node: ReactNode): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(extractText).join("");
  if (isValidElement<{ children?: ReactNode }>(node)) return extractText(node.props.children);
  return "";
}

export function extractLanguage(children?: ReactNode): string {
  if (!isValidElement<{ className?: string }>(children)) return "";
  const m = children.props.className?.match(/language-([A-Za-z0-9_+#-]+)/);
  return m ? m[1] : "";
}

function useThemeSignature(): { dark: boolean; accent: string } {
  const read = () => ({
    dark: typeof document !== "undefined" && document.documentElement.classList.contains("dark"),
    accent: typeof document !== "undefined" ? (document.documentElement.dataset.accent ?? "flame") : "flame",
  });
  const [sig, setSig] = useState(read);
  useEffect(() => {
    if (typeof document === "undefined" || typeof MutationObserver === "undefined") return;
    const root = document.documentElement;
    const sync = () => {
      const next = read();
      setSig((prev) => (prev.dark === next.dark && prev.accent === next.accent ? prev : next));
    };
    sync();
    const obs = new MutationObserver(sync);
    obs.observe(root, { attributes: true, attributeFilter: ["class", "data-accent"] });
    return () => obs.disconnect();
  }, []);
  return sig;
}

function readCssToken(name: string, fallback: string): string {
  if (typeof window === "undefined" || typeof document === "undefined") return fallback;
  const val = window.getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  return val || fallback;
}

function parseSvgHeight(svgMarkup: string): number {
  const vb = svgMarkup.match(/viewBox=["'][^"']*?([\d.]+)\s+([\d.]+)\s+([\d.]+)\s+([\d.]+)["']/i);
  if (vb) {
    const h = Number.parseFloat(vb[4]);
    if (Number.isFinite(h) && h > 0) return h;
  }
  const hm = svgMarkup.match(/\bheight=["']([\d.]+)(?:px)?["']/i);
  if (hm) {
    const h = Number.parseFloat(hm[1]);
    if (Number.isFinite(h) && h > 0) return h;
  }
  return 240;
}

/** Renders Mermaid source inside an empty-sandbox iframe so untrusted SVG never enters the main DOM. */
function MermaidBlock({ code, copyBtn }: { code: string; copyBtn: ReactNode }) {
  const { dark, accent } = useThemeSignature();
  const [mode, setMode] = useState<"diagram" | "code">("diagram");
  const [zoom, setZoom] = useState(1);
  const [svg, setSvg] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);

  const cardBg = readCssToken("--card", dark ? "#252523" : "#ffffff");

  useEffect(() => {
    if (typeof window === "undefined") return;
    let cancelled = false;
    setFailed(false);
    setSvg(null);
    const subtle = readCssToken("--subtle", dark ? "#262624" : "#f5f4f1");
    const panel = readCssToken("--panel", dark ? "#1d1d1b" : "#ffffff");
    const line = readCssToken("--line", dark ? "#343432" : "#e3e1dd");
    const lineStrong = readCssToken("--line-strong", dark ? "#5a5a56" : "#a9a6a2");
    const text = readCssToken("--text", dark ? "#e6e6e2" : "#171515");
    const text3 = readCssToken("--text-3", dark ? "#9a9a96" : "#6c6a6a");
    const accentColor = readCssToken("--accent", dark ? "#ff7a45" : "#f0602f");
    const accentSoft = readCssToken("--accent-soft", dark ? "#3a2a22" : "#fde8df");
    void import("mermaid")
      .then(async (mod) => {
        const mermaid = mod.default;
        mermaid.initialize({
          startOnLoad: false,
          securityLevel: "strict",
          theme: "base",
          themeVariables: {
            darkMode: dark,
            background: cardBg,
            primaryColor: subtle,
            primaryBorderColor: lineStrong,
            primaryTextColor: text,
            secondaryColor: accentSoft,
            secondaryBorderColor: accentColor,
            secondaryTextColor: text,
            tertiaryColor: panel,
            tertiaryBorderColor: line,
            tertiaryTextColor: text,
            lineColor: text3,
            textColor: text,
            clusterBkg: subtle,
            clusterBorder: lineStrong,
            edgeLabelBackground: cardBg,
            fontFamily: '"Space Grotesk Variable", Arial, "PingFang SC", sans-serif',
            fontSize: "13px",
          },
          fontFamily: '"Space Grotesk Variable", Arial, "PingFang SC", sans-serif',
        });
        const id = `sumi-mmd-${Math.random().toString(36).slice(2, 10)}`;
        const rendered = await mermaid.render(id, code.trim());
        if (!cancelled) setSvg(rendered.svg);
      })
      .catch(() => {
        if (!cancelled) setFailed(true);
      });
    return () => {
      cancelled = true;
    };
  }, [code, dark, accent, cardBg]);

  const naturalHeight = useMemo(() => (svg ? parseSvgHeight(svg) : 200), [svg]);
  const frameHeight = Math.min(520, Math.max(120, Math.ceil(naturalHeight * zoom) + 28));

  const srcDoc = useMemo(() => {
    if (!svg) return "";
    return `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:;"><style>html,body{margin:0;padding:12px;background:${cardBg};display:flex;justify-content:center;align-items:flex-start;overflow:auto;}svg{max-width:100%;height:auto;transform-origin:top center;transform:scale(${zoom});}</style></head><body>${svg}</body></html>`;
  }, [svg, cardBg, zoom]);

  const showDiagram = mode === "diagram" && !failed;

  return (
    <div className="my-2 rounded-container border border-line bg-card overflow-hidden">
      <div className="h-8 px-2.5 border-b border-line bg-subtle/70 flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 text-caption font-mono text-fg-3">
          <GitBranch className="size-3.5 text-fg-4" />
          <span>mermaid</span>
        </div>
        <div className="flex items-center gap-1">
          {showDiagram && svg && (
            <>
              <button
                type="button"
                aria-label="Zoom out diagram"
                onClick={() => setZoom((z) => Math.max(0.5, Number((z - 0.2).toFixed(1))))}
                className="size-6 rounded-chip text-fg-3 hover:text-fg hover:bg-hover inline-flex items-center justify-center"
              >
                <ZoomOut className="size-3.5" />
              </button>
              <span className="tabular font-mono text-label text-fg-4 w-9 text-center">{Math.round(zoom * 100)}%</span>
              <button
                type="button"
                aria-label="Zoom in diagram"
                onClick={() => setZoom((z) => Math.min(2.2, Number((z + 0.2).toFixed(1))))}
                className="size-6 rounded-chip text-fg-3 hover:text-fg hover:bg-hover inline-flex items-center justify-center"
              >
                <ZoomIn className="size-3.5" />
              </button>
            </>
          )}
          <div className="p-0.5 rounded-chip bg-subtle border border-line inline-flex items-center">
            <button
              type="button"
              onClick={() => setMode("diagram")}
              disabled={failed}
              className={`h-5 px-1.5 rounded-[4px] text-label font-medium transition-colors disabled:opacity-40 ${
                showDiagram ? "bg-card text-fg" : "text-fg-3 hover:text-fg"
              }`}
            >
              Diagram
            </button>
            <button
              type="button"
              onClick={() => setMode("code")}
              className={`h-5 px-1.5 rounded-[4px] text-label font-medium inline-flex items-center gap-1 transition-colors ${
                !showDiagram ? "bg-card text-fg" : "text-fg-3 hover:text-fg"
              }`}
            >
              <Code2 className="size-3" />
              Code
            </button>
          </div>
          {copyBtn}
        </div>
      </div>
      {showDiagram ? (
        svg ? (
          <iframe
            title="Mermaid diagram"
            sandbox=""
            srcDoc={srcDoc}
            style={{ height: frameHeight }}
            className="w-full border-0 block bg-card"
          />
        ) : (
          <div className="px-3.5 py-4 text-footnote text-fg-3 font-mono">Rendering diagram…</div>
        )
      ) : (
        <pre className="!my-0 !border-0 !rounded-none !bg-transparent p-3 text-footnote leading-[var(--code-line-height)] font-mono overflow-x-auto">
          <code>{code}</code>
        </pre>
      )}
    </div>
  );
}

function findLineMatches(line: string, query: string, caseSensitive: boolean): Array<{ start: number; end: number }> {
  if (!query || !line) return [];
  const haystack = caseSensitive ? line : line.toLowerCase();
  const needle = caseSensitive ? query : query.toLowerCase();
  const matches: Array<{ start: number; end: number }> = [];
  let idx = haystack.indexOf(needle, 0);
  while (idx !== -1) {
    matches.push({ start: idx, end: idx + needle.length });
    idx = haystack.indexOf(needle, idx + needle.length);
  }
  return matches;
}

function renderPlainLineWithMatches(line: string, matches: Array<{ start: number; end: number }>): ReactNode {
  if (matches.length === 0) return line || "\n";
  const out: ReactNode[] = [];
  let cursor = 0;
  for (let i = 0; i < matches.length; i++) {
    const m = matches[i];
    if (m.start > cursor) out.push(line.slice(cursor, m.start));
    out.push(
      <mark key={i} data-doc-search-match="">
        {line.slice(m.start, m.end)}
      </mark>,
    );
    cursor = m.end;
  }
  if (cursor < line.length) out.push(line.slice(cursor));
  return out;
}

function renderTokensWithMatches(tokens: HighlightToken[], matches: Array<{ start: number; end: number }>): ReactNode {
  if (matches.length === 0) {
    return tokens.map((t, j) => (
      <span key={j} style={t.color ? { color: t.color } : undefined}>
        {t.content}
      </span>
    ));
  }
  const out: ReactNode[] = [];
  let tokenIdx = 0;
  let tokenOffset = 0;
  let linePos = 0;
  let key = 0;

  const consumePlainUntil = (target: number) => {
    while (linePos < target && tokenIdx < tokens.length) {
      const tok = tokens[tokenIdx];
      const avail = tok.content.length - tokenOffset;
      const take = Math.min(avail, target - linePos);
      if (take > 0) {
        out.push(
          <span key={key++} style={tok.color ? { color: tok.color } : undefined}>
            {tok.content.slice(tokenOffset, tokenOffset + take)}
          </span>,
        );
        tokenOffset += take;
        linePos += take;
      }
      if (tokenOffset >= tok.content.length) {
        tokenIdx++;
        tokenOffset = 0;
      }
    }
  };

  const consumeMatchText = (target: number): string => {
    let buf = "";
    while (linePos < target && tokenIdx < tokens.length) {
      const tok = tokens[tokenIdx];
      const avail = tok.content.length - tokenOffset;
      const take = Math.min(avail, target - linePos);
      if (take > 0) {
        buf += tok.content.slice(tokenOffset, tokenOffset + take);
        tokenOffset += take;
        linePos += take;
      }
      if (tokenOffset >= tok.content.length) {
        tokenIdx++;
        tokenOffset = 0;
      }
    }
    return buf;
  };

  for (const m of matches) {
    consumePlainUntil(m.start);
    const matchedText = consumeMatchText(m.end);
    if (matchedText) {
      out.push(
        <mark key={key++} data-doc-search-match="">
          {matchedText}
        </mark>,
      );
    }
  }
  consumePlainUntil(Number.MAX_SAFE_INTEGER);
  return out;
}

/**
 * Shared syntax-highlighted code block used by chat messages, workspace file previews,
 * and document attachment previews. Controls sit outside the code area so line 1 is never obscured.
 */
export function CodeBlock({
  code,
  language,
  children,
  showLineNumbers = false,
  bare = false,
  className = "",
  searchQuery = "",
  searchCaseSensitive = false,
}: {
  code?: string;
  language?: string;
  children?: ReactNode;
  showLineNumbers?: boolean;
  bare?: boolean;
  className?: string;
  searchQuery?: string;
  searchCaseSensitive?: boolean;
}) {
  const [copied, setCopied] = useState(false);
  const rawCode = code ?? extractText(children);
  const rawLang = language ?? extractLanguage(children);
  const normLang = normalizeCodeLanguage(rawLang);
  const displayCode = rawCode.endsWith("\n") ? rawCode.slice(0, -1) : rawCode;
  const isMermaid = normLang === "mermaid" && !showLineNumbers && !bare;
  const highlighted = useHighlightedLines(displayCode, normLang, !isMermaid);

  function copy() {
    if (!rawCode) return;
    void navigator.clipboard?.writeText(rawCode).then(() => {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    });
  }

  const copyBtn = (
    <button
      type="button"
      onClick={copy}
      aria-label={copied ? "Copied code" : "Copy code"}
      title={copied ? "Copied" : "Copy"}
      className="h-6 px-2 rounded-control text-caption text-fg-3 hover:text-fg hover:bg-hover inline-flex items-center gap-1 transition-colors shrink-0"
    >
      {copied ? <Check className="size-3.5 text-work" /> : <Copy className="size-3.5" />}
      <span>{copied ? "Copied" : "Copy"}</span>
    </button>
  );

  if (isMermaid) {
    return <MermaidBlock code={rawCode} copyBtn={copyBtn} />;
  }

  const plainLines = useMemo(() => displayCode.split("\n"), [displayCode]);
  const lineMatches = useMemo(() => {
    if (!searchQuery) return null;
    return plainLines.map((line) => findLineMatches(line, searchQuery, searchCaseSensitive));
  }, [plainLines, searchQuery, searchCaseSensitive]);

  const codeBody = highlighted ? (
    <code className="block font-mono">
      {highlighted.map((tokens, i) => (
        <span key={i} className="block min-h-[1.55em]">
          {showLineNumbers && (
            <span className="inline-block w-10 pr-3 text-right select-none text-fg-4 tabular">{i + 1}</span>
          )}
          {tokens.length > 0 ? (
            renderTokensWithMatches(tokens, lineMatches?.[i] ?? [])
          ) : (
            "\n"
          )}
        </span>
      ))}
    </code>
  ) : showLineNumbers || lineMatches ? (
    <code className="block font-mono">
      {plainLines.map((line, i) => (
        <span key={i} className="block min-h-[1.55em]">
          {showLineNumbers && (
            <span className="inline-block w-10 pr-3 text-right select-none text-fg-4 tabular">{i + 1}</span>
          )}
          {renderPlainLineWithMatches(line, lineMatches?.[i] ?? [])}
        </span>
      ))}
    </code>
  ) : (
    <code>{rawCode}</code>
  );

  if (bare) {
    return (
      <pre className={`p-3.5 text-[length:var(--code-font-size)] leading-[var(--code-line-height)] font-mono text-fg whitespace-pre overflow-x-auto ${className}`}>
        {codeBody}
      </pre>
    );
  }

  if (rawLang) {
    return (
      <div className={`my-2 rounded-container border border-line bg-subtle overflow-hidden ${className}`}>
        <div className="h-8 px-3 border-b border-line bg-card/50 flex items-center justify-between gap-2">
          <span className="font-mono text-caption text-fg-3 select-none truncate">{rawLang}</span>
          {copyBtn}
        </div>
        <pre className="!m-0 !border-0 !rounded-none !bg-transparent px-3.5 py-2.5 overflow-x-auto text-[length:var(--code-font-size)] leading-[var(--code-line-height)] font-mono scroll-thin">
          {codeBody}
        </pre>
      </div>
    );
  }

  // Unlabelled fenced block: reserve a dedicated right column for Copy so it never overlaps line 1.
  return (
    <div className={`group/code my-2 rounded-container border border-line bg-subtle flex items-start overflow-hidden ${className}`}>
      <pre className="!m-0 !border-0 !rounded-none !bg-transparent flex-1 min-w-0 px-3.5 py-2.5 overflow-x-auto text-[length:var(--code-font-size)] leading-[var(--code-line-height)] font-mono scroll-thin">
        {codeBody}
      </pre>
      <div className="p-1.5 shrink-0 opacity-0 group-hover/code:opacity-100 focus-within:opacity-100 transition-opacity">
        {copyBtn}
      </div>
    </div>
  );
}
