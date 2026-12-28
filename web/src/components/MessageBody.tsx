import { Component, memo, useEffect, useMemo, useRef, useState, type MouseEvent, type ReactNode } from "react";
import { Check, ChevronRight, Copy, FileText, Quote } from "lucide-react";
import ReactMarkdown, { type Components } from "react-markdown";
import remarkCjkFriendly from "remark-cjk-friendly";
import remarkGfm from "remark-gfm";
import type { Artifact, Attachment, BootstrapData, Member, ResolvedAgentFile, Task } from "../api";
import { useResolvedAgentFiles, type FileResolveContext } from "../fileResolve";
import { MemberHoverCard } from "./AgentVisibility";
import { CodeBlock } from "./CodeHighlight";
import { taskStatusLabel } from "./ui";

const EMPTY_ARTIFACTS: Artifact[] = [];
const ARTIFACT_REF_EXACT_RE = /^artifact:([A-Za-z0-9][A-Za-z0-9._-]*[A-Za-z0-9]|[A-Za-z0-9])$/i;

export function parseArtifactRefSlug(raw: string): string | null {
  const m = ARTIFACT_REF_EXACT_RE.exec(raw.trim());
  return m ? m[1].toLowerCase() : null;
}

const WORKSPACE_FILE_EXTS = new Set([
  "md", "markdown", "mdx", "txt", "rst", "adoc",
  "json", "jsonc", "jsonl", "yaml", "yml", "toml", "xml", "csv", "tsv",
  "sql", "graphql", "gql", "prisma", "ini", "conf", "cfg", "properties", "log", "diff", "patch",
  "ts", "tsx", "js", "jsx", "mjs", "cjs", "mts", "cts",
  "go", "mod", "sum", "py", "pyi", "rs", "rb", "php", "java", "kt", "kts", "swift",
  "c", "cc", "cpp", "cxx", "h", "hpp", "cs",
  "sh", "bash", "zsh", "fish", "ps1",
  "css", "scss", "sass", "less", "html", "htm", "svg", "vue", "svelte", "astro",
  "proto", "tf", "hcl", "mk", "lua", "r", "dart", "ex", "exs", "erl", "zig", "nim",
  "png", "jpg", "jpeg", "gif", "webp", "avif", "pdf",
]);

const KNOWN_FILENAMES = new Set([
  "makefile", "dockerfile", "readme", "license", "changelog",
  "procfile", "justfile", "taskfile", "gemfile", "rakefile", "vagrantfile",
  ".gitignore", ".dockerignore", ".editorconfig",
]);

const BLOCKED_DIRS = new Set([".aws", ".gnupg", ".ssh", ".sumi", ".kube", "keychains"]);

const LOCAL_SECRET_EXTS = new Set(["pem", "key", "p12", "pfx", "jks", "kdbx"]);

function stripFileAnchor(s: string): string {
  return s.replace(/(?::\d+(?::\d+)?(?:-\d+(?::\d+)?)?|#L\d+(?:C\d+)?(?:-L?\d+(?:C\d+)?)?)$/i, "");
}

function isSensitiveFilename(lowerBase: string): boolean {
  if (lowerBase === ".env" || lowerBase.startsWith(".env.") || lowerBase.startsWith("id_rsa") || lowerBase.startsWith("id_ed25519")) {
    return true;
  }
  const dot = lowerBase.lastIndexOf(".");
  if (dot > 0 && dot < lowerBase.length - 1 && LOCAL_SECRET_EXTS.has(lowerBase.slice(dot + 1))) {
    return true;
  }
  return false;
}

const AGENT_WORKSPACE_ABS_RE = /^\/.+\/\.sumi\/(?:computer\/)?agents\/[^/]+\/workspace\/(.+)$/;
const AGENT_MEMORY_ABS_RE = /^\/.+\/\.sumi\/(?:computer\/)?agents\/[^/]+\/memory\/(.+)$/;

/**
 * Extracts a clean local file path (~/..., /Users/..., or /home/..., excluding agent workspace/memory dirs)
 * suitable for the standalone local file preview modal.
 */
export function parseLocalFilePath(raw: string): string | null {
  let s = raw.trim();
  if (!s || s.length > 320) return null;
  if (/^[a-z][a-z0-9+.-]*:/i.test(s) || s.startsWith("//")) return null;
  if (!s.startsWith("~/") && !s.startsWith("/Users/") && !s.startsWith("/home/")) return null;
  if (AGENT_WORKSPACE_ABS_RE.test(s) || AGENT_MEMORY_ABS_RE.test(s)) return null;

  s = stripFileAnchor(s);
  if (!s || s.endsWith("/")) return null;
  if (/[\s\\*?<>|"'()[\]{};&$!=,\0]/.test(s)) return null;

  const prefix = s.startsWith("~/") ? "~/" : "/";
  const rest = s.slice(prefix.length);
  const segments = rest.split("/");
  const clean: string[] = [];
  for (const seg of segments) {
    if (!seg || seg === "." || seg === "..") return null;
    if (BLOCKED_DIRS.has(seg.toLowerCase())) return null;
    clean.push(seg);
  }
  if (clean.length === 0) return null;
  const base = clean[clean.length - 1];
  const lowerBase = base.toLowerCase();
  if (isSensitiveFilename(lowerBase)) return null;

  if (KNOWN_FILENAMES.has(lowerBase)) return prefix + clean.join("/");
  const dot = base.lastIndexOf(".");
  if (dot <= 0 || dot === base.length - 1) return null;
  const ext = base.slice(dot + 1).toLowerCase();
  if (!WORKSPACE_FILE_EXTS.has(ext)) return null;
  return prefix + clean.join("/");
}

/** Extracts a local directory hint (e.g. ~/Workspace/gh/abcdlsj/ryn) from a token for bare-filename association. */
function parseLocalDirHint(raw: string): string | null {
  let s = raw.trim();
  if (!s || s.length > 320) return null;
  if (!s.startsWith("~/") && !s.startsWith("/Users/") && !s.startsWith("/home/")) return null;
  if (AGENT_WORKSPACE_ABS_RE.test(s) || AGENT_MEMORY_ABS_RE.test(s)) return null;
  if (/[\s\\*?<>|"'()[\]{};&$!=,\0]/.test(s)) return null;
  while (s.endsWith("/") && s.length > 2) s = s.slice(0, -1);
  const prefix = s.startsWith("~/") ? "~/" : "/";
  const segments = s.slice(prefix.length).split("/");
  if (segments.length < 2) return null;
  for (const seg of segments) {
    if (!seg || seg === "." || seg === ".." || BLOCKED_DIRS.has(seg.toLowerCase())) return null;
  }
  const last = segments[segments.length - 1];
  if (last.includes(".")) return null;
  return prefix + segments.join("/");
}

function validateRelativeFileSegments(s: string): string | null {
  while (s.startsWith("./")) s = s.slice(2);
  if (!s || s.startsWith("/") || s.startsWith("~") || s.startsWith("-") || s.endsWith("/")) return null;
  if (/[\s\\*?<>|"'()[\]{};&$!=,\0]/.test(s)) return null;

  const segments = s.split("/");
  const clean: string[] = [];
  for (const seg of segments) {
    if (!seg || seg === "." || seg === "..") return null;
    if (BLOCKED_DIRS.has(seg.toLowerCase())) return null;
    clean.push(seg);
  }
  const base = clean[clean.length - 1];
  const lowerBase = base.toLowerCase();
  if (isSensitiveFilename(lowerBase)) {
    return null;
  }
  // Avoid matching common JS expressions like `console.log` when bare.
  if (clean.length === 1 && lowerBase === "console.log") return null;

  if (KNOWN_FILENAMES.has(lowerBase)) return clean.join("/");
  const dot = base.lastIndexOf(".");
  if (dot <= 0 || dot === base.length - 1) return null;
  const ext = base.slice(dot + 1).toLowerCase();
  if (!WORKSPACE_FILE_EXTS.has(ext)) return null;
  return clean.join("/");
}

export function parseAgentMemoryFilePath(raw: string): string | null {
  let s = raw.trim();
  if (!s || s.length > 320) return null;
  if (/^[a-z][a-z0-9+.-]*:/i.test(s) || s.startsWith("//")) return null;
  s = stripFileAnchor(s);
  const m = s.match(AGENT_MEMORY_ABS_RE);
  if (!m) return null;
  return validateRelativeFileSegments(m[1]);
}

/**
 * Extracts a clean workspace-relative file path from an agent's inline code, link href, or prose token.
 * Rejects URLs, traversal, shell commands, arbitrary absolute paths, and secret filenames.
 */
export function parseWorkspaceFilePath(raw: string): string | null {
  let s = raw.trim();
  if (!s || s.length > 260) return null;
  if (/^[a-z][a-z0-9+.-]*:/i.test(s) || s.startsWith("//")) return null;

  // Strip optional line/column anchors like :42, :42:5, :10-20, #L12, #L12-L20.
  s = stripFileAnchor(s);
  if (!s) return null;

  // Allow absolute paths only when they point inside an agent's .sumi/.../workspace/ directory.
  if (s.startsWith("/")) {
    const wsMatch = s.match(AGENT_WORKSPACE_ABS_RE);
    if (!wsMatch) return null;
    s = wsMatch[1];
  }

  return validateRelativeFileSegments(s);
}

/**
 * Returns a clean absolute path string (`/...` or `~/...`) when an inline-code token represents
 * a filesystem path that users may want to copy, even when it is not a previewable file link.
 */
export function parseCopyablePath(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 320) return null;
  if (/^[a-z][a-z0-9+.-]*:/i.test(trimmed) || trimmed.startsWith("//")) return null;
  if (/[\s\\*?<>|"'()[\]{};&$!=,\0]/.test(trimmed)) return null;
  if (trimmed.includes("...") || trimmed.includes("…")) return null;

  const stripped = stripFileAnchor(trimmed);
  if (!stripped) return null;

  const segs = stripped.split("/").filter(Boolean);
  if (segs.some((seg) => seg === "." || seg === "..")) {
    return null;
  }

  if (stripped.startsWith("~/")) {
    return stripped.length > 2 ? trimmed : null;
  }
  if (stripped.startsWith("/")) {
    return segs.length >= 2 ? trimmed : null;
  }
  return null;
}

function normalizeCandidateProbe(raw: string): string | null {
  const local = parseLocalFilePath(raw);
  if (local) return local;
  const memAbs = parseAgentMemoryFilePath(raw);
  if (memAbs) {
    const trimmed = stripFileAnchor(raw.trim());
    return trimmed || null;
  }
  const ws = parseWorkspaceFilePath(raw);
  if (ws) {
    const trimmed = stripFileAnchor(raw.trim());
    if (trimmed.startsWith("/") && AGENT_WORKSPACE_ABS_RE.test(trimmed)) {
      return trimmed;
    }
    return ws;
  }
  return null;
}

function extractFileCandidates(markdown: string): { paths: string[]; localDirs: string[] } {
  const dirs = new Set<string>();
  const byBase = new Map<string, string>();
  const rawTokens: string[] = [];

  const recordLocal = (localPath: string) => {
    const idx = localPath.lastIndexOf("/");
    if (idx > 0) {
      const base = localPath.slice(idx + 1).toLowerCase();
      if (base && !byBase.has(base)) byBase.set(base, localPath);
      const dir = localPath.slice(0, idx);
      if (dir && dir !== "~") dirs.add(dir);
    }
  };

  const inspectToken = (token: string) => {
    const local = parseLocalFilePath(token);
    if (local) {
      recordLocal(local);
      rawTokens.push(local);
      return;
    }
    const dir = parseLocalDirHint(token);
    if (dir) {
      dirs.add(dir);
      return;
    }
    const probe = normalizeCandidateProbe(token);
    if (probe) rawTokens.push(probe);
  };

  const lines = markdown.split(/\r?\n/);
  let fenceChar = "";
  let fenceLen = 0;

  for (const line of lines) {
    if (fenceChar) {
      const closeRe = new RegExp(`^\\s{0,3}${fenceChar}{${fenceLen},}\\s*$`);
      if (closeRe.test(line)) {
        fenceChar = "";
        fenceLen = 0;
      }
      continue;
    }
    const fm = FENCE_OPEN_RE.exec(line);
    if (fm) {
      fenceChar = fm[1][0];
      fenceLen = fm[1].length;
      continue;
    }

    // Scan inline code spans.
    const codeRe = /`([^`\n]+)`/g;
    let cm = codeRe.exec(line);
    while (cm) {
      inspectToken(cm[1]);
      cm = codeRe.exec(line);
    }

    // Scan markdown link targets [label](url).
    const linkRe = /\]\(([^)\s]+)\)/g;
    let lm = linkRe.exec(line);
    while (lm) {
      inspectToken(lm[1]);
      lm = linkRe.exec(line);
    }

    // Scan plain text file tokens and directory hints.
    PLAIN_FILE_RE.lastIndex = 0;
    let pm = PLAIN_FILE_RE.exec(line);
    while (pm) {
      inspectToken(pm[2]);
      pm = PLAIN_FILE_RE.exec(line);
    }
    PLAIN_LOCAL_DIR_RE.lastIndex = 0;
    let dm = PLAIN_LOCAL_DIR_RE.exec(line);
    while (dm) {
      const dir = parseLocalDirHint(dm[2]);
      if (dir) dirs.add(dir);
      dm = PLAIN_LOCAL_DIR_RE.exec(line);
    }
  }

  const paths = new Set<string>();
  for (const tok of rawTokens) {
    if (!tok.includes("/")) {
      const fromBase = byBase.get(tok.toLowerCase());
      if (fromBase) {
        paths.add(fromBase);
        continue;
      }
    }
    paths.add(tok);
  }
  return {
    paths: Array.from(paths),
    localDirs: Array.from(dirs),
  };
}

class MarkdownErrorBoundary extends Component<{ body: string; children: ReactNode }, { body: string; failed: boolean }> {
  state = { body: this.props.body, failed: false };
  static getDerivedStateFromProps(props: { body: string }, state: { body: string; failed: boolean }) {
    return props.body !== state.body ? { body: props.body, failed: false } : null;
  }
  static getDerivedStateFromError() {
    return { failed: true };
  }
  render() {
    if (this.state.failed) {
      return <pre className="whitespace-pre-wrap break-words font-mono text-footnote text-fg-2">{this.props.body}</pre>;
    }
    return this.props.children;
  }
}

interface MdastNode {
  type: string;
  value?: string;
  url?: string;
  children?: MdastNode[];
  data?: {
    hName?: string;
    hProperties?: Record<string, string | boolean>;
  };
}

const SKIP_TYPES = new Set(["code", "inlineCode", "link", "linkReference", "html", "definition"]);

// Matches plain-text file paths like ~/repo/DESIGN.md, docs/plan.md, ./notes.md, or src/app.ts:42 without eating URLs or emails.
const PLAIN_FILE_RE = /(^|[^A-Za-z0-9_@:/~])((?:~\/|\.\/|\/)?(?:[A-Za-z0-9._-]+\/)*[A-Za-z0-9_-]+\.[A-Za-z0-9]{1,10}(?::\d+(?::\d+)?(?:-\d+(?::\d+)?)?|#L\d+(?:C\d+)?(?:-L?\d+(?:C\d+)?)?)?)(?![A-Za-z0-9_/@])/giu;

const PLAIN_LOCAL_DIR_RE = /(^|[^A-Za-z0-9_@:/~])((?:~\/|\/(?:Users|home)\/)[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)+)(?![A-Za-z0-9_/@.])/gu;

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Remark plugin that turns `@display_name` (plus `@all`) and `#<task_number>` inside plain text
 * nodes into interactive chips, and optionally turns workspace/local file paths in agent messages
 * (inline code, links, and plain text) into clickable file links.
 */
type ResolvedFileAttr = "data-local-file" | "data-workspace-file" | "data-memory-file";

function createRemarkRefs(
  names: string[],
  taskNumbers: number[],
  detectFiles: boolean,
  detectMemoryFiles: boolean,
  detectLocalFiles: boolean,
  resolvedFiles: Map<string, ResolvedAgentFile> | null = null,
) {
  const uniqueNames = Array.from(new Set(["all", ...names.map((n) => n.toLowerCase())])).sort((a, b) => b.length - a.length);
  const nameAlt = uniqueNames.map(escapeRegex).join("|");
  const numAlt = taskNumbers.length > 0 ? Array.from(new Set(taskNumbers)).sort((a, b) => b - a).join("|") : "";
  const detectAnyFile = detectFiles || detectMemoryFiles || detectLocalFiles;

  // Group 1: boundary prefix; Group 2: [Image #N]/[File #N: name] token; Group 3: attachment index; Group 4: artifact:<slug>; Group 5: @mention name; Group 6: #task number.
  const branches = [
    `(\\[(?:Image|File)\\s+#(\\d+)(?::\\s*[^\\]]+)?\\])`,
    `artifact:([A-Za-z0-9][A-Za-z0-9._-]*[A-Za-z0-9]|[A-Za-z0-9])(?![A-Za-z0-9_-])`,
    `@(${nameAlt})(?![A-Za-z0-9_])`,
  ];
  if (numAlt) branches.push(`#(${numAlt})(?![0-9A-Za-z_])`);
  const pattern = new RegExp(`(^|[^A-Za-z0-9_#])(?:${branches.join("|")})`, "giu");

  function collectLocalContext(root: MdastNode): { byBase: Map<string, string>; onlyDir: string | null } {
    const byBase = new Map<string, string>();
    const dirs = new Set<string>();
    const recordLocalFile = (localPath: string) => {
      const idx = localPath.lastIndexOf("/");
      if (idx > 0) {
        const base = localPath.slice(idx + 1).toLowerCase();
        if (base && !byBase.has(base)) byBase.set(base, localPath);
        const dir = localPath.slice(0, idx);
        if (dir && dir !== "~") dirs.add(dir);
      }
    };
    const scanText = (val: string) => {
      PLAIN_FILE_RE.lastIndex = 0;
      let m = PLAIN_FILE_RE.exec(val);
      while (m) {
        const local = parseLocalFilePath(m[2]);
        if (local) recordLocalFile(local);
        m = PLAIN_FILE_RE.exec(val);
      }
      PLAIN_LOCAL_DIR_RE.lastIndex = 0;
      let dm = PLAIN_LOCAL_DIR_RE.exec(val);
      while (dm) {
        const dir = parseLocalDirHint(dm[2]);
        if (dir) dirs.add(dir);
        dm = PLAIN_LOCAL_DIR_RE.exec(val);
      }
    };
    const visit = (node: MdastNode) => {
      if (node.type === "inlineCode" && typeof node.value === "string") {
        const local = parseLocalFilePath(node.value);
        if (local) recordLocalFile(local);
        else {
          const dir = parseLocalDirHint(node.value);
          if (dir) dirs.add(dir);
        }
        return;
      }
      if (node.type === "link" && typeof node.url === "string") {
        const local = parseLocalFilePath(node.url);
        if (local) recordLocalFile(local);
      }
      if (node.type === "text" && typeof node.value === "string") {
        scanText(node.value);
        return;
      }
      if (!node.children || node.type === "code" || node.type === "html") return;
      for (const ch of node.children) visit(ch);
    };
    visit(root);
    const onlyDir = dirs.size === 1 ? Array.from(dirs)[0] : null;
    return { byBase, onlyDir };
  }

  return () => (tree: MdastNode) => {
    const localCtx = detectLocalFiles ? collectLocalContext(tree) : { byBase: new Map<string, string>(), onlyDir: null };

    const resolveToken = (raw: string): { attr: ResolvedFileAttr; path: string } | null => {
      if (!detectAnyFile) return null;

      if (resolvedFiles !== null) {
        let probe = normalizeCandidateProbe(raw);
        if (!probe) return null;
        if (detectLocalFiles && !probe.includes("/")) {
          const fromBase = localCtx.byBase.get(probe.toLowerCase());
          if (fromBase) probe = fromBase;
        }
        const hit = resolvedFiles.get(probe);
        if (!hit || !hit.scope || !hit.path) return null;
        if (hit.scope === "workspace" && detectFiles) return { attr: "data-workspace-file", path: hit.path };
        if (hit.scope === "memory" && detectMemoryFiles) return { attr: "data-memory-file", path: hit.path };
        if (hit.scope === "local" && detectLocalFiles) return { attr: "data-local-file", path: hit.path };
        return null;
      }

      if (detectLocalFiles) {
        const local = parseLocalFilePath(raw);
        if (local) return { attr: "data-local-file", path: local };
      }
      if (detectMemoryFiles) {
        const memAbs = parseAgentMemoryFilePath(raw);
        if (memAbs) return { attr: "data-memory-file", path: memAbs };
      }
      const ws = parseWorkspaceFilePath(raw);
      if (!ws) return null;
      if (detectLocalFiles) {
        if (!ws.includes("/")) {
          const fromBase = localCtx.byBase.get(ws.toLowerCase());
          if (fromBase) return { attr: "data-local-file", path: fromBase };
        }
        if (localCtx.onlyDir) return { attr: "data-local-file", path: `${localCtx.onlyDir}/${ws}` };
      }
      if (detectFiles) return { attr: "data-workspace-file", path: ws };
      return null;
    };

    function transformPlainFiles(value: string): MdastNode[] | null {
      PLAIN_FILE_RE.lastIndex = 0;
      let match = PLAIN_FILE_RE.exec(value);
      if (!match) return null;

      const out: MdastNode[] = [];
      let cursor = 0;
      let changed = false;
      while (match) {
        const prefix = match[1];
        const token = match[2];
        const start = match.index + prefix.length;
        const resolved = resolveToken(token);
        if (resolved) {
          if (start > cursor) {
            out.push({ type: "text", value: value.slice(cursor, start) });
          }
          out.push({
            type: "sumiFileRef",
            data: {
              hName: "span",
              hProperties: { [resolved.attr]: resolved.path },
            },
            children: [{ type: "text", value: token }],
          });
          cursor = start + token.length;
          changed = true;
        }
        match = PLAIN_FILE_RE.exec(value);
      }
      if (!changed) return null;
      if (cursor < value.length) {
        out.push({ type: "text", value: value.slice(cursor) });
      }
      return out;
    }

    function transformText(value: string): MdastNode[] | null {
      pattern.lastIndex = 0;
      let match = pattern.exec(value);
      if (!match) {
        return detectAnyFile ? transformPlainFiles(value) : null;
      }

      const out: MdastNode[] = [];
      let cursor = 0;
      while (match) {
        const prefix = match[1];
        const attToken = match[2];
        const attNum = match[3];
        const artSlug = match[4];
        const mention = match[5];
        const taskNum = match[6];
        const start = match.index + prefix.length;
        if (start > cursor) {
          const chunk = value.slice(cursor, start);
          const fileParts = detectAnyFile ? transformPlainFiles(chunk) : null;
          if (fileParts) out.push(...fileParts);
          else out.push({ type: "text", value: chunk });
        }
        if (attToken && attNum) {
          out.push({
            type: "sumiAttachmentRef",
            data: {
              hName: "span",
              hProperties: { "data-attachment-ref": attNum },
            },
            children: [{ type: "text", value: attToken }],
          });
          cursor = start + attToken.length;
        } else if (artSlug) {
          out.push({
            type: "sumiArtifactRef",
            data: {
              hName: "span",
              hProperties: { "data-artifact-ref": artSlug.toLowerCase() },
            },
            children: [{ type: "text", value: `artifact:${artSlug}` }],
          });
          cursor = start + 9 + artSlug.length;
        } else if (mention) {
          out.push({
            type: "sumiMention",
            data: {
              hName: "span",
              hProperties: { "data-mention": mention.toLowerCase() },
            },
            children: [{ type: "text", value: `@${mention}` }],
          });
          cursor = start + 1 + mention.length;
        } else if (taskNum) {
          out.push({
            type: "sumiTaskRef",
            data: {
              hName: "span",
              hProperties: { "data-task-ref": taskNum },
            },
            children: [{ type: "text", value: `#${taskNum}` }],
          });
          cursor = start + 1 + taskNum.length;
        }
        match = pattern.exec(value);
      }
      if (cursor < value.length) {
        const tail = value.slice(cursor);
        const fileParts = detectAnyFile ? transformPlainFiles(tail) : null;
        if (fileParts) out.push(...fileParts);
        else out.push({ type: "text", value: tail });
      }
      return out;
    }

    function walk(node: MdastNode) {
      if (!node.children || SKIP_TYPES.has(node.type)) return;
      const next: MdastNode[] = [];
      let changed = false;
      for (const child of node.children) {
        if (child.type === "text" && typeof child.value === "string") {
          const parts = transformText(child.value);
          if (parts) {
            next.push(...parts);
            changed = true;
            continue;
          }
        } else if (child.type === "inlineCode" && typeof child.value === "string") {
          const artSlug = parseArtifactRefSlug(child.value);
          if (artSlug) {
            next.push({
              type: "sumiArtifactRef",
              data: {
                hName: "span",
                hProperties: { "data-artifact-ref": artSlug },
              },
              children: [{ type: "text", value: child.value.trim() }],
            });
            changed = true;
            continue;
          }
          if (detectAnyFile) {
            const resolved = resolveToken(child.value);
            if (resolved) {
              next.push({
                type: "sumiFileRef",
                data: {
                  hName: "span",
                  hProperties: { [resolved.attr]: resolved.path },
                },
                children: [{ type: "text", value: child.value }],
              });
              changed = true;
              continue;
            }
          }
          const copyPath = parseCopyablePath(child.value);
          if (copyPath) {
            next.push({
              type: "sumiCopyablePath",
              data: {
                hName: "span",
                hProperties: { "data-copyable-path": copyPath },
              },
              children: [{ type: "text", value: child.value }],
            });
            changed = true;
            continue;
          }
        } else if (child.type === "link" && typeof child.url === "string") {
          const artSlug = parseArtifactRefSlug(child.url);
          if (artSlug) {
            child.data = {
              ...child.data,
              hProperties: {
                ...(child.data?.hProperties ?? {}),
                "data-artifact-ref": artSlug,
              },
            };
          } else if (detectAnyFile) {
            const resolved = resolveToken(child.url);
            if (resolved) {
              child.data = {
                ...child.data,
                hProperties: {
                  ...(child.data?.hProperties ?? {}),
                  [resolved.attr]: resolved.path,
                },
              };
            }
          }
        } else {
          walk(child);
        }
        next.push(child);
      }
      if (changed) node.children = next;
    }

    walk(tree);
  };
}

const REMARK_REFS_CACHE_MAX = 16;
const remarkRefsCache = new Map<string, ReturnType<typeof createRemarkRefs>>();

function getCachedRemarkRefs(
  cacheKey: string,
  names: string[],
  taskNumbers: number[],
  detectFiles: boolean,
  detectMemoryFiles: boolean,
  detectLocalFiles: boolean,
) {
  const hit = remarkRefsCache.get(cacheKey);
  if (hit) {
    remarkRefsCache.delete(cacheKey);
    remarkRefsCache.set(cacheKey, hit);
    return hit;
  }
  const plugin = createRemarkRefs(names, taskNumbers, detectFiles, detectMemoryFiles, detectLocalFiles, null);
  remarkRefsCache.set(cacheKey, plugin);
  while (remarkRefsCache.size > REMARK_REFS_CACHE_MAX) {
    const oldest = remarkRefsCache.keys().next().value;
    if (!oldest) break;
    remarkRefsCache.delete(oldest);
  }
  return plugin;
}

function createRemarkSearchHighlight(query: string, caseSensitive: boolean) {
  const needle = caseSensitive ? query : query.toLowerCase();

  function splitValue(value: string): MdastNode[] | null {
    const haystack = caseSensitive ? value : value.toLowerCase();
    let idx = haystack.indexOf(needle, 0);
    if (idx === -1) return null;
    const out: MdastNode[] = [];
    let cursor = 0;
    while (idx !== -1) {
      if (idx > cursor) out.push({ type: "text", value: value.slice(cursor, idx) });
      out.push({
        type: "sumiSearchMatch",
        data: {
          hName: "mark",
          hProperties: { "data-doc-search-match": "" },
        },
        children: [{ type: "text", value: value.slice(idx, idx + needle.length) }],
      });
      cursor = idx + needle.length;
      idx = haystack.indexOf(needle, cursor);
    }
    if (cursor < value.length) out.push({ type: "text", value: value.slice(cursor) });
    return out;
  }

  return () => (tree: MdastNode) => {
    function walk(node: MdastNode) {
      if (!node.children || node.type === "code" || node.type === "html") return;
      const next: MdastNode[] = [];
      let changed = false;
      for (const child of node.children) {
        if (child.type === "text" && typeof child.value === "string") {
          const parts = splitValue(child.value);
          if (parts) {
            next.push(...parts);
            changed = true;
            continue;
          }
        } else if (child.type === "inlineCode" && typeof child.value === "string") {
          const parts = splitValue(child.value);
          if (parts) {
            next.push({
              type: "sumiInlineCodeSearch",
              data: { hName: "code" },
              children: parts,
            });
            changed = true;
            continue;
          }
        } else {
          walk(child);
        }
        next.push(child);
      }
      if (changed) node.children = next;
    }
    walk(tree);
  };
}

const DETAILS_SINGLE_RE = /^\s{0,3}<details(\s[^>]*)?>([\s\S]*)<\/details>\s*$/i;
const DETAILS_OPEN_LINE_RE = /^\s{0,3}<details(\s[^>]*)?>(.*)$/i;
const DETAILS_CLOSE_LINE_RE = /^\s{0,3}<\/details>\s*$/i;
const DETAILS_OPEN_ATTR_RE = /(?:^|\s)open(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]*)))?(?=\s|$)/i;
const SUMMARY_SINGLE_RE = /^\s*<summary(?:\s[^>]*)?>([\s\S]*?)<\/summary>([\s\S]*)$/i;
const SUMMARY_OPEN_RE = /^\s*<summary(?:\s[^>]*)?>(.*)$/i;
const SUMMARY_CLOSE_RE = /^([\s\S]*?)<\/summary>([\s\S]*)$/i;
const FENCE_OPEN_RE = /^\s{0,3}(`{3,}|~{3,})/;

function hasOpenAttr(attrs: string | undefined): boolean {
  if (!attrs) return false;
  const m = DETAILS_OPEN_ATTR_RE.exec(attrs);
  if (!m) return false;
  const val = (m[1] ?? m[2] ?? m[3] ?? "").trim().toLowerCase();
  return val !== "false";
}

function normalizeSummaryInline(raw: string): string {
  return raw
    .replace(/<(?:b|strong)\b[^>]*>([\s\S]*?)<\/(?:b|strong)>/gi, "**$1**")
    .replace(/<(?:i|em)\b[^>]*>([\s\S]*?)<\/(?:i|em)>/gi, "*$1*")
    .replace(/<code\b[^>]*>([\s\S]*?)<\/code>/gi, "`$1`")
    .trim();
}

function emitDetailsBlock(openAttr: boolean, summaryText: string | null, bodyLines: string[]): string[] {
  const out: string[] = ["", openAttr ? "<details open>" : "<details>", ""];
  if (summaryText !== null) {
    const cleaned = normalizeSummaryInline(summaryText);
    if (cleaned) {
      out.push("<summary>", "", cleaned, "", "</summary>", "");
    }
  }
  if (bodyLines.length > 0) {
    out.push(...bodyLines);
  }
  out.push("", "</details>", "");
  return out;
}

function normalizeDetailsLines(lines: string[]): string[] {
  type TopBlock =
    | { kind: "single"; line: number; openAttr: boolean; inner: string }
    | { kind: "multi"; openLine: number; closeLine: number; openAttr: boolean; openRest: string };

  const blocksByStart = new Map<number, TopBlock>();
  const stack: Array<{ line: number; openAttr: boolean; rest: string }> = [];
  let fenceChar = "";
  let fenceLen = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (fenceChar) {
      const closeRe = new RegExp(`^\\s{0,3}${fenceChar}{${fenceLen},}\\s*$`);
      if (closeRe.test(line)) {
        fenceChar = "";
        fenceLen = 0;
      }
      continue;
    }
    const fenceMatch = FENCE_OPEN_RE.exec(line);
    if (fenceMatch) {
      fenceChar = fenceMatch[1][0];
      fenceLen = fenceMatch[1].length;
      continue;
    }

    const singleMatch = DETAILS_SINGLE_RE.exec(line);
    if (singleMatch) {
      if (stack.length === 0) {
        blocksByStart.set(i, {
          kind: "single",
          line: i,
          openAttr: hasOpenAttr(singleMatch[1]),
          inner: singleMatch[2],
        });
      }
      continue;
    }

    const openMatch = DETAILS_OPEN_LINE_RE.exec(line);
    if (openMatch) {
      stack.push({ line: i, openAttr: hasOpenAttr(openMatch[1]), rest: openMatch[2] });
      continue;
    }

    if (stack.length > 0 && DETAILS_CLOSE_LINE_RE.test(line)) {
      const entry = stack.pop()!;
      if (stack.length === 0) {
        blocksByStart.set(entry.line, {
          kind: "multi",
          openLine: entry.line,
          closeLine: i,
          openAttr: entry.openAttr,
          openRest: entry.rest,
        });
      }
    }
  }

  if (blocksByStart.size === 0) return lines;

  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const block = blocksByStart.get(i);
    if (!block) {
      out.push(lines[i]);
      continue;
    }

    if (block.kind === "single") {
      const sm = SUMMARY_SINGLE_RE.exec(block.inner);
      if (sm) {
        const body = sm[2].trim();
        out.push(...emitDetailsBlock(block.openAttr, sm[1], body ? [body] : []));
      } else {
        const body = block.inner.trim();
        out.push(...emitDetailsBlock(block.openAttr, null, body ? [body] : []));
      }
      continue;
    }

    const innerLines: string[] = [];
    if (block.openRest.trim()) innerLines.push(block.openRest);
    for (let j = block.openLine + 1; j < block.closeLine; j++) {
      innerLines.push(lines[j]);
    }

    let summaryText: string | null = null;
    let bodyStart = 0;
    while (bodyStart < innerLines.length && innerLines[bodyStart].trim() === "") bodyStart++;

    let bodyLines: string[];
    if (bodyStart < innerLines.length) {
      const firstLine = innerLines[bodyStart];
      const singleSum = SUMMARY_SINGLE_RE.exec(firstLine);
      if (singleSum) {
        summaryText = singleSum[1];
        const restAfterSummary = singleSum[2].trim();
        bodyLines = [
          ...(restAfterSummary ? [restAfterSummary] : []),
          ...innerLines.slice(bodyStart + 1),
        ];
      } else {
        const openSum = SUMMARY_OPEN_RE.exec(firstLine);
        if (openSum) {
          let closeIdx = -1;
          let closeBefore = "";
          let closeAfter = "";
          for (let k = bodyStart + 1; k < innerLines.length; k++) {
            const cm = SUMMARY_CLOSE_RE.exec(innerLines[k]);
            if (cm) {
              closeIdx = k;
              closeBefore = cm[1];
              closeAfter = cm[2].trim();
              break;
            }
          }
          if (closeIdx !== -1) {
            summaryText = [openSum[1], ...innerLines.slice(bodyStart + 1, closeIdx), closeBefore]
              .map((s) => s.trim())
              .filter(Boolean)
              .join(" ");
            bodyLines = [
              ...(closeAfter ? [closeAfter] : []),
              ...innerLines.slice(closeIdx + 1),
            ];
          } else {
            bodyLines = innerLines.slice(bodyStart);
          }
        } else {
          bodyLines = innerLines.slice(bodyStart);
        }
      }
    } else {
      bodyLines = [];
    }

    const normalizedBody = normalizeDetailsLines(bodyLines);
    out.push(...emitDetailsBlock(block.openAttr, summaryText, normalizedBody));
    i = block.closeLine;
  }

  return out;
}

/**
 * Fence-aware pre-normalizer for whitelisted `<details>` / `<summary>` blocks so CommonMark parses
 * their inner body and adjacent content as full Markdown instead of swallowing them as raw HTML.
 */
export function normalizeDetailsBlocks(markdown: string): string {
  if (!/<details[\s>]/i.test(markdown)) return markdown;
  return normalizeDetailsLines(markdown.split(/\r?\n/)).join("\n");
}

const MDAST_DETAILS_OPEN_RE = /^<details(\s+open)?\s*>$/i;
const MDAST_DETAILS_CLOSE_RE = /^<\/details>$/i;
const MDAST_SUMMARY_OPEN_RE = /^<summary>$/i;
const MDAST_SUMMARY_CLOSE_RE = /^<\/summary>$/i;

function isHtmlTag(node: MdastNode, re: RegExp): RegExpExecArray | null {
  if (node.type !== "html" || typeof node.value !== "string") return null;
  return re.exec(node.value.trim());
}

function remarkSoftBreaks() {
  return (tree: MdastNode) => {
    const walk = (node: MdastNode) => {
      if (!node.children || node.type === "code" || node.type === "inlineCode" || node.type === "html") return;
      const next: MdastNode[] = [];
      for (const child of node.children) {
        if (child.type === "text" && typeof child.value === "string" && child.value.includes("\n")) {
          const parts = child.value.split(/\r?\n/);
          parts.forEach((part, idx) => {
            if (part) next.push({ type: "text", value: part });
            if (idx < parts.length - 1) next.push({ type: "break" });
          });
        } else {
          walk(child);
          next.push(child);
        }
      }
      node.children = next;
    };
    walk(tree);
  };
}

function remarkDetails() {
  return (tree: MdastNode) => {
    function walk(node: MdastNode) {
      if (!node.children || node.type === "code" || node.type === "html") return;

      const out: MdastNode[] = [];
      const stack: Array<{ openNode: MdastNode; isOpen: boolean; children: MdastNode[] }> = [];

      const pushToCurrent = (child: MdastNode) => {
        if (stack.length > 0) stack[stack.length - 1].children.push(child);
        else out.push(child);
      };

      for (const child of node.children) {
        const openMatch = isHtmlTag(child, MDAST_DETAILS_OPEN_RE);
        if (openMatch) {
          stack.push({ openNode: child, isOpen: Boolean(openMatch[1]), children: [] });
          continue;
        }

        if (stack.length > 0 && isHtmlTag(child, MDAST_DETAILS_CLOSE_RE)) {
          const frame = stack.pop()!;
          let summaryChildren: MdastNode[] = [{ type: "text", value: "Details" }];
          let bodyChildren = frame.children;

          if (frame.children.length > 0 && isHtmlTag(frame.children[0], MDAST_SUMMARY_OPEN_RE)) {
            const closeSumIdx = frame.children.findIndex((c, idx) => idx > 0 && Boolean(isHtmlTag(c, MDAST_SUMMARY_CLOSE_RE)));
            if (closeSumIdx !== -1) {
              const rawSummary = frame.children.slice(1, closeSumIdx);
              if (rawSummary.length === 1 && rawSummary[0].type === "paragraph" && rawSummary[0].children?.length) {
                summaryChildren = rawSummary[0].children;
              } else if (rawSummary.length > 0) {
                summaryChildren = rawSummary.flatMap((n) => (n.type === "paragraph" && n.children ? n.children : [n]));
              }
              bodyChildren = frame.children.slice(closeSumIdx + 1);
            }
          }

          const detailsChildren: MdastNode[] = [
            {
              type: "sumiSummary",
              data: { hName: "summary" },
              children: summaryChildren,
            },
          ];
          if (bodyChildren.length > 0) {
            detailsChildren.push({
              type: "sumiDetailsBody",
              data: { hName: "div", hProperties: { className: "md-details-body" } },
              children: bodyChildren,
            });
          }

          const detailsNode: MdastNode = {
            type: "sumiDetails",
            data: {
              hName: "details",
              hProperties: {
                "data-sumi-details": "",
                ...(frame.isOpen ? { open: true } : {}),
              },
            },
            children: detailsChildren,
          };
          pushToCurrent(detailsNode);
          continue;
        }

        walk(child);
        pushToCurrent(child);
      }

      // Defensive flush if an unmatched <details> somehow reached mdast.
      while (stack.length > 0) {
        const frame = stack.shift()!;
        out.push(frame.openNode, ...frame.children);
      }

      node.children = out;
    }

    walk(tree);
  };
}

function extractPlainText(node: ReactNode): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(extractPlainText).join("");
  if (node && typeof node === "object" && "props" in node) {
    return extractPlainText((node as { props?: { children?: ReactNode } }).props?.children);
  }
  return "";
}

function isAbsolutePath(value: string): boolean {
  return value.startsWith("/") || value.startsWith("~/");
}

function InlineFilePath({
  copyValue,
  href,
  dataAttrName,
  dataAttrValue,
  mono = false,
  onOpen,
  children,
}: {
  copyValue: string;
  href?: string;
  dataAttrName?: string;
  dataAttrValue?: string;
  mono?: boolean;
  onOpen?: () => void;
  children: ReactNode;
}) {
  const [copied, setCopied] = useState(false);
  const copyTimerRef = useRef<number | null>(null);
  const labelText = extractPlainText(children).trim();
  const canCopy = isAbsolutePath(copyValue) && (!mono || isAbsolutePath(labelText));

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
    };
  }, []);

  const handleCopy = (e: MouseEvent<HTMLButtonElement>) => {
    e.preventDefault();
    e.stopPropagation();
    const clip = navigator.clipboard;
    if (clip?.writeText) {
      void clip.writeText(copyValue).catch(() => {});
    }
    setCopied(true);
    if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
    copyTimerRef.current = window.setTimeout(() => {
      copyTimerRef.current = null;
      setCopied(false);
    }, 1500);
  };

  const handleLinkClick = (e: MouseEvent<HTMLAnchorElement>) => {
    e.preventDefault();
    onOpen?.();
  };

  const dataProps = dataAttrName && dataAttrValue ? { [dataAttrName]: dataAttrValue } : {};
  const linkTitle =
    !mono && onOpen && labelText && labelText !== copyValue ? `Click to open\n${copyValue}` : "Click to open";

  if (onOpen && !canCopy) {
    return (
      <a
        href={href}
        {...dataProps}
        title={linkTitle}
        onClick={handleLinkClick}
        className={mono ? "md-file-link md-file-link--mono" : "md-file-link"}
      >
        {children}
      </a>
    );
  }

  return (
    <span className={onOpen ? "md-file-ref md-file-ref--link" : "md-file-ref md-file-ref--path"}>
      {onOpen ? (
        <a
          href={href}
          {...dataProps}
          title={linkTitle}
          onClick={handleLinkClick}
          className={mono ? "md-file-link md-file-link--mono" : "md-file-link"}
        >
          {children}
        </a>
      ) : (
        <code data-copyable-path={copyValue} className="md-file-code">
          {children}
        </code>
      )}
      {canCopy && (
        <button
          type="button"
          className="md-file-copy-btn"
          data-copied={copied ? "true" : undefined}
          aria-label={copied ? "Copied" : `Copy path ${copyValue}`}
          title={copied ? "Copied" : "Copy path"}
          onClick={handleCopy}
        >
          {copied ? <Check className="size-3" aria-hidden="true" /> : <Copy className="size-3" aria-hidden="true" />}
        </button>
      )}
    </span>
  );
}

function ChatBlockquote({ children }: { children?: ReactNode }) {
  return (
    <blockquote className="quote-surface chat-quote flex items-start gap-1.5 px-2 py-1">
      <Quote aria-hidden className="size-3.5 shrink-0 mt-0.5" />
      <div className="min-w-0 self-center space-y-1">{children}</div>
    </blockquote>
  );
}

export const MessageBody = memo(function MessageBody({
  body,
  members,
  tasks = [],
  artifacts,
  attachments = [],
  boot,
  selfID,
  fileResolveContext,
  onSelectMember,
  onSelectTask,
  onSelectArtifact,
  onSelectAttachment,
  onOpenWorkspaceFile,
  onOpenMemoryFile,
  onOpenLocalFile,
  highlightQuery,
  highlightCaseSensitive = false,
  variant = "chat",
}: {
  body: string;
  members: Member[];
  tasks?: Task[];
  artifacts?: Artifact[];
  attachments?: Attachment[];
  boot?: BootstrapData;
  selfID?: string;
  fileResolveContext?: FileResolveContext;
  onSelectMember?: (member: Member) => void;
  onSelectTask?: (task: Task) => void;
  onSelectArtifact?: (artifactIDOrSlug: string) => void;
  onSelectAttachment?: (attachment: Attachment) => void;
  onOpenWorkspaceFile?: (filePath: string) => void;
  onOpenMemoryFile?: (filePath: string) => void;
  onOpenLocalFile?: (filePath: string) => void;
  highlightQuery?: string;
  highlightCaseSensitive?: boolean;
  variant?: "chat" | "document";
}) {
  const effectiveArtifacts = artifacts ?? boot?.artifacts ?? EMPTY_ARTIFACTS;
  const membersRef = useRef(members);
  membersRef.current = members;
  const tasksRef = useRef(tasks);
  tasksRef.current = tasks;
  const artifactsRef = useRef(effectiveArtifacts);
  artifactsRef.current = effectiveArtifacts;
  const attachmentsRef = useRef(attachments);
  attachmentsRef.current = attachments;
  const bootRef = useRef(boot);
  bootRef.current = boot;

  // Key by names and task numbers only so agent state ticks never re-parse markdown.
  const memberSig = useMemo(() => members.map((m) => `${m.id}:${m.display_name}:${m.kind}`).join("\0"), [members]);
  const taskSig = useMemo(() => tasks.map((t) => `${t.id}:${t.number}:${t.status}:${t.title}`).join("\0"), [tasks]);
  const artifactSig = useMemo(() => effectiveArtifacts.map((a) => `${a.id}:${a.slug}:${a.title}:${a.current_version}`).join("\0"), [effectiveArtifacts]);
  const attachmentSig = useMemo(() => attachments.map((a, i) => `${a.id}:${a.index ?? i + 1}:${a.name}`).join("\0"), [attachments]);
  const clickableFile = Boolean(onOpenWorkspaceFile);
  const clickableMemoryFile = Boolean(onOpenMemoryFile);
  const clickableLocalFile = Boolean(onOpenLocalFile);
  const normalizedBody = useMemo(() => normalizeDetailsBlocks(body), [body]);

  const fileCandidates = useMemo(() => {
    if (!fileResolveContext || (!clickableFile && !clickableMemoryFile && !clickableLocalFile)) {
      return { paths: [] as string[], localDirs: [] as string[] };
    }
    return extractFileCandidates(normalizedBody);
  }, [normalizedBody, fileResolveContext, clickableFile, clickableMemoryFile, clickableLocalFile]);

  const resolvedFiles = useResolvedAgentFiles(
    clickableFile || clickableMemoryFile || clickableLocalFile ? fileResolveContext : undefined,
    fileCandidates.paths,
    fileCandidates.localDirs,
  );
  const resolvedFilesRef = useRef(resolvedFiles);
  resolvedFilesRef.current = resolvedFiles;

  const resolvedSig = useMemo(() => {
    if (resolvedFiles === null) return "sync";
    if (resolvedFiles.size === 0) return "empty";
    const parts: string[] = [];
    for (const [k, v] of resolvedFiles.entries()) {
      if (v.scope) parts.push(`${k}=${v.scope}:${v.path ?? ""}`);
    }
    return parts.sort().join("\u0001");
  }, [resolvedFiles]);

  const memberByKey = useMemo(() => {
    const map = new Map<string, Member>();
    for (const m of membersRef.current) map.set(m.display_name.toLowerCase(), m);
    return map;
  }, [memberSig]);

  const taskByNum = useMemo(() => {
    const map = new Map<string, Task>();
    for (const t of tasksRef.current) map.set(String(t.number), t);
    return map;
  }, [taskSig]);

  const artifactBySlug = useMemo(() => {
    const map = new Map<string, Artifact>();
    for (const a of artifactsRef.current) map.set(a.slug.toLowerCase(), a);
    return map;
  }, [artifactSig]);

  const attachmentByNum = useMemo(() => {
    const map = new Map<string, Attachment>();
    attachmentsRef.current.forEach((a, i) => {
      map.set(String(a.index ?? i + 1), a);
    });
    return map;
  }, [attachmentSig]);

  const plugins = useMemo(() => {
    const names = membersRef.current.map((m) => m.display_name);
    const nums = tasksRef.current.map((t) => t.number);
    const resolved = resolvedFilesRef.current;
    const refsPlugin =
      resolved !== null
        ? createRemarkRefs(names, nums, clickableFile, clickableMemoryFile, clickableLocalFile, resolved)
        : getCachedRemarkRefs(
            `${clickableFile ? "1" : "0"}${clickableMemoryFile ? "1" : "0"}${clickableLocalFile ? "1" : "0"}\u0001${memberSig}\u0001${taskSig}`,
            names,
            nums,
            clickableFile,
            clickableMemoryFile,
            clickableLocalFile,
          );
    const list = variant === "chat"
      ? [remarkGfm, remarkCjkFriendly, remarkSoftBreaks, remarkDetails, refsPlugin]
      : [remarkGfm, remarkCjkFriendly, remarkDetails, refsPlugin];
    if (highlightQuery) {
      list.push(createRemarkSearchHighlight(highlightQuery, highlightCaseSensitive));
    }
    return list;
  }, [memberSig, taskSig, clickableFile, clickableMemoryFile, clickableLocalFile, resolvedSig, highlightQuery, highlightCaseSensitive, variant]);

  const onSelectMemberRef = useRef(onSelectMember);
  onSelectMemberRef.current = onSelectMember;
  const onSelectTaskRef = useRef(onSelectTask);
  onSelectTaskRef.current = onSelectTask;
  const onSelectArtifactRef = useRef(onSelectArtifact);
  onSelectArtifactRef.current = onSelectArtifact;
  const onSelectAttachmentRef = useRef(onSelectAttachment);
  onSelectAttachmentRef.current = onSelectAttachment;
  const onOpenWorkspaceFileRef = useRef(onOpenWorkspaceFile);
  onOpenWorkspaceFileRef.current = onOpenWorkspaceFile;
  const onOpenMemoryFileRef = useRef(onOpenMemoryFile);
  onOpenMemoryFileRef.current = onOpenMemoryFile;
  const onOpenLocalFileRef = useRef(onOpenLocalFile);
  onOpenLocalFileRef.current = onOpenLocalFile;
  const clickableMember = Boolean(onSelectMember);
  const clickableTask = Boolean(onSelectTask);
  const clickableArtifact = Boolean(onSelectArtifact);
  const clickableAttachment = Boolean(onSelectAttachment);

  const components = useMemo<Components>(
    () => ({
      blockquote: variant === "chat" ? ChatBlockquote : "blockquote",
      pre({ children }) {
        return (
          <CodeBlock searchQuery={highlightQuery} searchCaseSensitive={highlightCaseSensitive}>
            {children}
          </CodeBlock>
        );
      },
      table({ children }) {
        return (
          <div className="md-table my-2">
            <table>{children}</table>
          </div>
        );
      },
      details({ node: _node, children, open, ...props }) {
        return (
          <details {...props} open={Boolean(open)} className="md-details">
            {children}
          </details>
        );
      },
      summary({ node: _node, children, ...props }) {
        return (
          <summary {...props} className="md-details-summary">
            <ChevronRight className="md-details-chevron size-3.5 shrink-0" aria-hidden="true" />
            <span className="min-w-0 flex-1">{children}</span>
          </summary>
        );
      },
      a({ node: _node, children, href, ...props }) {
        const record = props as Record<string, unknown>;
        const artSlug = record["data-artifact-ref"];
        if (typeof artSlug === "string" && clickableArtifact) {
          const art = artifactBySlug.get(artSlug.toLowerCase());
          return (
            <a
              {...props}
              href={`#artifact:${encodeURIComponent(artSlug)}`}
              title={art ? `${art.title} (artifact:${art.slug} · v${art.current_version})` : `Open artifact:${artSlug}`}
              onClick={(e) => {
                e.preventDefault();
                onSelectArtifactRef.current?.(art?.id ?? artSlug);
              }}
            >
              {children}
            </a>
          );
        }
        const localFile = record["data-local-file"];
        if (typeof localFile === "string" && clickableLocalFile) {
          return (
            <InlineFilePath
              copyValue={localFile}
              href={href}
              dataAttrName="data-local-file"
              dataAttrValue={localFile}
              onOpen={() => onOpenLocalFileRef.current?.(localFile)}
            >
              {children}
            </InlineFilePath>
          );
        }
        const memFile = record["data-memory-file"];
        if (typeof memFile === "string" && clickableMemoryFile) {
          return (
            <InlineFilePath
              copyValue={memFile}
              href={href}
              dataAttrName="data-memory-file"
              dataAttrValue={memFile}
              onOpen={() => onOpenMemoryFileRef.current?.(memFile)}
            >
              {children}
            </InlineFilePath>
          );
        }
        const wsFile = record["data-workspace-file"];
        if (typeof wsFile === "string" && clickableFile) {
          return (
            <InlineFilePath
              copyValue={wsFile}
              href={href}
              dataAttrName="data-workspace-file"
              dataAttrValue={wsFile}
              onOpen={() => onOpenWorkspaceFileRef.current?.(wsFile)}
            >
              {children}
            </InlineFilePath>
          );
        }
        return (
          <a {...props} href={href} target="_blank" rel="noopener noreferrer">
            {children}
          </a>
        );
      },
      span({ node: _node, children, ...props }) {
        const record = props as Record<string, unknown>;
        const localFile = record["data-local-file"];
        if (typeof localFile === "string" && clickableLocalFile) {
          return (
            <InlineFilePath
              copyValue={localFile}
              href={`#local:${encodeURIComponent(localFile)}`}
              dataAttrName="data-local-file"
              dataAttrValue={localFile}
              mono
              onOpen={() => onOpenLocalFileRef.current?.(localFile)}
            >
              {children}
            </InlineFilePath>
          );
        }
        const memFile = record["data-memory-file"];
        if (typeof memFile === "string" && clickableMemoryFile) {
          return (
            <InlineFilePath
              copyValue={memFile}
              href={`#memory:${encodeURIComponent(memFile)}`}
              dataAttrName="data-memory-file"
              dataAttrValue={memFile}
              mono
              onOpen={() => onOpenMemoryFileRef.current?.(memFile)}
            >
              {children}
            </InlineFilePath>
          );
        }
        const wsFile = record["data-workspace-file"];
        if (typeof wsFile === "string" && clickableFile) {
          return (
            <InlineFilePath
              copyValue={wsFile}
              href={`#workspace:${encodeURIComponent(wsFile)}`}
              dataAttrName="data-workspace-file"
              dataAttrValue={wsFile}
              mono
              onOpen={() => onOpenWorkspaceFileRef.current?.(wsFile)}
            >
              {children}
            </InlineFilePath>
          );
        }
        const copyPath = record["data-copyable-path"];
        if (typeof copyPath === "string") {
          return <InlineFilePath copyValue={copyPath}>{children}</InlineFilePath>;
        }

        const attKey = record["data-attachment-ref"];
        if (typeof attKey === "string") {
          const att = attachmentByNum.get(attKey);
          if (!att) return <span {...props}>{children}</span>;
          const cls =
            "inline-flex items-baseline px-1.5 py-[0.5px] -my-[0.5px] rounded-chip font-mono text-[0.88em] font-medium bg-subtle text-fg-2 border border-line transition-colors";
          if (!clickableAttachment) {
            return (
              <span data-attachment-ref={attKey} title={att.name} className={cls}>
                {children}
              </span>
            );
          }
          return (
            <button
              type="button"
              data-attachment-ref={attKey}
              title={`Preview ${att.name}`}
              onClick={() => onSelectAttachmentRef.current?.(att)}
              className={`${cls} hover:border-accent hover:text-fg`}
            >
              {children}
            </button>
          );
        }

        const artSlug = record["data-artifact-ref"];
        if (typeof artSlug === "string") {
          const art = artifactBySlug.get(artSlug.toLowerCase());
          const cls =
            "artifact-link inline-flex items-center gap-1.5 align-baseline px-1.5 py-0.5 rounded-chip text-[0.93em] font-medium transition-colors max-w-full";
          const content =
            art && !highlightQuery ? (
              <>
                <FileText className="size-3 text-fg-3 shrink-0" />
                <span className="truncate">{art.title}</span>
                <span className="font-mono text-[0.86em] text-fg-3 shrink-0">v{art.current_version}</span>
              </>
            ) : (
              <>
                <FileText className="size-3 text-fg-3 shrink-0" />
                <span className="font-mono truncate">{children}</span>
              </>
            );
          const tooltip = art
            ? `${art.title} (artifact:${art.slug} · v${art.current_version})`
            : `Open artifact:${artSlug}`;
          if (!clickableArtifact) {
            return (
              <span data-artifact-ref={artSlug} title={tooltip} className={cls}>
                {content}
              </span>
            );
          }
          return (
            <button
              type="button"
              data-artifact-ref={artSlug}
              title={tooltip}
              onClick={() => onSelectArtifactRef.current?.(art?.id ?? artSlug)}
              className={cls}
            >
              {content}
            </button>
          );
        }

        const taskKey = record["data-task-ref"];
        if (typeof taskKey === "string") {
          const task = taskByNum.get(taskKey);
          if (!task) return <span {...props}>{children}</span>;
          const label = `#${task.number} ${task.title} · ${taskStatusLabel(task.status)}`;
          const mark = { "data-task-ref": task.number, "data-status": task.status, className: "task-mark", title: label };
          if (!clickableTask) return <span {...mark}>{children}</span>;
          return (
            <button type="button" {...mark} onClick={() => onSelectTaskRef.current?.(task)}>
              {children}
            </button>
          );
        }

        const key = record["data-mention"];
        if (typeof key !== "string") return <span {...props}>{children}</span>;

        if (key === "all") {
          return (
            <span
              data-mention="all"
              className="inline-flex items-baseline px-[5px] py-[0.5px] -my-[0.5px] rounded-chip text-[0.92em] leading-[1.35] font-medium bg-accent-soft text-accent-text ring-1 ring-inset ring-accent/25"
            >
              {children}
            </span>
          );
        }

        const member = memberByKey.get(key);
        if (!member) return <span {...props}>{children}</span>;

        const isSelf = member.id === selfID;
        const base = isSelf
          ? "inline-flex items-baseline px-[5px] py-[0.5px] -my-[0.5px] rounded-chip text-[0.92em] leading-[1.35] font-medium bg-accent-soft text-accent-text ring-1 ring-inset ring-accent/25 transition-colors"
          : "inline-flex items-baseline px-[5px] py-[0.5px] -my-[0.5px] rounded-chip text-[0.92em] leading-[1.35] font-medium bg-link/12 text-link ring-1 ring-inset ring-link/20 transition-colors";
        const hover = isSelf
          ? " hover:ring-accent/45 hover:underline decoration-[1.5px] underline-offset-[3px]"
          : " hover:bg-link/18 hover:ring-link/35 hover:underline decoration-[1.5px] underline-offset-[3px]";

        if (!clickableMember) {
          return (
            <span data-mention={member.display_name} className={base}>
              {children}
            </span>
          );
        }

        const btn = (
          <button
            type="button"
            data-mention={member.display_name}
            title={member.kind === "agent" ? `Inspect agent ${member.display_name}` : `View ${member.display_name}`}
            onClick={() => onSelectMemberRef.current?.(member)}
            className={`${base}${hover}`}
          >
            {children}
          </button>
        );
        if (bootRef.current) {
          return (
            <MemberHoverCard boot={bootRef.current} member={member} onInspect={(m) => onSelectMemberRef.current?.(m)}>
              {btn}
            </MemberHoverCard>
          );
        }
        return btn;
      },
    }),
    [variant, memberByKey, taskByNum, artifactBySlug, attachmentByNum, selfID, clickableMember, clickableTask, clickableArtifact, clickableAttachment, clickableFile, clickableMemoryFile, clickableLocalFile, highlightQuery, highlightCaseSensitive],
  );

  const rendered = useMemo(
    () => (
      <ReactMarkdown remarkPlugins={plugins} components={components}>
        {normalizedBody}
      </ReactMarkdown>
    ),
    [normalizedBody, plugins, components],
  );

  return <MarkdownErrorBoundary body={body}>{rendered}</MarkdownErrorBoundary>;
});
