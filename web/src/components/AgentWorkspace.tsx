import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  AlertTriangle,
  ArrowLeft,
  Brain,
  Check,
  ChevronDown,
  ChevronRight,
  Code2,
  Copy,
  Eye,
  EyeOff,
  File,
  FileCode2,
  FileText,
  Folder,
  FolderOpen,
  Image as ImageIcon,
  Link2,
  Loader2,
  Maximize2,
  Minimize2,
  RefreshCw,
  Search,
  WifiOff,
  X,
} from "lucide-react";
import {
  api,
  type BootstrapData,
  type Computer,
  type Member,
  type WorkspaceFileContent,
  type WorkspaceFileNode,
} from "../api";
import { useSpellCheckAttr } from "../preferences";
import { HtmlPreview, ImageLightbox, isHtmlFile } from "./Attachments";
import { CodeBlock, languageFromPath } from "./CodeHighlight";
import { MessageBody } from "./MessageBody";
import { ResizeHandle } from "./Resize";
import { IconButton } from "./ui";

const HIDDEN_PREF_KEY = "sumi.workspace.include_hidden";

function readHiddenPref(): boolean {
  try {
    return localStorage.getItem(HIDDEN_PREF_KEY) === "true";
  } catch {
    return false;
  }
}

const IMAGE_EXTS = new Set(["png", "jpg", "jpeg", "gif", "webp", "avif"]);
const CODE_EXTS = new Set(["ts", "tsx", "js", "jsx", "go", "py", "rs", "sh", "bash", "zsh", "json", "yaml", "yml", "toml", "sql", "css", "html", "htm", "xml", "c", "cpp", "h"]);

function fileExt(name: string): string {
  const idx = name.lastIndexOf(".");
  return idx >= 0 ? name.slice(idx + 1).toLowerCase() : "";
}

function isMarkdown(path: string): boolean {
  const ext = fileExt(path);
  return ext === "md" || ext === "markdown" || ext === "mdx";
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

const MTIME_DATE_FMT = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" });

function formatMtime(ms: number): string {
  if (!ms) return "";
  const d = new Date(ms);
  const diff = Date.now() - ms;
  if (diff < 60_000) return "just now";
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)}m ago`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)}h ago`;
  return MTIME_DATE_FMT.format(d);
}

function EntryIcon({ entry, open }: { entry: WorkspaceFileNode; open: boolean }) {
  if (entry.is_symlink) return <Link2 className="size-3.5 text-fg-4 shrink-0" />;
  if (entry.is_dir) {
    return open ? <FolderOpen className="size-3.5 text-accent-text shrink-0" /> : <Folder className="size-3.5 text-fg-3 shrink-0" />;
  }
  const ext = fileExt(entry.name);
  if (IMAGE_EXTS.has(ext)) return <ImageIcon className="size-3.5 text-fg-3 shrink-0" />;
  if (ext === "md" || ext === "markdown" || ext === "txt") return <FileText className="size-3.5 text-fg-3 shrink-0" />;
  if (CODE_EXTS.has(ext)) return <FileCode2 className="size-3.5 text-fg-3 shrink-0" />;
  return <File className="size-3.5 text-fg-3 shrink-0" />;
}

export function AgentWorkspace({
  spaceSlug,
  member,
  computer,
  boot,
  scope = "workspace",
  initialFilePath,
  openNonce,
}: {
  spaceSlug: string;
  member: Member;
  computer?: Computer;
  boot: BootstrapData;
  scope?: "workspace" | "memory";
  initialFilePath?: string;
  openNonce?: number;
}) {
  const isMemory = scope === "memory";
  const scopeLabel = isMemory ? "memory" : "workspace";
  const scopeTitle = isMemory ? "Memory" : "Workspace";
  const spellCheck = useSpellCheckAttr();
  const [includeHidden, setIncludeHiddenState] = useState(readHiddenPref);
  const [treeQuery, setTreeQuery] = useState("");
  const [treeWidth, setTreeWidth] = useState(280);
  const setIncludeHidden = (updater: boolean | ((v: boolean) => boolean)) => {
    setIncludeHiddenState((prev) => {
      const next = typeof updater === "function" ? updater(prev) : updater;
      try {
        localStorage.setItem(HIDDEN_PREF_KEY, next ? "true" : "false");
      } catch {
        // ignore storage failures
      }
      return next;
    });
  };
  const [rootPath, setRootPath] = useState("");
  const [dirEntries, setDirEntries] = useState<Record<string, WorkspaceFileNode[]>>({});
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [loadingDirs, setLoadingDirs] = useState<Record<string, boolean>>({});
  const [rootLoading, setRootLoading] = useState(true);
  const [rootError, setRootError] = useState<string | null>(null);
  const [imageLightboxOpen, setImageLightboxOpen] = useState(false);

  const [selectedFile, setSelectedFile] = useState<string | null>(null);
  const [fileContent, setFileContent] = useState<WorkspaceFileContent | null>(null);
  const [fileLoading, setFileLoading] = useState(false);
  const [fileError, setFileError] = useState<string | null>(null);
  const [viewMode, setViewMode] = useState<"preview" | "code">("preview");
  const [copiedPath, setCopiedPath] = useState(false);
  const [copiedSelectedPath, setCopiedSelectedPath] = useState(false);
  const [copiedFile, setCopiedFile] = useState(false);
  const [fullscreen, setFullscreen] = useState(false);
  const [htmlFullscreen, setHtmlFullscreen] = useState(false);

  const listSeqRef = useRef(0);
  const fileSeqRef = useRef(0);

  const loadDir = useCallback(
    async (dirPath: string, hidden: boolean, isRoot = false) => {
      const seq = ++listSeqRef.current;
      if (isRoot) {
        setRootLoading(true);
        setRootError(null);
      } else {
        setLoadingDirs((prev) => ({ ...prev, [dirPath]: true }));
      }
      try {
        const res = isMemory
          ? await api.listAgentMemory(spaceSlug, member.id, dirPath, hidden)
          : await api.listAgentWorkspace(spaceSlug, member.id, dirPath, hidden);
        if (isRoot && seq !== listSeqRef.current) return;
        if (isRoot) setRootPath(res.root_path);
        setDirEntries((prev) => ({ ...prev, [dirPath]: res.entries }));
      } catch (err) {
        const msg = err instanceof Error ? err.message : `Failed to load ${scopeLabel}`;
        if (isRoot) {
          setRootError(msg);
          setDirEntries({});
        }
      } finally {
        if (isRoot) {
          setRootLoading(false);
        } else {
          setLoadingDirs((prev) => ({ ...prev, [dirPath]: false }));
        }
      }
    },
    [spaceSlug, member.id, isMemory, scopeLabel],
  );

  const openFile = useCallback(
    async (relPath: string) => {
      const seq = ++fileSeqRef.current;
      setSelectedFile(relPath);
      setFileLoading(true);
      setFileError(null);
      setFileContent(null);
      setViewMode("preview");
      try {
        const res = isMemory
          ? await api.readAgentMemoryFile(spaceSlug, member.id, relPath)
          : await api.readAgentWorkspaceFile(spaceSlug, member.id, relPath);
        if (seq !== fileSeqRef.current) return;
        setFileContent(res);
      } catch (err) {
        if (seq !== fileSeqRef.current) return;
        setFileError(err instanceof Error ? err.message : "Failed to read file");
      } finally {
        if (seq === fileSeqRef.current) setFileLoading(false);
      }
    },
    [spaceSlug, member.id, isMemory],
  );

  const expandAncestors = useCallback(
    (relPath: string, hidden: boolean) => {
      const parts = relPath.split("/").filter(Boolean);
      if (parts.length <= 1) return;
      const dirs: string[] = [];
      for (let i = 1; i < parts.length; i++) {
        dirs.push(parts.slice(0, i).join("/"));
      }
      setExpanded((prev) => {
        const next = { ...prev };
        for (const d of dirs) next[d] = true;
        return next;
      });
      for (const d of dirs) {
        void loadDir(d, hidden, false);
      }
    },
    [loadDir],
  );

  useEffect(() => {
    setExpanded({});
    setDirEntries({});
    if (!initialFilePath) {
      setSelectedFile(null);
      setFileContent(null);
      setFileError(null);
    }
    void loadDir("", includeHidden, true);
  }, [member.id, includeHidden, loadDir]);

  useEffect(() => {
    if (!initialFilePath) return;
    expandAncestors(initialFilePath, includeHidden);
    void openFile(initialFilePath);
  }, [initialFilePath, openNonce, member.id, includeHidden, expandAncestors, openFile]);

  useEffect(() => {
    if (!fullscreen && !htmlFullscreen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        if (htmlFullscreen) {
          setHtmlFullscreen(false);
        } else {
          setFullscreen(false);
        }
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [fullscreen, htmlFullscreen]);

  function refresh() {
    const openDirs = Object.entries(expanded)
      .filter(([, isOpen]) => isOpen)
      .map(([dirPath]) => dirPath);
    void loadDir("", includeHidden, true);
    for (const dirPath of openDirs) {
      void loadDir(dirPath, includeHidden, false);
    }
    if (selectedFile) void openFile(selectedFile);
  }

  function toggleDir(dirPath: string) {
    const nextOpen = !expanded[dirPath];
    setExpanded((prev) => ({ ...prev, [dirPath]: nextOpen }));
    if (nextOpen && !dirEntries[dirPath] && !loadingDirs[dirPath]) {
      void loadDir(dirPath, includeHidden, false);
    }
  }

  function copyRootPath() {
    if (!rootPath) return;
    void navigator.clipboard?.writeText(rootPath).then(() => {
      setCopiedPath(true);
      window.setTimeout(() => setCopiedPath(false), 1500);
    });
  }

  function copySelectedFilePath() {
    if (!selectedFile) return;
    const fullPath = rootPath ? `${rootPath.replace(/\/+$/, "")}/${selectedFile}` : selectedFile;
    void navigator.clipboard?.writeText(fullPath).then(() => {
      setCopiedSelectedPath(true);
      window.setTimeout(() => setCopiedSelectedPath(false), 1500);
    });
  }

  function copyFileContent() {
    if (!fileContent || fileContent.binary || fileContent.encoding === "base64") return;
    void navigator.clipboard?.writeText(fileContent.content).then(() => {
      setCopiedFile(true);
      window.setTimeout(() => setCopiedFile(false), 1500);
    });
  }

  const rootItems = dirEntries[""] ?? [];
  const offline = computer && computer.connection_status !== "online";

  function renderTree(dirPath: string, depth: number) {
    const entries = dirEntries[dirPath] ?? [];
    if (entries.length === 0 && depth > 0) {
      return (
        <div style={{ paddingLeft: `${depth * 14 + 26}px` }} className="py-1 text-caption text-fg-4 italic">
          Empty folder
        </div>
      );
    }
    return entries.map((entry) => {
      const isOpen = Boolean(expanded[entry.path]);
      const isSelected = selectedFile === entry.path;
      const isLoading = Boolean(loadingDirs[entry.path]);
      return (
        <div key={entry.path}>
          <button
            type="button"
            disabled={entry.is_symlink}
            title={entry.is_symlink ? "Symlinks cannot be opened" : entry.path}
            onClick={() => (entry.is_dir ? toggleDir(entry.path) : void openFile(entry.path))}
            style={{ paddingLeft: `${depth * 14 + 8}px` }}
            className={`w-full pr-2.5 h-7 flex items-center gap-1.5 text-left rounded-chip text-footnote transition-colors ${
              entry.is_symlink
                ? "text-fg-4 cursor-not-allowed opacity-70"
                : isSelected
                  ? "bg-accent-soft text-accent-text font-medium"
                  : "text-fg-2 hover:bg-hover hover:text-fg"
            }`}
          >
            <span className="size-4 flex items-center justify-center shrink-0 text-fg-4">
              {entry.is_dir ? (
                isLoading ? (
                  <Loader2 className="size-3 animate-spin" />
                ) : isOpen ? (
                  <ChevronDown className="size-3.5" />
                ) : (
                  <ChevronRight className="size-3.5" />
                )
              ) : null}
            </span>
            <EntryIcon entry={entry} open={isOpen} />
            <span className="min-w-0 truncate flex-1">{entry.name}</span>
            {!entry.is_dir && !entry.is_symlink && (
              <span className="tabular text-label text-fg-4 shrink-0">{formatBytes(entry.size)}</span>
            )}
          </button>
          {entry.is_dir && isOpen && !isLoading && renderTree(entry.path, depth + 1)}
        </div>
      );
    });
  }

  function renderFileViewer(showBack: boolean) {
    if (!selectedFile) {
      return (
        <div className="flex-1 flex flex-col items-center justify-center px-6 text-center text-fg-3">
          {isMemory ? <Brain className="size-7 text-fg-4 mb-2" /> : <FolderOpen className="size-7 text-fg-4 mb-2" />}
          <div className="text-callout font-medium text-fg-2">Select a file to inspect</div>
          <div className="mt-1 text-footnote text-fg-4">
            Read-only view of {member.display_name}&apos;s {scopeLabel}.
          </div>
        </div>
      );
    }
    const md = isMarkdown(selectedFile);
    const html = isHtmlFile(selectedFile, fileContent?.mime_type);
    const hasPreviewToggle = md || html;
    const fileName = selectedFile.split("/").pop() ?? selectedFile;
    const isText = Boolean(fileContent && !fileContent.binary && fileContent.encoding !== "base64");
    const showingHtmlPreview = Boolean(fileContent && isText && html && viewMode === "preview");

    return (
      <div className="flex-1 min-w-0 min-h-0 flex flex-col">
        <div className="px-3 py-2 border-b border-line flex items-center gap-1.5 bg-subtle/40 shrink-0">
          {showBack && (
            <button
              type="button"
              onClick={() => setSelectedFile(null)}
              className="h-7 px-2 rounded-control text-footnote text-fg-2 hover:text-fg hover:bg-hover inline-flex items-center gap-1 shrink-0 transition-colors"
            >
              <ArrowLeft className="size-3.5" />
              Files
            </button>
          )}
          <div className="min-w-0 flex-1">
            <div className="text-footnote font-medium text-fg truncate" title={selectedFile}>
              {fileName}
            </div>
            <button
              type="button"
              onClick={copySelectedFilePath}
              title={copiedSelectedPath ? "Copied path" : `Copy path: ${rootPath ? `${rootPath.replace(/\/+$/, "")}/${selectedFile}` : selectedFile}`}
              className="group max-w-full inline-flex items-center gap-1 text-left text-label font-mono text-fg-4 hover:text-fg-2 transition-colors"
            >
              <span className="truncate">{selectedFile}</span>
              {copiedSelectedPath ? (
                <Check className="size-3 shrink-0 text-work" />
              ) : (
                <Copy className="size-3 shrink-0 opacity-0 group-hover:opacity-100 transition-opacity" />
              )}
            </button>
          </div>
          {hasPreviewToggle && isText && (
            <div className="p-0.5 rounded-control bg-subtle border border-line flex items-center shrink-0">
              <button
                type="button"
                onClick={() => setViewMode("preview")}
                className={`h-6 px-2 rounded-chip text-caption font-medium border transition-colors ${
                  viewMode === "preview" ? "bg-card text-fg border-line-strong/80" : "border-transparent text-fg-3 hover:text-fg"
                }`}
              >
                Preview
              </button>
              <button
                type="button"
                onClick={() => setViewMode("code")}
                className={`h-6 px-2 rounded-chip text-caption font-medium border inline-flex items-center gap-1 transition-colors ${
                  viewMode === "code" ? "bg-card text-fg border-line-strong/80" : "border-transparent text-fg-3 hover:text-fg"
                }`}
              >
                <Code2 className="size-3" />
                {html ? "Code" : "Raw"}
              </button>
            </div>
          )}
          {isText && (
            <IconButton label={copiedFile ? "Copied" : "Copy file"} onClick={copyFileContent}>
              {copiedFile ? <Check className="text-work" /> : <Copy />}
            </IconButton>
          )}
          {fullscreen && showingHtmlPreview && (
            <IconButton label={htmlFullscreen ? "Exit fullscreen" : "Fullscreen preview"} onClick={() => setHtmlFullscreen((v) => !v)}>
              {htmlFullscreen ? <Minimize2 /> : <Maximize2 />}
            </IconButton>
          )}
          {!fullscreen && (
            <IconButton label={`Expand ${scopeLabel} viewer`} onClick={() => setFullscreen(true)}>
              <Maximize2 />
            </IconButton>
          )}
        </div>

        <div className={`flex-1 min-h-0 bg-bg/40 ${showingHtmlPreview ? "overflow-hidden" : "overflow-auto scroll-thin"}`}>
          {fileLoading ? (
            <div className="h-40 flex items-center justify-center gap-2 text-footnote text-fg-3">
              <Loader2 className="size-4 animate-spin" />
              Loading file…
            </div>
          ) : fileError ? (
            <div className="p-5 flex items-start gap-2.5 text-footnote text-danger">
              <AlertTriangle className="size-4 shrink-0 mt-0.5" />
              <div className="min-w-0 break-words">{fileError}</div>
            </div>
          ) : fileContent?.binary ? (
            <div className="h-48 px-6 flex flex-col items-center justify-center text-center text-fg-3">
              <File className="size-7 text-fg-4 mb-2" />
              <div className="text-callout font-medium text-fg-2">Binary file</div>
              <div className="mt-1 text-footnote text-fg-4">Preview is not available for binary files.</div>
            </div>
          ) : fileContent?.encoding === "base64" && fileContent.mime_type?.startsWith("audio/") ? (
            <div className="p-6 flex items-center justify-center min-h-[160px]">
              <audio
                src={`data:${fileContent.mime_type};base64,${fileContent.content}`}
                controls
                aria-label={`Play ${fileName}`}
                className="w-full max-w-md"
              />
            </div>
          ) : fileContent?.encoding === "base64" && fileContent.mime_type?.startsWith("image/") ? (
            <div className="p-4 flex items-center justify-center min-h-[200px]">
              <button
                type="button"
                onClick={() => setImageLightboxOpen(true)}
                title={`Zoom ${fileName}`}
                aria-label={`Preview ${fileName}`}
                className="group/wsimg relative inline-block rounded-container border border-line overflow-hidden checkerboard-bg hover:border-line-strong transition-colors cursor-zoom-in"
              >
                <img
                  src={`data:${fileContent.mime_type};base64,${fileContent.content}`}
                  alt={fileName}
                  className="max-w-full max-h-[65vh] object-contain block"
                />
                <span className="pointer-events-none absolute top-2 right-2 size-7 rounded-control bg-card/90 border border-line-strong text-fg-2 shadow-sm inline-flex items-center justify-center opacity-0 group-hover/wsimg:opacity-100 transition-opacity">
                  <Maximize2 className="size-3.5" />
                </span>
              </button>
              {imageLightboxOpen && (
                <ImageLightbox
                  items={[
                    {
                      id: selectedFile ?? fileName,
                      name: fileName,
                      url: `data:${fileContent.mime_type};base64,${fileContent.content}`,
                      sizeBytes: fileContent.size,
                    },
                  ]}
                  onClose={() => setImageLightboxOpen(false)}
                />
              )}
            </div>
          ) : showingHtmlPreview && fileContent ? (
            <HtmlPreview title={fileName} html={fileContent.content} />
          ) : fileContent && md && viewMode === "preview" ? (
            <div className="p-4 sm:p-5 text-[length:var(--msg-font-size)] text-fg md md-doc">
              <MessageBody
                body={fileContent.content}
                members={boot.members}
                tasks={boot.tasks}
                variant="document"
                onOpenWorkspaceFile={(p) => {
                  expandAncestors(p, includeHidden);
                  void openFile(p);
                }}
              />
            </div>
          ) : fileContent ? (
            fileContent.content ? (
              <CodeBlock code={fileContent.content} language={languageFromPath(selectedFile)} showLineNumbers bare />
            ) : (
              <pre className="p-3.5 text-footnote leading-[1.6] font-mono text-fg-4 italic">(empty file)</pre>
            )
          ) : null}
        </div>

        {fileContent && (
          <div className="px-3 py-1.5 border-t border-line bg-panel flex items-center justify-between text-caption text-fg-4 shrink-0">
            <span className="tabular">{formatBytes(fileContent.size)}</span>
            {fileContent.mtime_ms > 0 && <span>Modified {formatMtime(fileContent.mtime_ms)}</span>}
          </div>
        )}
      </div>
    );
  }

  function renderTreePane() {
    if (rootLoading) {
      return (
        <div className="flex-1 flex items-center justify-center gap-2 text-footnote text-fg-3">
          <Loader2 className="size-4 animate-spin" />
          Loading {scopeLabel}…
        </div>
      );
    }
    if (rootError) {
      return (
        <div className="flex-1 p-5 flex flex-col items-center justify-center text-center">
          {offline ? <WifiOff className="size-6 text-fg-4 mb-2" /> : <AlertTriangle className="size-6 text-fg-4 mb-2" />}
          <div className="text-callout font-medium text-fg-2">
            {offline ? "Computer is offline" : `${scopeTitle} unavailable`}
          </div>
          <div className="mt-1 text-footnote text-fg-3 max-w-[260px] break-words">{rootError}</div>
          <button
            type="button"
            onClick={refresh}
            className="mt-3 h-7 px-3 rounded-control border border-line bg-card text-footnote text-fg-2 hover:text-fg hover:bg-hover inline-flex items-center gap-1.5 transition-colors"
          >
            <RefreshCw className="size-3.5" />
            Retry
          </button>
        </div>
      );
    }
    if (rootItems.length === 0) {
      return (
        <div className="flex-1 p-6 flex flex-col items-center justify-center text-center text-fg-3">
          {isMemory ? <Brain className="size-7 text-fg-4 mb-2" /> : <Folder className="size-7 text-fg-4 mb-2" />}
          <div className="text-callout font-medium text-fg-2">{isMemory ? "No memory yet" : "Workspace is empty"}</div>
          <div className="mt-1 text-footnote text-fg-4">
            {isMemory
              ? `${member.display_name} doesn't have any memory files yet.`
              : `Files created by ${member.display_name} will appear here.`}
          </div>
        </div>
      );
    }
    const cleanQuery = treeQuery.trim().toLowerCase();
    const matchedNodes = cleanQuery
      ? Object.values(dirEntries)
          .flat()
          .filter((e) => !e.is_dir && (e.name.toLowerCase().includes(cleanQuery) || e.path.toLowerCase().includes(cleanQuery)))
      : null;

    return (
      <div className="flex-1 min-h-0 flex flex-col">
        <div className="px-2 pt-2 pb-1 shrink-0">
          <div className="relative">
            <Search className="size-3.5 text-fg-4 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              value={treeQuery}
              spellCheck={spellCheck}
              onChange={(e) => setTreeQuery(e.target.value)}
              placeholder="Filter files…"
              aria-label={`Filter ${scopeLabel} files`}
              className="w-full h-7 pl-7 pr-6 rounded-chip border border-line-strong bg-card text-footnote text-fg outline-none placeholder:text-fg-4 focus:border-accent"
            />
            {treeQuery && (
              <button
                type="button"
                aria-label="Clear filter"
                onClick={() => setTreeQuery("")}
                className="absolute right-1.5 top-1/2 -translate-y-1/2 size-4 rounded text-fg-4 hover:text-fg flex items-center justify-center"
              >
                <X className="size-3" />
              </button>
            )}
          </div>
        </div>
        <div className="flex-1 overflow-y-auto scroll-thin p-2 pt-1 space-y-0.5">
          {matchedNodes ? (
            matchedNodes.length === 0 ? (
              <div className="py-6 text-center text-footnote text-fg-4">No matching loaded files</div>
            ) : (
              matchedNodes.map((entry) => (
                <button
                  key={entry.path}
                  type="button"
                  disabled={entry.is_symlink}
                  onClick={() => void openFile(entry.path)}
                  className={`w-full px-2 h-7 flex items-center gap-1.5 text-left rounded-chip text-footnote transition-colors ${
                    selectedFile === entry.path ? "bg-accent-soft text-accent-text font-medium" : "text-fg-2 hover:bg-hover hover:text-fg"
                  }`}
                >
                  <EntryIcon entry={entry} open={false} />
                  <span className="min-w-0 truncate flex-1">{entry.path}</span>
                </button>
              ))
            )
          ) : (
            renderTree("", 0)
          )}
        </div>
      </div>
    );
  }

  const toolbar = (
    <div className="px-3 py-2 border-b border-line flex items-center gap-1.5 bg-subtle/30 shrink-0">
      <div
        className="flex-1 min-w-0 h-7 px-2 rounded-chip bg-card border border-line flex items-center gap-1.5 text-caption font-mono text-fg-3"
        title={rootPath || `Agent ${scopeLabel}`}
      >
        {isMemory ? <Brain className="size-3.5 text-fg-4 shrink-0" /> : <Folder className="size-3.5 text-fg-4 shrink-0" />}
        <span className="truncate direction-rtl">{rootPath || scopeLabel}</span>
      </div>
      {rootPath && (
        <IconButton label={copiedPath ? "Copied path" : `Copy ${scopeLabel} path`} onClick={copyRootPath}>
          {copiedPath ? <Check className="text-work" /> : <Copy />}
        </IconButton>
      )}
      <IconButton
        label={includeHidden ? "Hide hidden files" : "Show hidden files"}
        active={includeHidden}
        onClick={() => setIncludeHidden((v) => !v)}
      >
        {includeHidden ? <Eye /> : <EyeOff />}
      </IconButton>
      <IconButton label={`Refresh ${scopeLabel}`} onClick={refresh}>
        <RefreshCw />
      </IconButton>
      {!fullscreen && (
        <IconButton label={`Expand ${scopeLabel}`} onClick={() => setFullscreen(true)}>
          <Maximize2 />
        </IconButton>
      )}
    </div>
  );

  return (
    <div className="flex-1 min-h-0 flex flex-col">
      {!selectedFile && toolbar}
      {selectedFile ? renderFileViewer(true) : renderTreePane()}

      {fullscreen &&
        createPortal(
          <div
            role="dialog"
            aria-modal="true"
            aria-label={`${member.display_name} ${scopeLabel}`}
            className="fixed inset-0 z-50 bg-black/45 flex items-center justify-center p-6 animate-fade-in"
            onMouseDown={(e) => {
              if (e.target === e.currentTarget) setFullscreen(false);
            }}
          >
            <div className="w-full max-w-[1040px] h-[80vh] rounded-dialog bg-panel border border-line shadow-lg flex flex-col overflow-hidden animate-pop-in">
              <div className="h-12 px-4 border-b border-line flex items-center justify-between gap-3 shrink-0">
                <div className="flex items-center gap-2 min-w-0 flex-1">
                  {isMemory ? <Brain className="size-4 text-accent-text shrink-0" /> : <FolderOpen className="size-4 text-accent-text shrink-0" />}
                  <span className="text-subhead font-semibold text-fg min-w-0 truncate" title={`${member.display_name} · ${scopeTitle}`}>
                    {member.display_name} · {scopeTitle}
                  </span>
                  {rootPath && (
                    <span className="hidden sm:inline font-mono text-caption text-fg-4 min-w-0 flex-1 truncate max-w-[420px]" title={rootPath}>
                      {rootPath}
                    </span>
                  )}
                </div>
                <div className="flex items-center gap-1 shrink-0">
                  <IconButton
                    label={includeHidden ? "Hide hidden files" : "Show hidden files"}
                    active={includeHidden}
                    onClick={() => setIncludeHidden((v) => !v)}
                  >
                    {includeHidden ? <Eye /> : <EyeOff />}
                  </IconButton>
                  <IconButton label={`Refresh ${scopeLabel}`} onClick={refresh}>
                    <RefreshCw />
                  </IconButton>
                  <IconButton label="Close" onClick={() => setFullscreen(false)}>
                    <X />
                  </IconButton>
                </div>
              </div>
              <div className="flex-1 min-h-0 flex">
                <div className="relative shrink-0 flex flex-col min-h-0 bg-panel border-r border-line" style={{ width: treeWidth }}>
                  {renderTreePane()}
                  <ResizeHandle
                    label="Resize file tree"
                    edge="right"
                    value={treeWidth}
                    min={200}
                    max={480}
                    onResize={(w) => setTreeWidth(Math.max(200, Math.min(480, Math.round(w))))}
                    onReset={() => setTreeWidth(280)}
                  />
                </div>
                <div className="flex-1 min-w-0 flex flex-col min-h-0">{renderFileViewer(false)}</div>
              </div>
            </div>
          </div>,
          document.body,
        )}
      {htmlFullscreen &&
        selectedFile &&
        fileContent &&
        isHtmlFile(selectedFile, fileContent.mime_type) &&
        !fileContent.binary &&
        fileContent.encoding !== "base64" &&
        createPortal(
          <div
            role="dialog"
            aria-modal="true"
            aria-label={`Fullscreen preview ${selectedFile.split("/").pop() ?? selectedFile}`}
            className="fixed inset-0 z-[60] bg-panel flex flex-col overflow-hidden animate-fade-in"
          >
            <div className="h-11 px-4 border-b border-line bg-subtle/60 flex items-center justify-between gap-3 shrink-0">
              <span className="text-callout font-semibold text-fg truncate" title={selectedFile}>
                {selectedFile.split("/").pop() ?? selectedFile}
              </span>
              <IconButton label="Exit fullscreen" onClick={() => setHtmlFullscreen(false)}>
                <Minimize2 />
              </IconButton>
            </div>
            <div className="flex-1 min-h-0 overflow-hidden bg-bg/40">
              <HtmlPreview title={selectedFile.split("/").pop() ?? selectedFile} html={fileContent.content} />
            </div>
          </div>,
          document.body,
        )}
    </div>
  );
}
