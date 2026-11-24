import { HtmlPreview } from "../artifacts/HtmlPreview";
import { ArtifactPreview } from "../artifacts/ArtifactPreview";
import { lazy, Suspense, useEffect, useMemo, useRef, useState, type RefObject } from "react";
import hljs from "highlight.js/lib/common";
import "highlight.js/styles/github-dark.css";
import type { FileReadData, Project } from "../../lib/protocol";
import { fileUrl } from "../../lib/discovery";
import { downloadViaShell } from "../../lib/download";
import { Markdown } from "../Markdown";
import { useStore } from "../../state/store";
import { ChevronIcon, DownloadIcon, SearchIcon, XIcon } from "../icons";
import { AudioPlayer, VideoPlayer } from "../MediaPlayer";
import { mediaKind } from "../../lib/attachments";
import { absoluteProjectPath, ViewerClipboardActions } from "./ViewerActions";

const PdfViewer = lazy(() =>
  import("./PdfViewer").then((module) => ({ default: module.PdfViewer })),
);

const IMAGE_EXTS = new Set(["png", "jpg", "jpeg", "gif", "webp", "svg", "ico", "avif", "bmp"]);
const MARKDOWN_EXTS = new Set(["md", "markdown"]);
const HTML_EXTS = new Set(["html", "htm", "xhtml"]);

/** Map a file extension to a highlight.js language id (only ids that exist in
 *  the `common` bundle). Anything unmapped falls back to auto-detection. */
const HLJS_LANG: Record<string, string> = {
  ts: "typescript", tsx: "typescript", mts: "typescript", cts: "typescript",
  js: "javascript", jsx: "javascript", mjs: "javascript", cjs: "javascript",
  py: "python", pyi: "python",
  rs: "rust", go: "go", rb: "ruby", java: "java",
  kt: "kotlin", kts: "kotlin", swift: "swift",
  c: "c", h: "c", cc: "cpp", cpp: "cpp", cxx: "cpp", hpp: "cpp", hh: "cpp",
  cs: "csharp", php: "php",
  sh: "bash", bash: "bash", zsh: "bash",
  sql: "sql", json: "json", jsonc: "json",
  yaml: "yaml", yml: "yaml",
  xml: "xml", html: "xml", htm: "xml", svg: "xml", vue: "xml", xhtml: "xml",
  css: "css", scss: "scss", less: "less",
  lua: "lua", r: "r", pl: "perl", pm: "perl",
  md: "markdown", markdown: "markdown",
  toml: "ini", ini: "ini", cfg: "ini", conf: "ini",
  diff: "diff", patch: "diff",
  graphql: "graphql", gql: "graphql",
};

function extOf(path: string): string {
  const base = path.slice(path.lastIndexOf("/") + 1);
  if (base.toLowerCase() === "makefile") return "makefile";
  if (base.toLowerCase() === "dockerfile") return "dockerfile";
  const dot = base.lastIndexOf(".");
  return dot <= 0 ? "" : base.slice(dot + 1).toLowerCase();
}

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

/** Highlighted, horizontally-scrollable code block. */
function CodeView({ contents, ext }: { contents: string; ext: string }) {
  const html = useMemo(() => {
    const lang = HLJS_LANG[ext];
    try {
      if (lang && hljs.getLanguage(lang)) {
        return hljs.highlight(contents, { language: lang, ignoreIllegals: true }).value;
      }
      return hljs.highlightAuto(contents).value;
    } catch {
      return escapeHtml(contents);
    }
  }, [contents, ext]);
  return (
    <pre className="files-code">
      <code className="hljs" dangerouslySetInnerHTML={{ __html: html }} />
    </pre>
  );
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function countMatches(text: string, query: string): number {
  const q = query.trim().toLowerCase();
  if (!q) return 0;
  let count = 0;
  let cursor = 0;
  const haystack = text.toLowerCase();
  while ((cursor = haystack.indexOf(q, cursor)) !== -1) {
    count += 1;
    cursor += q.length;
  }
  return count;
}

function nativeFind(query: string, backwards = false): void {
  if (!query.trim()) return;
  const finder = (window as Window & {
    find?: (
      text: string,
      caseSensitive?: boolean,
      backwards?: boolean,
      wrapAround?: boolean,
    ) => boolean;
  }).find;
  finder?.(query, false, backwards, true);
}

function FileFindBar({
  inputRef,
  query,
  matchCount,
  onQueryChange,
  onPrevious,
  onNext,
  onClose,
}: {
  inputRef: RefObject<HTMLInputElement>;
  query: string;
  matchCount: number;
  onQueryChange: (value: string) => void;
  onPrevious: () => void;
  onNext: () => void;
  onClose: () => void;
}) {
  return (
    <div className="files-find" role="search" aria-label="Find in file">
      <SearchIcon size={14} />
      <input
        ref={inputRef}
        type="search"
        value={query}
        placeholder="Find in file…"
        aria-label="Find in file"
        onChange={(event) => onQueryChange(event.target.value)}
        spellCheck={false}
      />
      <span className="files-find-count" aria-live="polite">
        {query.trim() ? (matchCount > 0 ? `${matchCount} match${matchCount === 1 ? "" : "es"}` : "No matches") : "Find"}
      </span>
      <button type="button" aria-label="Previous match" title="Previous match" disabled={matchCount === 0} onClick={onPrevious}>
        <ChevronIcon size={13} className="files-find-prev" />
      </button>
      <button type="button" aria-label="Next match" title="Next match" disabled={matchCount === 0} onClick={onNext}>
        <ChevronIcon size={13} className="files-find-next" />
      </button>
      <button type="button" aria-label="Close find" title="Close find (Escape)" onClick={onClose}>
        <XIcon size={13} />
      </button>
    </div>
  );
}

export function FileViewer({
  project,
  path,
  onBack,
  machineId,
}: {
  project: Project;
  path: string;
  onBack: () => void;
  /** Owning machine when the project lives on a peer (bytes stream through). */
  machineId?: string;
}) {
  const { state, actions } = useStore();
  const http = state.http;
  const ext = extOf(path);
  const isImage = IMAGE_EXTS.has(ext);
  // Played inline rather than offered as a binary download.
  const media = mediaKind(`x.${ext}`);
  const isPdf = ext === "pdf";
  const isMarkdown = MARKDOWN_EXTS.has(ext);
  const isHtml = HTML_EXTS.has(ext);
  const hasRenderedView = isMarkdown || isHtml;
  const absolutePath = absoluteProjectPath(project.path, path);

  const [data, setData] = useState<FileReadData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [rendered, setRendered] = useState(true);
  const [findOpen, setFindOpen] = useState(false);
  const [findQuery, setFindQuery] = useState("");
  const findInputRef = useRef<HTMLInputElement>(null);
  const dlRef = useRef<HTMLAnchorElement | null>(null);

  // Image/media/PDF render straight from /file — no need to pull the bytes over
  // WS, and for media that would mean buffering the whole thing just to decide
  // it is binary.
  const needsRead = !isImage && !media && !isPdf;

  // Every newly opened Markdown/HTML file starts in its rendered view.
  useEffect(() => setRendered(true), [path]);

  useEffect(() => {
    if (!needsRead || data?.binary) return;
    function onFind(event: KeyboardEvent) {
      if (!(event.ctrlKey || event.metaKey) || event.key.toLowerCase() !== "f") return;
      if (!(event.target as HTMLElement | null)?.closest(".workspace-panel")) return;
      event.preventDefault();
      setFindOpen(true);
    }
    window.addEventListener("keydown", onFind);
    return () => window.removeEventListener("keydown", onFind);
  }, [data?.binary, needsRead]);

  useEffect(() => {
    if (!findOpen) return;
    findInputRef.current?.focus();
    findInputRef.current?.select();
    function onEscape(event: KeyboardEvent) {
      if (event.key === "Escape") setFindOpen(false);
    }
    window.addEventListener("keydown", onEscape);
    return () => window.removeEventListener("keydown", onEscape);
  }, [findOpen]);

  useEffect(() => {
    setFindOpen(false);
    setFindQuery("");
  }, [path]);

  const findMatchCount = useMemo(
    () => countMatches(data?.contents ?? "", findQuery),
    [data?.contents, findQuery],
  );

  useEffect(() => {
    if (!needsRead) return;
    let cancelled = false;
    setLoading(true);
    setError(null);
    setData(null);
    actions
      .fsRead(project.id, path, machineId)
      .then((d) => {
        if (!cancelled) setData(d);
      })
      .catch((e) => {
        if (!cancelled) setError(String(e?.message ?? e));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [project.id, path, needsRead, actions]);

  const download = () => {
    if (!http) return;
    const href = fileUrl(http, project.id, path, { download: true, machineId });
    const suggested = path.slice(path.lastIndexOf("/") + 1) || path;
    void downloadViaShell(href, suggested)
      .then((handled) => {
        if (handled) return;
        const a = dlRef.current;
        if (!a) return;
        a.href = href;
        a.click();
      })
      .catch((e) => setError(String((e as Error)?.message ?? e)));
  };

  return (
    <div className="files-viewer">
      <header className="files-viewer-head">
        <button type="button" className="files-back" onClick={onBack}>
          <ChevronIcon size={14} />
          <span>Files</span>
        </button>
        <span className="files-crumb" title={path}>
          {path}
        </span>
        <div className="files-viewer-actions">
          <ViewerClipboardActions
            absolutePath={absolutePath}
            fileTarget={{ kind: "project", projectId: project.id, path }}
            imageUrl={isImage && http ? fileUrl(http, project.id, path, { machineId }) : null}
          />
          <button
            type="button"
            className="files-action files-dl"
            onClick={download}
            disabled={!http}
            title="Download file"
          >
            <DownloadIcon size={13} />
            <span className="files-action-label">Download</span>
          </button>
        </div>
        <a ref={dlRef} hidden aria-hidden="true" download />
      </header>

      {findOpen && needsRead && !data?.binary && (
        <FileFindBar
          inputRef={findInputRef}
          query={findQuery}
          matchCount={findMatchCount}
          onQueryChange={(value) => {
            setFindQuery(value);
            nativeFind(value);
          }}
          onPrevious={() => nativeFind(findQuery, true)}
          onNext={() => nativeFind(findQuery)}
          onClose={() => setFindOpen(false)}
        />
      )}

      {hasRenderedView && data && !data.binary && (
        <div className="files-viewer-sub">
          <div className="files-seg">
            <button
              type="button"
              className={rendered ? "on" : ""}
              onClick={() => setRendered(true)}
            >
              Rendered
            </button>
            <button
              type="button"
              className={!rendered ? "on" : ""}
              onClick={() => setRendered(false)}
            >
              Source
            </button>
          </div>
        </div>
      )}

      {data?.truncated && (
        <div className="files-notice">
          Showing the first 1&nbsp;MiB of {formatBytes(data.byteLength)}. Download for the full file.
        </div>
      )}

      <div className="files-viewer-body">
        {loading && <div className="files-empty">Loading…</div>}
        {error && <div className="files-empty files-error">{error}</div>}

        {isImage && http && (
          <ArtifactPreview key={path} mode="full"
            artifact={{ id: path, name: path, relPath: path, mimeType: "image/*", sizeBytes: 0, op: "created" }}
            url={fileUrl(http, project.id, path, { machineId })} />
        )}
        {media && http && (
          <div className="files-media" key={path}>
            {media === "video" ? (
              <VideoPlayer url={fileUrl(http, project.id, path, { machineId })} name={path} />
            ) : (
              <AudioPlayer
                url={fileUrl(http, project.id, path, { machineId })}
                name={path.slice(path.lastIndexOf("/") + 1)}
              />
            )}
          </div>
        )}
        {isPdf && http && (
          <Suspense fallback={<div className="files-empty">Opening PDF viewer…</div>}>
            <PdfViewer src={fileUrl(http, project.id, path, { machineId })} title={path} />
          </Suspense>
        )}
        {(isImage || media || isPdf) && !http && (
          <div className="files-empty">Server connection unavailable.</div>
        )}

        {needsRead && data && (
          data.binary ? (
            <div className="files-download-prompt">
              <p className="files-dp-title">Binary file</p>
              <p className="files-dp-sub">
                {ext ? `.${ext} · ` : ""}
                {formatBytes(data.byteLength)}
              </p>
              <button type="button" className="files-dl-big" onClick={download} disabled={!http}>
                Download
              </button>
            </div>
          ) : isMarkdown && rendered ? (
            <div className="files-md">
              <Markdown text={data.contents} />
            </div>
          ) : isHtml && rendered ? (
            <HtmlPreview
              className="files-html-preview"
              url={fileUrl(http!, project.id, path, { machineId })}
              title={`Rendered preview of ${path}`}
            />
          ) : (
            <CodeView contents={data.contents} ext={ext} />
          )
        )}
      </div>
    </div>
  );
}
