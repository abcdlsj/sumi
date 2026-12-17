import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Check, Code2, Copy, Eye, FileText, Maximize2, Minimize2, Search, X } from "lucide-react";
import { api, type WorkspaceFileContent } from "../api";
import { pushLayer, releaseLayer } from "../layers";
import { HtmlPreview, ImageLightbox, isHtmlFile } from "./Attachments";
import { CodeBlock, languageFromPath } from "./CodeHighlight";
import { DocumentSearchBar, useDocumentSearch } from "./DocumentSearchBar";
import { MessageBody } from "./MessageBody";

function isMarkdownPath(p: string): boolean {
  return /\.(?:md|markdown|mdx)$/i.test(p);
}

function baseName(p: string): string {
  const parts = p.split("/").filter(Boolean);
  return parts[parts.length - 1] ?? p;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** Standalone preview modal for local files (~/... or absolute paths) referenced in agent messages. */
export function LocalFilePreviewModal({
  spaceSlug,
  agentID,
  filePath,
  onClose,
}: {
  spaceSlug: string;
  agentID: string;
  filePath: string;
  onClose: () => void;
}) {
  const [file, setFile] = useState<WorkspaceFileContent | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [viewMode, setViewMode] = useState<"preview" | "code">("preview");
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [copied, setCopied] = useState(false);
  const [copiedPath, setCopiedPath] = useState(false);

  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const contentScrollRef = useRef<HTMLDivElement | null>(null);

  const displayPath = file?.path || filePath;
  const name = baseName(displayPath);
  const md = isMarkdownPath(name);
  const html = isHtmlFile(name, file?.mime_type);
  const hasPreviewToggle = md || html;
  const lang = languageFromPath(name);
  const isImage = Boolean(file && file.encoding === "base64" && file.mime_type?.startsWith("image/"));
  const isAudio = Boolean(file && file.encoding === "base64" && file.mime_type?.startsWith("audio/"));
  const showingHtmlPreview = Boolean(file && !file.binary && !isImage && !isAudio && html && viewMode === "preview");
  const canSearch = Boolean(file && !file.binary && !isImage && !isAudio && !showingHtmlPreview && !loading && !error);

  const search = useDocumentSearch({
    enabled: canSearch,
    containerRef: contentScrollRef,
    contentKey: `${displayPath}:${viewMode}:${file?.content.length ?? 0}`,
  });
  const searchOpenRef = useRef(search.open);
  searchOpenRef.current = search.open;
  const closeSearchRef = useRef(search.closeSearch);
  closeSearchRef.current = search.closeSearch;
  const fullscreenRef = useRef(isFullscreen);
  fullscreenRef.current = isFullscreen;

  useEffect(() => {
    if (isImage) return;
    const token = pushLayer(() => onCloseRef.current());
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        if (searchOpenRef.current) {
          closeSearchRef.current();
        } else if (fullscreenRef.current) {
          setIsFullscreen(false);
        } else {
          onCloseRef.current();
        }
      }
    };
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keydown", onKey);
      releaseLayer(token);
    };
  }, [isImage]);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    setFile(null);
    setViewMode("preview");
    setIsFullscreen(false);
    api
      .readAgentLocalFile(spaceSlug, agentID, filePath)
      .then((res) => {
        if (!cancelled) {
          setFile(res);
          setLoading(false);
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : "Failed to load local file");
          setLoading(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [spaceSlug, agentID, filePath]);

  function copyContent() {
    if (!file || file.binary || isImage) return;
    navigator.clipboard.writeText(file.content).then(() => {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    });
  }

  function copyPath() {
    if (!displayPath) return;
    navigator.clipboard?.writeText(displayPath).then(() => {
      setCopiedPath(true);
      window.setTimeout(() => setCopiedPath(false), 1500);
    });
  }

  if (isImage && file) {
    return (
      <ImageLightbox
        items={[
          {
            id: displayPath,
            name,
            url: `data:${file.mime_type};base64,${file.content}`,
            sizeBytes: file.size,
          },
        ]}
        onClose={onClose}
      />
    );
  }

  return createPortal(
    <div
      className={`fixed inset-0 z-50 bg-black/55 backdrop-blur-[2px] flex items-center justify-center ${isFullscreen ? "p-0" : "p-4 sm:p-6"}`}
      role="dialog"
      aria-modal="true"
      aria-label={`Preview ${name}`}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        className={`w-full bg-panel shadow-lg flex flex-col overflow-hidden ${
          isFullscreen
            ? "h-screen max-w-none max-h-none rounded-none border-0"
            : showingHtmlPreview
              ? "max-w-[960px] h-[86vh] rounded-dialog border border-line"
              : "max-w-4xl max-h-[86vh] rounded-dialog border border-line"
        }`}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="px-4 py-2.5 border-b border-line bg-subtle/60 flex items-center justify-between gap-3 shrink-0">
          <div className="min-w-0 flex items-center gap-2">
            <FileText className="size-4 text-fg-3 shrink-0" />
            <div className="min-w-0">
              <div className="text-body font-medium text-fg truncate">{name}</div>
              <button
                type="button"
                onClick={copyPath}
                title={copiedPath ? "Copied path" : `Copy path: ${displayPath}`}
                className="group max-w-full inline-flex items-center gap-1 text-left text-label font-mono text-fg-4 hover:text-fg-2 transition-colors"
              >
                <span className="truncate">
                  {displayPath}
                  {file ? ` · ${formatBytes(file.size)}` : ""}
                </span>
                {copiedPath ? (
                  <Check className="size-3 shrink-0 text-work" />
                ) : (
                  <Copy className="size-3 shrink-0 opacity-0 group-hover:opacity-100 transition-opacity" />
                )}
              </button>
            </div>
          </div>

          <div className="flex items-center gap-1.5 shrink-0">
            {hasPreviewToggle && file && !file.binary && !isImage && (
              <div className="p-0.5 rounded-chip bg-subtle border border-line inline-flex items-center">
                <button
                  type="button"
                  onClick={() => setViewMode("preview")}
                  className={`h-6 px-2 rounded-[4px] text-label font-medium inline-flex items-center gap-1 transition-colors ${
                    viewMode === "preview" ? "bg-card text-fg border border-line-strong/80" : "text-fg-3 hover:text-fg border border-transparent"
                  }`}
                >
                  <Eye className="size-3" />
                  Preview
                </button>
                <button
                  type="button"
                  onClick={() => setViewMode("code")}
                  className={`h-6 px-2 rounded-[4px] text-label font-medium inline-flex items-center gap-1 transition-colors ${
                    viewMode === "code" ? "bg-card text-fg border border-line-strong/80" : "text-fg-3 hover:text-fg border border-transparent"
                  }`}
                >
                  <Code2 className="size-3" />
                  Code
                </button>
              </div>
            )}

            {canSearch && (
              <button
                type="button"
                onClick={() => (search.open ? search.closeSearch() : search.openSearch())}
                aria-label="Search in file"
                aria-pressed={search.open}
                title="Find in file (⌘F)"
                className={`size-7 rounded-chip inline-flex items-center justify-center transition-colors ${
                  search.open ? "bg-subtle text-fg" : "text-fg-3 hover:text-fg hover:bg-hover"
                }`}
              >
                <Search className="size-3.5" />
              </button>
            )}

            {file && !file.binary && !isImage && !isAudio && (
              <button
                type="button"
                onClick={copyContent}
                className="h-7 px-2.5 rounded-chip border border-line bg-card text-label text-fg-2 hover:text-fg hover:bg-hover inline-flex items-center gap-1 transition-colors"
                title="Copy file content"
              >
                {copied ? <Check className="size-3.5 text-emerald-500" /> : <Copy className="size-3.5" />}
                {copied ? "Copied" : "Copy"}
              </button>
            )}

            {html && file && !file.binary && !isImage && (
              <button
                type="button"
                onClick={() => setIsFullscreen((v) => !v)}
                aria-label={isFullscreen ? "Exit fullscreen" : "Fullscreen preview"}
                title={isFullscreen ? "Exit fullscreen (Esc)" : "Fullscreen preview"}
                className="size-7 rounded-chip text-fg-3 hover:text-fg hover:bg-hover inline-flex items-center justify-center transition-colors"
              >
                {isFullscreen ? <Minimize2 className="size-3.5" /> : <Maximize2 className="size-3.5" />}
              </button>
            )}

            <button
              type="button"
              onClick={onClose}
              aria-label="Close local file preview"
              className="size-7 rounded-chip text-fg-3 hover:text-fg hover:bg-hover inline-flex items-center justify-center transition-colors"
            >
              <X className="size-4" />
            </button>
          </div>
        </div>

        {canSearch && <DocumentSearchBar search={search} placeholder={`Find in ${name}…`} />}

        <div ref={contentScrollRef} className={`flex-1 min-h-0 bg-card ${showingHtmlPreview ? "overflow-hidden" : "overflow-y-auto"}`}>
          {loading ? (
            <div className="p-8 text-center text-footnote text-fg-3 font-mono">Loading preview…</div>
          ) : error ? (
            <div className="p-8 text-center">
              <div className="text-body font-medium text-fg mb-1">Cannot preview file</div>
              <div className="text-footnote text-fg-3 font-mono break-all">{error}</div>
            </div>
          ) : file?.binary ? (
            <div className="p-8 text-center text-footnote text-fg-3 font-mono">
              Binary file ({formatBytes(file.size)}) cannot be previewed as text.
            </div>
          ) : isAudio && file ? (
            <div className="p-8 flex flex-col items-center justify-center gap-3">
              <audio
                src={`data:${file.mime_type};base64,${file.content}`}
                controls
                aria-label={`Play ${name}`}
                className="w-full max-w-md"
              />
            </div>
          ) : isImage && file ? (
            <div className="p-6 flex items-center justify-center">
              <img
                src={`data:${file.mime_type};base64,${file.content}`}
                alt={name}
                className="max-w-full max-h-[70vh] rounded-container border border-line object-contain"
              />
            </div>
          ) : showingHtmlPreview && file ? (
            <HtmlPreview title={name} html={file.content} />
          ) : file && md && viewMode === "preview" ? (
            <div className="p-5 sm:p-6 max-w-none text-[length:var(--msg-font-size)] text-fg md md-doc">
              <MessageBody
                body={file.content}
                members={[]}
                preserveLineBreaks={false}
                highlightQuery={search.open ? search.query : ""}
                highlightCaseSensitive={search.caseSensitive}
              />
            </div>
          ) : file ? (
            <div className="p-4">
              <CodeBlock
                code={file.content}
                language={lang}
                showLineNumbers
                searchQuery={search.open ? search.query : ""}
                searchCaseSensitive={search.caseSensitive}
              />
            </div>
          ) : null}
        </div>
      </div>
    </div>,
    document.body,
  );
}
