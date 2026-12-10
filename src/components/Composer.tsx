import type { ReactNode } from "react";
import { flushSync } from "react-dom";
import {
  Fragment,
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import type {
  DictationLiveFrame,
  Access,
  Agent,
  AgentInfo,
  Mode,
  OutgoingAttachment,
  Thread,
  ThreadSettings,
} from "../lib/protocol";
import { isAgentVisible, showHermesAgents } from "../lib/agentVisibility";
import { useIsMobile } from "../lib/viewport";
import { HERMES_HOME_PROJECT_ID, isQuickHomeProjectId } from "../lib/protocol";
import { effortForModel, remoteMachineId, resolveProjectView, useFeedStore, useStore } from "../state/store";
import type { FeedItem } from "../state/feed";
import {
  AgentMark,
  ArrowUpIcon,
  BracketsIcon,
  CheckIcon,
  ChevronIcon,
  ChipIcon,
  ClockIcon,
  EyeIcon,
  GaugeIcon,
  GlobeIcon,
  HammerIcon,
  MicIcon,
  SpeakerIcon,
  VoiceWaveIcon,
  PaperclipIcon,
  PencilIcon,
  PlusIcon,
  ShieldAlertIcon,
  StopIcon,
  WrenchIcon,
  XIcon,
} from "./icons";
import { COMPOSERPREFS_EVENT } from "../lib/appearance";
import { useAlcove } from "../lib/useAlcove";
import { highlightMarkdown } from "../lib/markdownHighlight";
import {
  applyVoiceText,
  rebaseRegion,
  shiftPosition,
  subscribeDictationFrames,
  type VoiceRegion,
} from "../lib/liveDictation";
import { markJustSent } from "../lib/justSent";
import { formatReply, replyPreview, type ReplyTarget } from "../lib/reply";
import { isImageAttachment, mediaKind, normalizedAttachmentMime } from "../lib/attachments";
import { attachmentUrl, uploadAttachment } from "../lib/discovery";
import { AudioPlayer, VideoPlayer } from "./MediaPlayer";
import { ContextMeter, isRenderableUsage } from "./ContextMeter";
import { hermesPresence } from "./HermesPresence";
import { hermesDormant, hermesGatewayId } from "../lib/hermesBinding";
import { getSidebarView, subscribeSidebarView } from "../lib/sidebarView";
import { BrowserRecorder, browserRecordingBlocker, readAloud, useReadAloud } from "../lib/speech";
import { ReadAloudRate } from "./ReadAloudRate";

// Attachment limits — 8 files, 25 MB each. A full-size phone photo clears
// 10 MB on its own, which is what the old limit kept bouncing.
const MAX_ATTACHMENTS = 8;
const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024;
const MAX_ATTACHMENT_LABEL = `${MAX_ATTACHMENT_BYTES / (1024 * 1024)} MB`;
// Past the per-file limit a file is uploaded ahead of the turn instead of riding
// inside it, up to the server's MAX_STAGED_UPLOAD_BYTES. Recordings go that way
// from much smaller, so two of them don't fill the frame between them.
const MAX_UPLOAD_BYTES = 2 * 1024 * 1024 * 1024;
const MEDIA_UPLOAD_OVER_BYTES = 8 * 1024 * 1024;
// A turn is one WebSocket frame, and the server refuses a frame larger than
// MAX_WS_MESSAGE_BYTES (src-tauri/src/limits.rs, 48 MiB) by closing the socket.
// Base64 costs 4/3 of the file bytes, so the total is the ceiling that actually
// applies — the per-file limit above never was one for eight files at once.
// Kept below the server's cap with room for the JSON envelope and the message
// text riding alongside. Checked here so too much at once is a sentence the
// user can read instead of a connection that drops mid-send.
const MAX_ATTACHMENT_TOTAL_BASE64 = 45 * 1024 * 1024;
const MAX_ATTACHMENT_TOTAL_LABEL = `${Math.floor((MAX_ATTACHMENT_TOTAL_BASE64 * 3) / 4 / (1024 * 1024))} MB`;
// Image types agents render inline (vision). Everything else is delivered as a
// workspace file the agent reads with its own tools — so we accept any file.
const IMAGE_TYPES = [
  "image/avif",
  "image/bmp",
  "image/gif",
  "image/heic",
  "image/heif",
  "image/jpeg",
  "image/png",
  "image/svg",
  "image/svg+xml",
  "image/tiff",
  "image/webp",
  "image/x-icon",
  "image/vnd.microsoft.icon",
];
// Leave the picker unrestricted: documents and images use the same attachment
// path. An image-only accept filter hides PDFs, Word documents and other files.

/** Total wire cost of a draft's attachments (they travel as base64). */
function attachmentWireBytes(attachments: DraftAttachment[]): number {
  return attachments.reduce((total, a) => total + a.data.length, 0);
}

function attachmentDataUrl(attachment: { mimeType: string; data: string }): string {
  return `data:${attachment.mimeType};base64,${attachment.data}`;
}

function AttachmentThumb({
  attachment,
  compact = false,
}: {
  attachment: { name: string; mimeType: string; data: string };
  compact?: boolean;
}) {
  const image = isImageAttachment(attachment.name, attachment.mimeType);
  return (
    <span className={`attachment-thumb${compact ? " compact" : ""}${image ? " image" : " file"}`}>
      {image ? (
        <img src={attachmentDataUrl(attachment)} alt="" />
      ) : (
        <PaperclipIcon size={compact ? 11 : 13} />
      )}
      {!compact && <span className="attachment-thumb-name" title={attachment.name}>{attachment.name}</span>}
    </span>
  );
}

interface DraftAttachment {
  localId: string;
  name: string;
  mimeType: string;
  data: string; // base64, no data: prefix; empty once uploaded instead
  uploadId?: string;
  /** Set while the bytes are still on their way to the server (0..1). */
  progress?: number;
  /** Audio/video only: plays the picked file before it is sent. */
  previewUrl?: string;
}

/** Uploads in flight, by draft attachment, so removing the chip cancels one. */
const uploadAborts = new Map<string, AbortController>();

function releaseDraft(attachment: DraftAttachment): void {
  uploadAborts.get(attachment.localId)?.abort();
  if (attachment.previewUrl) URL.revokeObjectURL(attachment.previewUrl);
}

function outgoingAttachments(attachments: DraftAttachment[]): OutgoingAttachment[] {
  return attachments.map((a) => ({
    name: a.name,
    mimeType: a.mimeType,
    data: a.data,
    ...(a.uploadId ? { uploadId: a.uploadId } : {}),
  }));
}

interface NativeClipboardImage {
  name: string;
  mimeType: string;
  data: string;
}

let attachSeq = 0;

/** Read a File into a base64 DraftAttachment (rejects oversized/empty). */
function fileToAttachment(file: File): Promise<DraftAttachment | { error: string }> {
  return new Promise((resolve) => {
    const label = file.name || "file";
    if (file.size > MAX_ATTACHMENT_BYTES) {
      resolve({ error: `'${label}' exceeds the ${MAX_ATTACHMENT_LABEL} limit.` });
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      const result = String(reader.result ?? "");
      const comma = result.indexOf(",");
      const mimeType = normalizedAttachmentMime(file.name, file.type);
      resolve({
        localId: `a${++attachSeq}`,
        name: file.name || `pasted-image.${mimeType.split("/")[1] ?? "png"}`,
        mimeType,
        data: comma >= 0 ? result.slice(comma + 1) : result,
        previewUrl: mediaKind(file.name, mimeType) ? URL.createObjectURL(file) : undefined,
      });
    };
    reader.onerror = () => resolve({ error: `Couldn't read '${label}'.` });
    reader.readAsDataURL(file);
  });
}

/**
 * WebKit may put pasted images in `items` even when `files` is empty, so
 * `items` is a fallback only. Chromium populates both with the same image, and
 * each `getAsFile()` hands back a fresh File, so merging the two lists (no
 * reference-equality check can match) attaches every paste twice.
 */
function clipboardFiles(data: DataTransfer): File[] {
  const files = Array.from(data.files);
  if (files.length > 0) return files;
  const fromItems: File[] = [];
  for (const item of Array.from(data.items)) {
    if (item.kind !== "file") continue;
    const file = item.getAsFile();
    if (file) fromItems.push(file);
  }
  return fromItems;
}

/** Native file-manager clipboard entries plus the raw-image fallback. */
async function readNativeClipboardImages(): Promise<NativeClipboardImage[]> {
  if (!("__TAURI_INTERNALS__" in window)) return [];
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<NativeClipboardImage[]>("clipboard_images");
}

const EFFORT_LABELS: Record<string, string> = {
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra High",
  max: "Max",
  ultra: "Ultra",
};

export function effortLabel(id: string): string {
  return EFFORT_LABELS[id] ?? id.charAt(0).toUpperCase() + id.slice(1);
}

/** Custom dropdown so agent options can carry their brand glyphs. */
export function AgentSelect({
  agents,
  value,
  disabled,
  onChange,
  direction = "up",
}: {
  agents: AgentInfo[];
  value: Agent;
  disabled: boolean;
  onChange: (agent: Agent) => void;
  direction?: "up" | "down";
}) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const current = agents.find((a) => a.id === value);

  useEffect(() => {
    if (!open) return;
    function onDown(e: MouseEvent) {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    }
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [open]);

  return (
    <div className="agent-select" ref={ref}>
      <button
        type="button"
        className="agent-trigger"
        disabled={disabled}
        title={disabled ? "Wait for the current turn to finish" : "Choose agent — context carries over"}
        aria-haspopup="listbox"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        <AgentMark agent={value} size={14} />
        <span>{current?.name ?? value}</span>
        {!disabled && <ChevronIcon size={11} open={open} className="row-chevron" />}
      </button>
      {open && (
        <div className={`agent-menu${direction === "down" ? " down" : ""}`} role="listbox">
          {agents.filter((a) => isAgentVisible(a.id)).map((a) => (
            <button
              type="button"
              key={a.id}
              role="option"
              aria-selected={a.id === value}
              className={`agent-option${a.id === value ? " on" : ""}`}
              onClick={() => {
                onChange(a.id);
                setOpen(false);
              }}
            >
              <AgentMark agent={a.id} size={14} />
              <span>{a.name}</span>
              {!a.available && <em className="agent-off">offline</em>}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

/** One selectable value inside a settings row's flyout. */
interface SettingOption {
  value: string;
  label: string;
  glyph?: ReactNode; // brand mark for agent options
  dot?: string; // hermes presence kind — a coloured status pip
  tag?: string; // trailing note ("offline")
  selected: boolean;
  onSelect: () => void;
}

/**
 * One extra section of the AI menu — a per-session setting that belongs to the
 * AI rather than to the message being written (context window, Chrome).
 */
interface SettingRow {
  key: string;
  icon: ReactNode;
  label: string;
  valueLabel?: string;
  valueGlyph?: ReactNode;
  hint?: string;
  disabled?: boolean; // shown, but not changeable (locked value, or mid-turn)
  options: SettingOption[];
  action?: () => void; // a plain command row (e.g. "Claude only") — no choices
}

interface PickerOption<T extends string> {
  id: T;
  icon: ReactNode;
  title: string;
  /** Trigger label on phone widths, where the bar has no room for the full one. */
  shortTitle?: string;
  desc: string;
}

/**
 * A quiet inline pill dropdown for the two settings kept out on the bar (Mode,
 * Access). The trigger is a bare pill — icon only, or icon + short label —
 * that opens a menu of icon/title/description rows above the composer.
 */
function PillPicker<T extends string>({
  value,
  options,
  onChange,
  ariaLabel,
  showLabel = false,
}: {
  value: T;
  options: PickerOption<T>[];
  onChange: (id: T) => void;
  ariaLabel: string;
  showLabel?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const isMobile = useIsMobile();

  useEffect(() => {
    if (!open) return;
    function onDown(e: MouseEvent) {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    }
    function onKey(e: KeyboardEvent) {
      if (e.key === "Escape") setOpen(false);
    }
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  const current = options.find((o) => o.id === value) ?? options[0];
  // The menu rows always spell the setting out; only the bar pill abbreviates.
  const triggerLabel = (isMobile && current.shortTitle) || current.title;

  return (
    <div className="pill-picker" ref={ref}>
      <button
        type="button"
        className={`pill-trigger${open ? " on" : ""}${showLabel ? " labeled" : ""}`}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={ariaLabel}
        title={showLabel ? ariaLabel : `${ariaLabel}: ${current.title}`}
        onClick={() => setOpen((v) => !v)}
      >
        <span className="pill-trigger-icon">{current.icon}</span>
        {showLabel && <span className="pill-trigger-label">{triggerLabel}</span>}
      </button>
      {open && (
        <div className="pill-menu" role="menu" aria-label={ariaLabel}>
          {options.map((o) => (
            <button
              key={o.id}
              type="button"
              role="menuitemradio"
              aria-checked={o.id === value}
              className={`pill-opt${o.id === value ? " on" : ""}`}
              onClick={() => {
                onChange(o.id);
                setOpen(false);
              }}
            >
              <span className="pill-opt-icon">{o.icon}</span>
              <span className="pill-opt-text">
                <span className="pill-opt-title">{o.title}</span>
                <span className="pill-opt-desc">{o.desc}</span>
              </span>
              {o.id === value && <CheckIcon size={15} className="pill-opt-check" />}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

// Icons sized to match the plus button (19), default stroke weight.
const MODE_OPTIONS: PickerOption<Mode>[] = [
  { id: "plan", icon: <HammerIcon size={19} />, title: "Plan", desc: "Chart the approach first — no file changes" },
  { id: "build", icon: <WrenchIcon size={19} />, title: "Build", desc: "Do the work and make the changes" },
];

const ACCESS_OPTIONS: PickerOption<Access>[] = [
  { id: "read", icon: <EyeIcon size={19} />, title: "Read", desc: "Read-only — look, never touch" },
  { id: "edits", icon: <PencilIcon size={19} />, title: "Edit", desc: "Edit files; asks before running" },
  {
    id: "full",
    icon: <ShieldAlertIcon size={19} />,
    title: "Unrestricted",
    shortTitle: "Full",
    desc: "Full access — runs commands freely",
  },
];

/** "GPT-6.1-Sol" → "6.1 Sol", the way the Alcove pill names a model. */
function alcoveModelName(label: string): string {
  return label.replace(/^GPT[-\s]?/i, "").replace(/-/g, " ");
}

/**
 * Right-side pill (a picture of the current AI) that opens one menu for every
 * setting that belongs to the AI: which one, which model, how hard it thinks,
 * how much context it gets, whether it drives Chrome. Reuses SettingOption
 * arrays so the model-switch side effects (effort/context reset) stay in one
 * place.
 */
function AgentModelPicker({
  agent,
  showAgents,
  agentsDisabled,
  agentOptions,
  modelGroupLabel,
  modelOptions,
  effortOptions,
  sections,
}: {
  agent: Agent;
  showAgents: boolean;
  agentsDisabled: boolean;
  agentOptions: SettingOption[];
  modelGroupLabel: string;
  modelOptions: SettingOption[];
  effortOptions: SettingOption[];
  sections: SettingRow[];
}) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const alcove = useAlcove();
  const modelLabel = modelOptions.find((o) => o.selected)?.label;
  const effortLabel = effortOptions.find((o) => o.selected)?.label;

  useEffect(() => {
    if (!open) return;
    function onDown(e: MouseEvent) {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    }
    function onKey(e: KeyboardEvent) {
      if (e.key === "Escape") setOpen(false);
    }
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  return (
    <div className="pill-picker ai-picker" ref={ref}>
      <button
        type="button"
        className={`pill-trigger ai-trigger${open ? " on" : ""}`}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label="AI and model"
        title="AI & model"
        onClick={() => setOpen((v) => !v)}
      >
        <AgentMark agent={agent} size={20} />
        {alcove && modelLabel && (
          <span className="ai-trigger-label">
            <span className="ai-trigger-model">{alcoveModelName(modelLabel)}</span>
            {effortLabel && <span className="ai-trigger-effort">{effortLabel}</span>}
            <ChevronIcon size={11} open className="ai-trigger-caret" />
          </span>
        )}
      </button>
      {open && (
        <div className="pill-menu ai-menu" role="menu">
          {showAgents && (
            <>
              <div className="pill-menu-label">AI</div>
              {agentOptions.map((o) => (
                <button
                  key={o.value}
                  type="button"
                  role="menuitemradio"
                  aria-checked={o.selected}
                  disabled={agentsDisabled && !o.selected}
                  className={`pill-opt compact${o.selected ? " on" : ""}`}
                  title={agentsDisabled ? "Wait for the current turn to finish" : undefined}
                  onClick={() => o.onSelect()} // keep open so a model can follow
                >
                  <span className="pill-opt-icon">{o.glyph}</span>
                  <span className="pill-opt-text">
                    <span className="pill-opt-title">{o.label}</span>
                  </span>
                  {o.tag && <em className="cset-opt-tag">{o.tag}</em>}
                  {o.selected && <CheckIcon size={15} className="pill-opt-check" />}
                </button>
              ))}
              <div className="pill-menu-sep" />
            </>
          )}
          <div className="pill-menu-label">{modelGroupLabel}</div>
          {modelOptions.map((o) => (
            <button
              key={o.value}
              type="button"
              role="menuitemradio"
              aria-checked={o.selected}
              className={`pill-opt compact${o.selected ? " on" : ""}`}
              onClick={() => {
                o.onSelect();
                setOpen(false);
              }}
            >
              <span className="pill-opt-icon">
                {o.dot ? (
                  <span className={`hermes-presence-inline ${o.dot}`} aria-hidden="true" />
                ) : (
                  <ChipIcon size={15} />
                )}
              </span>
              <span className="pill-opt-text">
                <span className="pill-opt-title">{o.label}</span>
              </span>
              {o.tag && <em className="cset-opt-tag">{o.tag}</em>}
              {o.selected && <CheckIcon size={15} className="pill-opt-check" />}
            </button>
          ))}
          {effortOptions.length > 0 && (
            <>
              <div className="pill-menu-sep" />
              <div className="pill-menu-label">Effort</div>
              {effortOptions.map((o) => (
                <button
                  key={o.value}
                  type="button"
                  role="menuitemradio"
                  aria-checked={o.selected}
                  className={`pill-opt compact${o.selected ? " on" : ""}`}
                  onClick={() => {
                    o.onSelect();
                    setOpen(false);
                  }}
                >
                  <span className="pill-opt-icon">
                    <GaugeIcon size={15} />
                  </span>
                  <span className="pill-opt-text">
                    <span className="pill-opt-title">{o.label}</span>
                  </span>
                  {o.selected && <CheckIcon size={15} className="pill-opt-check" />}
                </button>
              ))}
            </>
          )}
          {sections.map((row) => (
            <Fragment key={row.key}>
              <div className="pill-menu-sep" />
              <div className="pill-menu-label">{row.label}</div>
              {row.options.length > 0 ? (
                row.options.map((o) => (
                  <button
                    key={o.value}
                    type="button"
                    role="menuitemradio"
                    aria-checked={o.selected}
                    disabled={row.disabled}
                    className={`pill-opt compact${o.selected ? " on" : ""}`}
                    title={row.hint}
                    onClick={() => {
                      o.onSelect();
                      setOpen(false);
                    }}
                  >
                    <span className="pill-opt-icon">{row.icon}</span>
                    <span className="pill-opt-text">
                      <span className="pill-opt-title">{o.label}</span>
                    </span>
                    {o.selected && <CheckIcon size={15} className="pill-opt-check" />}
                  </button>
                ))
              ) : (
                // No choice to make: either the value is locked to the model
                // (a fixed context window) or taking it means switching AI.
                <button
                  type="button"
                  role="menuitem"
                  disabled={!row.action || row.disabled}
                  className="pill-opt compact"
                  title={row.hint}
                  onClick={() => {
                    if (!row.action) return;
                    row.action();
                    setOpen(false);
                  }}
                >
                  <span className="pill-opt-icon">{row.valueGlyph ?? row.icon}</span>
                  <span className="pill-opt-text">
                    <span className="pill-opt-title">{row.valueLabel}</span>
                  </span>
                </button>
              )}
            </Fragment>
          ))}
        </div>
      )}
    </div>
  );
}

/**
 * Idle, opening the mic, capturing, or finishing up. While capturing the words
 * are already landing in the draft; "transcribing" is only the moment after
 * stop, while the sentence that was still open is settled.
 */
type MicState = "idle" | "starting" | "recording" | "transcribing";

interface SlashCommand {
  name: string;
  label: string;
  detail: string;
}

const SLASH_COMMANDS: SlashCommand[] = [
  {
    name: "/btw",
    label: "Add a note",
    detail: "Add context without interrupting the current turn",
  },
  {
    name: "/compact",
    label: "Compact context",
    detail: "Summarize the conversation to make room for more work",
  },
  {
    name: "/cost",
    label: "Show cost",
    detail: "Show the current session usage",
  },
  {
    name: "/help",
    label: "Show help",
    detail: "See the available agent commands",
  },
];

function slashContextAt(
  value: string,
  cursor: number,
): { start: number; query: string } | null {
  const beforeCursor = value.slice(0, cursor);
  const match = beforeCursor.match(/(?:^|\s)(\/[^\s]*)$/);
  if (!match) return null;
  const token = match[1];
  if (!/^\/[a-z0-9_-]*$/i.test(token)) return null;
  return { start: cursor - token.length, query: token.slice(1).toLowerCase() };
}

/** Matches the server's own cap; stop before it so the UI never hangs waiting. */
const MAX_DICTATION_SECONDS = 600;

function clock(seconds: number): string {
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

// One in-memory draft per thread/draft key so switching threads keeps text.
const textDrafts = new Map<string, string>();
const attachDrafts = new Map<string, DraftAttachment[]>();

interface ComposerProps {
  thread: Thread | null; // null when composing a brand-new thread
  quickMode?: "chat" | "build";
  replyTo: ReplyTarget | null;
  onClearReply: () => void;
}

const CREATE_WORKSPACE_EVENT = "threadknot:create-workspace";

function BuildWorkspaceTray() {
  const { state, actions } = useStore();
  const [open, setOpen] = useState(false);
  const trayRef = useRef<HTMLDivElement>(null);
  const choices = useMemo(() => {
    const byId = new Map<string, { id: string; name: string; machineId?: string }>();

    for (const project of state.projects) {
      if (!isQuickHomeProjectId(project.id) && project.id !== HERMES_HOME_PROJECT_ID) {
        byId.set(project.id, { id: project.id, name: project.name });
      }
    }
    for (const workspace of state.workspaces) {
      for (const member of workspace.members) {
        const view = resolveProjectView(state, member.projectId);
        if (
          view &&
          !byId.has(view.project.id) &&
          !isQuickHomeProjectId(view.project.id) &&
          view.project.id !== HERMES_HOME_PROJECT_ID
        ) {
          byId.set(view.project.id, {
            id: view.project.id,
            name: view.project.name,
            machineId: view.machineId,
          });
        }
      }
    }
    return [...byId.values()];
  }, [state]);

  useEffect(() => {
    if (!open) return;
    function closeOnOutside(event: PointerEvent) {
      if (!trayRef.current?.contains(event.target as Node)) setOpen(false);
    }
    function closeOnEscape(event: KeyboardEvent) {
      if (event.key === "Escape") setOpen(false);
    }
    document.addEventListener("pointerdown", closeOnOutside);
    document.addEventListener("keydown", closeOnEscape);
    return () => {
      document.removeEventListener("pointerdown", closeOnOutside);
      document.removeEventListener("keydown", closeOnEscape);
    };
  }, [open]);

  return (
    <div className="build-workspace-tray" ref={trayRef}>
      <span className="build-workspace-label">Build in a workspace</span>
      <div className="build-workspace-actions">
        <button
          type="button"
          className="build-workspace-button primary"
          onClick={() => window.dispatchEvent(new Event(CREATE_WORKSPACE_EVENT))}
        >
          <PlusIcon size={14} />
          Create workspace
        </button>
        <span className="build-workspace-picker">
          <button
            type="button"
            className="build-workspace-button"
            aria-haspopup="menu"
            aria-expanded={open}
            onClick={() => setOpen((value) => !value)}
          >
            Select workspace
            <ChevronIcon open={open} size={13} />
          </button>
          {open && (
            <span className="build-workspace-menu" role="menu" aria-label="Select workspace">
              {choices.length > 0 ? (
                choices.map((choice) => (
                  <button
                    key={choice.id}
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setOpen(false);
                      actions.openDraft(choice.id, choice.machineId);
                    }}
                  >
                    {choice.name}
                  </button>
                ))
              ) : (
                <span className="build-workspace-empty">No workspaces yet</span>
              )}
            </span>
          )}
        </span>
      </div>
    </div>
  );
}

export const Composer = memo(function Composer({ thread, quickMode, replyTo, onClearReply }: ComposerProps) {
  const { state, actions, dispatch } = useFeedStore();
  const draft = state.draft;
  const agents = state.hello?.agents ?? [];

  const agent: Agent = thread ? thread.agent : (draft?.agent ?? "claude");
  const settings: ThreadSettings | null = thread ? thread.settings : (draft?.settings ?? null);
  // Threads in the Hermes home have no folder for a coding agent to work in,
  // so they stay pinned to Hermes — the gateway picker below is the real choice.
  const hermesLocked =
    (thread ? thread.projectId : draft?.projectId) === HERMES_HOME_PROJECT_ID;
  // Reaching a chat through the Hermes view is a statement about who should be
  // working it. A workspace chat its agent has handed back to a local agent
  // still sits under that agent there, greyed — and typing into it from there
  // means "take this again", so the next turn goes back to the gateway. The
  // same chat opened from its workspace folder means nothing of the sort,
  // which is why the sidebar's view is the signal rather than the chat alone.
  const sidebarView = useSyncExternalStore(subscribeSidebarView, getSidebarView);
  // Matched to what the sidebar actually renders (`agentsView` there), not
  // just to the stored value: solo windows are project-dedicated and never
  // show the agents list, yet they share this window's localStorage — so a
  // fleet window left in the Hermes view would otherwise make every solo
  // window offer a hand-back the user is nowhere near asking for.
  const inHermesView =
    sidebarView === "agents" && showHermesAgents() && !state.solo;
  const handBackGateway =
    thread && inHermesView && hermesDormant(thread)
      ? hermesGatewayId(thread)
      : undefined;
  const handBackName =
    (handBackGateway &&
      state.hermesAgents.find((a) => a.id === handBackGateway)?.name) ||
    handBackGateway;
  const quickHome = isQuickHomeProjectId(
    thread ? thread.projectId : draft?.projectId,
  );
  const agentInfo: AgentInfo | undefined = agents.find((a) => a.id === agent);
  const models = agentInfo?.models ?? [];
  const currentModel = models.find((m) => m.id === settings?.model);
  const effortOptions = currentModel?.efforts ?? [];
  const usesProviderEffortDefault = agent === "claude";
  // The 200K/1M toggle is an Anthropic-model feature. Claudex profiles and
  // fixed-window Kimi aliases only report their upstream window.
  const supportsWideContext = agent === "claude" && !!currentModel?.supportsWideContext;
  const fixedContextWindow =
    agent === "claude" || agent === "claudex" || agent === "kimi"
      ? currentModel?.fixedContextWindow
      : undefined;
  const fixedContextLabel = fixedContextWindow
    ? fixedContextWindow >= 1_000_000
      ? `${fixedContextWindow / 1_000_000}M`
      : `${fixedContextWindow / 1_000}K`
    : null;

  // Absent on servers built before dictation existed, which hides the button.
  const dictation = state.hello?.dictation;
  // Two ways to dictate. A browser (phone, mobile app, desktop browser)
  // records its OWN mic and uploads the clip. The Tauri shell can't record
  // (WebKitGTK has no getUserMedia), so it has the server record this
  // machine's mic with ffmpeg. Outside Tauri the server path is never used:
  // from a phone it would record the desktop's microphone.
  const speech = state.hello?.speech;
  const inTauri = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
  const browserBlocker = useMemo(() => browserRecordingBlocker(), []);
  const browserDictation = !inTauri && !!speech?.transcribe;
  const serverDictation = inTauri && !!dictation?.available;
  const showMic = browserDictation || serverDictation;
  const readAloudState = useReadAloud();
  const showReadAloud = !!speech?.speak || readAloudState.enabled;
  // Voice Parlay: absent on older servers; hidden on drafts (a session needs
  // a real thread to talk to).
  const voice = state.hello?.voice;

  const key = thread ? thread.id : `draft:${draft?.projectId ?? "?"}`;
  const [text, setText] = useState(() => textDrafts.get(key) ?? "");
  const [attachments, setAttachments] = useState<DraftAttachment[]>(
    () => attachDrafts.get(key) ?? [],
  );
  const [attachError, setAttachError] = useState<string | null>(null);
  const [fileDragActive, setFileDragActive] = useState(false);
  const [mic, setMic] = useState<MicState>("idle");
  const [micSeconds, setMicSeconds] = useState(0);
  const [cursorPos, setCursorPos] = useState<number | null>(null);
  const [dismissedSlashKey, setDismissedSlashKey] = useState<string | null>(null);
  const [slashIndex, setSlashIndex] = useState(0);
  const taRef = useRef<HTMLTextAreaElement | null>(null);
  // The styled copy of the draft painted behind the (transparent) textarea.
  const backdropRef = useRef<HTMLDivElement | null>(null);
  const highlighted = useMemo(() => highlightMarkdown(text), [text]);
  const composerInputRef = useRef<HTMLDivElement | null>(null);
  const taObserverRef = useRef<ResizeObserver | null>(null);
  const taWidthRef = useRef(0);
  const fileRef = useRef<HTMLInputElement>(null);
  const recordingRef = useRef<string | null>(null);
  const browserTakeRef = useRef<BrowserRecorder | null>(null);

  // Phones have no hover tooltips, so a read-aloud failure goes in the same
  // error line the mic uses.
  useEffect(() => {
    if (readAloudState.error) setAttachError(`Read-aloud: ${readAloudState.error}`);
  }, [readAloudState.error]);

  // ---- live dictation -------------------------------------------------------
  // Words arrive over the socket while the user may be typing in the same
  // box, so everything the frame handler reads has to be current at the moment
  // a frame lands, not as of the last render: refs carry the truth, state only
  // mirrors what has to be painted.
  const textRef = useRef(text);
  const keyRef = useRef(key);
  keyRef.current = key;
  /** The stretch of the draft the voice is still rewriting; null when idle. */
  const regionRef = useRef<VoiceRegion | null>(null);
  const [voiceRegion, setVoiceRegion] = useState<VoiceRegion | null>(null);
  const voiceLayerRef = useRef<HTMLDivElement | null>(null);
  /** The recording whose frames this composer accepts. Outlives recordingRef,
   *  which is cleared the moment stop is pressed, because the last frames are
   *  still on their way then. */
  const liveIdRef = useRef<string | null>(null);
  const startingRef = useRef(false);
  const earlyFramesRef = useRef<DictationLiveFrame[]>([]);
  const lastFinalRef = useRef(-1);
  /** Where the user's own caret belongs once the next render has the new text. */
  const pendingSelRef = useRef<[number, number] | null>(null);
  const followVoiceRef = useRef(false);
  const [micNote, setMicNote] = useState("");
  const [submitAfterMic, setSubmitAfterMic] = useState(false);
  const submitRef = useRef<() => void>(() => undefined);

  function setRegion(next: VoiceRegion | null) {
    regionRef.current = next;
    setVoiceRegion(next);
  }

  /** Write spoken words over the voice region, keeping the user's caret on the
   *  character it was on. `sync` paints before returning, which is what stops
   *  a keystroke landing between the write and the paint from being computed
   *  against text the textarea no longer shows (and erasing the words). */
  function applySpoken(spoken: string, settle: boolean, sync = true) {
    const region = regionRef.current;
    if (!region) return;
    const current = textRef.current;
    const next = applyVoiceText(current, region, spoken, settle);
    if (next.text === current) {
      setRegion(next.region);
      return;
    }
    const ta = taRef.current;
    const sel: [number, number] | null =
      pendingSelRef.current ?? (ta ? [ta.selectionStart, ta.selectionEnd] : null);
    if (sel) {
      pendingSelRef.current = [
        shiftPosition(sel[0], region, next.inserted),
        shiftPosition(sel[1], region, next.inserted),
      ];
    }
    // Keep the newest words in view, but only when the voice is writing at the
    // end and the user is not busy somewhere else in a long draft.
    const voiceEnd = region.anchor + next.inserted;
    const riding = !ta || document.activeElement !== ta || pendingSelRef.current?.[1] === voiceEnd;
    followVoiceRef.current = riding && voiceEnd >= next.text.trimEnd().length;
    const commit = () => {
      textRef.current = next.text;
      setText(next.text);
      textDrafts.set(keyRef.current, next.text);
      setRegion(next.region);
    };
    if (sync) flushSync(commit);
    else commit();
  }

  function handleLiveFrame(frame: DictationLiveFrame) {
    if (startingRef.current) {
      // The id is not known until dictation.start answers, and the first
      // frames can beat that answer here. Hold them; start replays them.
      if (earlyFramesRef.current.length < 64) earlyFramesRef.current.push(frame);
      return;
    }
    if (!liveIdRef.current || frame.recordingId !== liveIdRef.current) return;
    if (frame.kind === "note") {
      setMicNote(frame.text);
      return;
    }
    // A guess that arrives after its sentence settled is stale by definition.
    if (frame.segment <= lastFinalRef.current) return;
    setMicNote("");
    applySpoken(frame.text, frame.kind === "final");
    if (frame.kind === "final") lastFinalRef.current = frame.segment;
  }

  /** Leave live mode. `dropGuess` removes a sentence that never settled. */
  function endLive(dropGuess: boolean, sync = true) {
    if (dropGuess && regionRef.current && regionRef.current.len > 0) {
      applySpoken("", true, sync);
    }
    liveIdRef.current = null;
    startingRef.current = false;
    earlyFramesRef.current = [];
    lastFinalRef.current = -1;
    setRegion(null);
    setMicNote("");
  }

  // handleLiveFrame reads nothing but refs and state setters, so the copy from
  // the first render is as good as any later one.
  useEffect(() => subscribeDictationFrames(handleLiveFrame), []);

  // Put the user's caret back where it belongs after the voice rewrote the
  // text: React resets a controlled textarea's caret when its value changes.
  useLayoutEffect(() => {
    const sel = pendingSelRef.current;
    if (!sel) return;
    pendingSelRef.current = null;
    const ta = taRef.current;
    if (!ta) return;
    if (ta.selectionStart !== sel[0] || ta.selectionEnd !== sel[1]) {
      ta.setSelectionRange(sel[0], sel[1]);
    }
  }, [text]);

  // Enter while dictating: finish the sentence first, then send what is there.
  useEffect(() => {
    if (!submitAfterMic || mic !== "idle") return;
    setSubmitAfterMic(false);
    submitRef.current();
  }, [submitAfterMic, mic]);

  useEffect(() => {
    const next = textDrafts.get(key) ?? "";
    textRef.current = next;
    setText(next);
    setAttachments(attachDrafts.get(key) ?? []);
    setAttachError(null);
    // A different draft is in the box now; words still arriving belong to the
    // one that was there, so the recording ends with it.
    const id = recordingRef.current;
    recordingRef.current = null;
    if (id) void actions.cancelDictation(id).catch(() => undefined);
    if (id || liveIdRef.current || startingRef.current) {
      endLive(false, false);
      setMic("idle");
    }
  }, [key]);

  useEffect(() => {
    if (!replyTo) return;
    requestAnimationFrame(() => taRef.current?.focus());
  }, [replyTo]);

  // The one place the draft box is measured, so every trigger below lands the
  // same height for the same box. (220px is the .composer-card textarea
  // max-height; past it the box scrolls.)
  const resizeTextarea = useCallback(() => {
    const ta = taRef.current;
    if (!ta) return;
    ta.style.height = "auto";
    ta.style.height = `${Math.min(ta.scrollHeight, 220)}px`;
    // The textarea scrolls before React repaints the backdrop with the new
    // text, so the backdrop's own scroll event clamps to the old height.
    // Re-align once both have the same content.
    if (backdropRef.current) backdropRef.current.scrollTop = ta.scrollTop;
    if (voiceLayerRef.current) voiceLayerRef.current.scrollTop = ta.scrollTop;
  }, []);

  useEffect(() => {
    resizeTextarea();
  }, [text, resizeTextarea]);

  // After the box has its new height: bring the words just spoken into view.
  useEffect(() => {
    if (!followVoiceRef.current) return;
    followVoiceRef.current = false;
    const ta = taRef.current;
    if (!ta) return;
    ta.scrollTop = ta.scrollHeight;
    if (backdropRef.current) backdropRef.current.scrollTop = ta.scrollTop;
    if (voiceLayerRef.current) voiceLayerRef.current.scrollTop = ta.scrollTop;
  }, [text]);

  // The height follows the font and the padding as much as the text, and the
  // composer preferences move both without touching a keystroke, which would
  // otherwise leave the inline height stale (a clipped or over-tall draft)
  // until the next character typed.
  useEffect(() => {
    window.addEventListener(COMPOSERPREFS_EVENT, resizeTextarea);
    return () => window.removeEventListener(COMPOSERPREFS_EVENT, resizeTextarea);
  }, [resizeTextarea]);

  // And the same staleness from the other direction: anything that rewraps the
  // draft by changing the box's WIDTH, whatever the cause: the width
  // preference, a pane divider drag, a window resize, the dictation badge.
  // Width only, deliberately: the routine writes a height, so reacting to
  // height would feed the observer its own output. Everything here calls that
  // one idempotent routine, so an event and an observation for the same change
  // simply compute the same height twice.
  const attachTextarea = useCallback(
    (node: HTMLTextAreaElement | null) => {
      taObserverRef.current?.disconnect();
      taObserverRef.current = null;
      taRef.current = node;
      if (!node) return;
      taWidthRef.current = 0; // the observer's first delivery seeds the real width
      const ro = new ResizeObserver((entries) => {
        const width = entries[0]?.contentRect.width ?? taWidthRef.current;
        if (width === taWidthRef.current) return;
        taWidthRef.current = width;
        resizeTextarea();
      });
      ro.observe(node);
      taObserverRef.current = ro;
    },
    [resizeTextarea],
  );

  useEffect(() => () => taObserverRef.current?.disconnect(), []);

  // Recording clock. The server caps the clip too, so hitting the cap here just
  // keeps the button honest about what already happened.
  useEffect(() => {
    if (mic !== "recording") return;
    const startedAt = Date.now();
    setMicSeconds(0);
    const timer = setInterval(() => {
      const elapsed = Math.floor((Date.now() - startedAt) / 1000);
      setMicSeconds(elapsed);
      if (elapsed >= MAX_DICTATION_SECONDS) void stopDictating();
    }, 250);
    return () => clearInterval(timer);
  }, [mic]);

  // Escape stops listening and drops the sentence that had not settled yet.
  // Everything already settled stays: it is in the draft, and the user can see it.
  useEffect(() => {
    if (mic !== "recording") return;
    function onKey(e: KeyboardEvent) {
      if (e.key !== "Escape") return;
      e.preventDefault();
      cancelDictating();
    }
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [mic]);

  // Leaving the composer (thread switch, pane close) must release the mic.
  useEffect(
    () => () => {
      const id = recordingRef.current;
      recordingRef.current = null;
      if (id) void actions.cancelDictation(id).catch(() => undefined);
      browserTakeRef.current?.cancel();
      browserTakeRef.current = null;
    },
    [],
  );

  if (!settings) return null;

  submitRef.current = () => void submit();

  // Waiting on the server either way, so the button can't be pressed again.
  const micBusy = mic === "starting" || mic === "transcribing";
  const running = thread ? thread.status !== "idle" : false;
  // A queued follow-up is deliberately provider-neutral: it waits outside the
  // live turn and starts as an ordinary turn after the thread settles.
  const acceptsRunningInput =
    agent === "claude" || agent === "claudex" || agent === "codex" || agent === "kimi";
  const uploading = attachments.some((a) => a.progress !== undefined);
  const canSend =
    (text.trim().length > 0 || attachments.length > 0) && !uploading && state.conn === "online";
  // While a turn is live, the same primary control changes from Stop to Queue
  // as soon as there is a follow-up to store, including attachments.
  const canQueue =
    running &&
    !!thread &&
    (text.trim().length > 0 || attachments.length > 0) &&
    !uploading &&
    state.conn === "online";
  // Typing while the agent works should reach the agent while it is still
  // working — that is the whole point. Claude and Codex inject the note into
  // the live prompt; Kimi's driver holds it and starts it at the provider's
  // own prompt boundary. Two things have no mid-turn path and still have to
  // wait outside the turn: attachments (steer is text-only) and an armed
  // hand-back, whose follow-up is meant to run as its own turn on the gateway
  // it is being handed to.
  const steersNow =
    running &&
    !!thread &&
    acceptsRunningInput &&
    attachments.length === 0 &&
    !handBackGateway;
  const queuedMessages = thread ? state.queuedMessages[thread.id] ?? [] : [];

  const slashContext = slashContextAt(text, cursorPos ?? text.length);
  const slashCommands = SLASH_COMMANDS.filter(
    (command) => command.name.slice(1).startsWith(slashContext?.query ?? ""),
  );
  const slashKey = slashContext
    ? `${slashContext.start}:${slashContext.query}`
    : null;
  const slashOpen =
    slashContext != null && slashCommands.length > 0 && dismissedSlashKey !== slashKey;
  const selectedSlashIndex = Math.min(slashIndex, Math.max(0, slashCommands.length - 1));

  useEffect(() => {
    setSlashIndex(0);
  }, [slashKey]);

  // Latest renderable context snapshot for this thread. Dedicated snapshots
  // update during a turn/compaction/model switch; old turn-boundary usage stays
  // as a replay-compatible fallback. Usage-less turns never blank a good ring.
  const latestUsage = useMemo(() => {
    if (!thread || state.feedThreadId !== thread.id) return undefined;
    for (let i = state.feed.length - 1; i >= 0; i -= 1) {
      const item = state.feed[i];
      if (
        (item.type === "context_usage" || item.type === "turn_end") &&
        isRenderableUsage(item.usage)
      ) {
        return item.usage;
      }
    }
    return undefined;
  }, [state.feed, state.feedThreadId, thread]);

  function updateText(v: string) {
    // Every edit that is not the voice's own goes through here, so this is
    // where the voice region learns the text moved under it.
    if (regionRef.current) setRegion(rebaseRegion(regionRef.current, textRef.current, v));
    textRef.current = v;
    setText(v);
    textDrafts.set(key, v);
  }

  function trackCursor(next: HTMLTextAreaElement) {
    setCursorPos(next.selectionStart);
    setDismissedSlashKey(null);
  }

  function chooseSlashCommand(command: SlashCommand) {
    const currentCursor = cursorPos ?? text.length;
    const context = slashContextAt(text, currentCursor);
    if (!context) return;
    const insertion = `${command.name} `;
    const next = `${text.slice(0, context.start)}${insertion}${text.slice(currentCursor)}`;
    updateText(next);
    const nextCursor = context.start + insertion.length;
    setCursorPos(nextCursor);
    setDismissedSlashKey(null);
    requestAnimationFrame(() => {
      taRef.current?.focus();
      taRef.current?.setSelectionRange(nextCursor, nextCursor);
    });
  }

  function updateAttachments(next: DraftAttachment[]) {
    setAttachments(next);
    if (next.length > 0) attachDrafts.set(key, next);
    else attachDrafts.delete(key);
  }

  async function addFiles(files: File[]) {
    if (files.length === 0) return;
    setAttachError(null);
    const room = MAX_ATTACHMENTS - attachments.length;
    if (room <= 0) {
      setAttachError(`You can attach at most ${MAX_ATTACHMENTS} files.`);
      return;
    }
    const picked = files.slice(0, room);
    const toUpload = picked.filter(needsUpload);
    const results = await Promise.all(picked.filter((f) => !needsUpload(f)).map(fileToAttachment));
    const added: DraftAttachment[] = [];
    for (const r of results) {
      if ("error" in r) setAttachError(r.error);
      else added.push(r);
    }
    if (files.length > room) {
      setAttachError(`You can attach at most ${MAX_ATTACHMENTS} files.`);
    }
    for (const file of toUpload) {
      const draftFile = startUpload(file);
      if (draftFile) added.push(draftFile);
    }
    if (added.length === 0) return;
    const next = [...(attachDrafts.get(key) ?? []), ...added];
    if (attachmentWireBytes(next) > MAX_ATTACHMENT_TOTAL_BASE64) {
      added.forEach(releaseDraft);
      setAttachError(
        `That's too much to send in one message — attachments have to total under ${MAX_ATTACHMENT_TOTAL_LABEL}.`,
      );
      return;
    }
    updateAttachments(next);
  }

  /** A thread on another machine has nowhere here to upload to: its bytes have
   *  to ride in the message, so its files keep the ordinary limit. */
  const uploadsHere =
    !!state.http && !remoteMachineId(state, thread?.machineId ?? draft?.machineId);

  function needsUpload(file: File): boolean {
    if (!uploadsHere || file.size > MAX_UPLOAD_BYTES) return false;
    if (file.size > MAX_ATTACHMENT_BYTES) return true;
    return file.size > MEDIA_UPLOAD_OVER_BYTES && mediaKind(file.name, file.type) !== null;
  }

  /** Begin sending a big file now and hand back its chip. The draft is edited
   *  through `attachDrafts`, not this render's state: the upload outlives both
   *  the render and, if the user switches chats, the draft being on screen. */
  function startUpload(file: File): DraftAttachment | null {
    if (!state.http) return null;
    const mimeType = normalizedAttachmentMime(file.name, file.type);
    const localId = `a${++attachSeq}`;
    const draftKey = key;
    const edit = (change: (a: DraftAttachment) => DraftAttachment | null) => {
      const current = attachDrafts.get(draftKey);
      if (!current?.some((a) => a.localId === localId)) return;
      const next = current.flatMap((a) => (a.localId === localId ? change(a) ?? [] : a));
      if (next.length > 0) attachDrafts.set(draftKey, next);
      else attachDrafts.delete(draftKey);
      if (keyRef.current === draftKey) setAttachments(next);
    };
    const abort = new AbortController();
    uploadAborts.set(localId, abort);
    void uploadAttachment(
      state.http,
      file,
      mimeType,
      (progress) => edit((a) => ({ ...a, progress })),
      abort.signal,
    )
      .then((uploadId) => edit((a) => ({ ...a, uploadId, progress: undefined })))
      .catch((error: unknown) => {
        edit((a) => {
          if (a.previewUrl) URL.revokeObjectURL(a.previewUrl);
          return null;
        });
        if ((error as DOMException)?.name === "AbortError") return;
        if (keyRef.current === draftKey) {
          setAttachError(`Couldn't attach '${file.name}': ${(error as Error).message}.`);
        }
      })
      .finally(() => uploadAborts.delete(localId));
    return {
      localId,
      name: file.name || "file",
      mimeType,
      data: "",
      progress: 0,
      previewUrl: mediaKind(file.name, mimeType) ? URL.createObjectURL(file) : undefined,
    };
  }

  async function pasteFromClipboard(data: DataTransfer): Promise<boolean> {
    const files = clipboardFiles(data);
    if (files.length > 0) {
      await addFiles(files);
      return true;
    }

    // GNOME Screenshot currently offers a raw image/png target with no path.
    // WebKitGTK can expose the MIME type but neither a File nor getAsFile(), so
    // ask the Tauri backend to read those bytes directly from Wayland.
    const advertisedImage = Array.from(data.types).some((type) =>
      IMAGE_TYPES.includes(type),
    );
    try {
      const images = await readNativeClipboardImages();
      if (images.length > 0) {
        setAttachError(null);
        const room = MAX_ATTACHMENTS - attachments.length;
        if (room <= 0) {
          setAttachError(`You can attach at most ${MAX_ATTACHMENTS} files.`);
          return true;
        }
        const next = [
          ...attachments,
          ...images.slice(0, room).map((image) => ({
            localId: `a${++attachSeq}`,
            name: image.name,
            mimeType: normalizedAttachmentMime(image.name, image.mimeType),
            data: image.data,
          })),
        ];
        if (attachmentWireBytes(next) > MAX_ATTACHMENT_TOTAL_BASE64) {
          setAttachError(
            `That's too much to send in one message — attachments have to total under ${MAX_ATTACHMENT_TOTAL_LABEL}.`,
          );
          return true;
        }
        updateAttachments(next);
        if (images.length > room) {
          setAttachError(`You can attach at most ${MAX_ATTACHMENTS} files.`);
        }
        return true;
      } else if (advertisedImage) {
        setAttachError("Couldn't read the image from the clipboard.");
      }
    } catch (error) {
      setAttachError(error instanceof Error ? error.message : String(error));
    }
    return false;
  }

  function insertPastedText(value: string, start: number, end: number) {
    if (!value) return;
    const next = `${text.slice(0, start)}${value}${text.slice(end)}`;
    updateText(next);
    requestAnimationFrame(() => {
      const cursor = start + value.length;
      taRef.current?.setSelectionRange(cursor, cursor);
    });
  }

  function removeAttachment(localId: string) {
    const gone = attachments.find((a) => a.localId === localId);
    if (gone) releaseDraft(gone);
    updateAttachments(attachments.filter((a) => a.localId !== localId));
  }

  async function startDictating() {
    setAttachError(null);
    if (browserDictation && browserBlocker) {
      setAttachError(browserBlocker);
      return;
    }
    // Reply audio would be picked up by the mic and transcribed.
    readAloud.stop();
    setMic("starting");
    startingRef.current = true;
    earlyFramesRef.current = [];
    lastFinalRef.current = -1;
    try {
      if (browserDictation) {
        // This device's own mic: no live frames. The whole transcript lands
        // in the region below as one settled sentence when the take stops.
        browserTakeRef.current = await BrowserRecorder.start();
      } else {
        const id = await actions.startDictation();
        recordingRef.current = id;
        liveIdRef.current = id;
      }
      // The words go in at the caret. A box that was never clicked reports its
      // caret at 0, which is not a place anyone chose: append there instead.
      const ta = taRef.current;
      const length = textRef.current.length;
      const focused = !!ta && document.activeElement === ta;
      const at = ta && (focused || ta.selectionEnd > 0) ? Math.min(ta.selectionEnd, length) : length;
      setRegion({ anchor: at, len: 0 });
      startingRef.current = false;
      setMic("recording");
      const early = earlyFramesRef.current;
      earlyFramesRef.current = [];
      early.forEach(handleLiveFrame);
    } catch (e) {
      recordingRef.current = null;
      browserTakeRef.current = null;
      endLive(false);
      setMic("idle");
      setAttachError(e instanceof Error ? e.message : String(e));
    }
  }

  async function stopDictating() {
    const id = recordingRef.current;
    const take = browserTakeRef.current;
    if (!id && !take) return;
    recordingRef.current = null;
    browserTakeRef.current = null;
    setMic("transcribing");
    try {
      if (take) {
        const clip = await take.stop();
        const spoken = clip ? await actions.transcribeClip(clip.base64, clip.mime) : "";
        if (spoken) applySpoken(spoken, true);
        else setAttachError("Didn't catch that. Nothing was said.");
        return;
      }
      if (!id) return;
      const heard = await actions.stopDictationLive(id);
      // The answer and the last live frames travel separately, so settle any
      // sentence whose final frame has not landed. A server older than live
      // dictation sends no segments at all: its whole text is the one sentence.
      const segments = heard.segments ?? (heard.text ? [heard.text] : []);
      segments.forEach((spoken, n) => {
        if (n <= lastFinalRef.current) return;
        applySpoken(spoken, true);
        lastFinalRef.current = n;
      });
      if (!heard.text) setAttachError("Didn't catch that. Nothing was said.");
    } catch (e) {
      setAttachError(e instanceof Error ? e.message : String(e));
    } finally {
      endLive(true);
      setMic("idle");
    }
  }

  function cancelDictating() {
    const id = recordingRef.current;
    recordingRef.current = null;
    browserTakeRef.current?.cancel();
    browserTakeRef.current = null;
    endLive(true);
    setMic("idle");
    if (id) void actions.cancelDictation(id).catch(() => undefined);
  }

  /** Tap while a reply is playing stops it; otherwise flips the mode. This
   *  tap is also the gesture that lets phones play audio later. */
  function toggleReadAloud() {
    if (readAloudState.speaking) {
      readAloud.stop();
      return;
    }
    if (!readAloudState.enabled && !speech?.speak) {
      setAttachError(speech?.speakHint ?? "Read-aloud isn't set up on this server");
      return;
    }
    readAloud.setEnabled(!readAloudState.enabled);
  }

  // "/btw note" is muscle memory from Claude Code for mid-turn context; accept
  // (and strip) it in both states so it never leaks into the prompt verbatim.
  const stripBtw = (s: string) => s.replace(/^\/btw\b\s*/i, "");

  function queueMessage() {
    if (!thread || !canQueue) return;
    const note = stripBtw(text.trim());
    const outgoingNote = replyTo ? formatReply(replyTo, note) : note;
    const queued = outgoingAttachments(attachments);
    if (!outgoingNote && queued.length === 0) return;
    dispatch({
      type: "queueMessage",
      threadId: thread.id,
      text: outgoingNote,
      attachments: queued,
    });
    attachments.forEach(releaseDraft);
    updateText("");
    updateAttachments([]);
    setAttachError(null);
    onClearReply();
  }

  async function submit() {
    // Sending mid-dictation: settle the sentence in progress first, then send
    // from the render that has it (see the submitAfterMic effect).
    if (recordingRef.current) {
      setSubmitAfterMic(true);
      await stopDictating();
      return;
    }
    if (uploading) {
      setAttachError("Still uploading. Send it when the file is ready.");
      return;
    }
    if (running && thread) {
      if (!canQueue) {
        setAttachError("Finish the message before sending it.");
        return;
      }
      if (steersNow) {
        const note = stripBtw(text.trim());
        const outgoing = replyTo ? formatReply(replyTo, note) : note;
        const typed = text;
        updateText("");
        setAttachError(null);
        markJustSent();
        try {
          await actions.steer(outgoing);
          onClearReply();
        } catch {
          updateText(typed); // restore so nothing is lost
        }
        return;
      }
      queueMessage();
      // Arm the hand-back next to the follow-up it belongs with: the server
      // refuses a mid-turn switch, so `applyArmedHermesSwaps` performs it at
      // the turn boundary — ahead of the queue flush, which is what puts the
      // gateway in place for the turn the follow-up actually runs on.
      if (handBackGateway) void actions.handToHermes(thread.id);
      return;
    }
    const body = stripBtw(text.trim());
    if (!body && attachments.length === 0) return;
    // Idle: the switch has to land BEFORE the turn starts, or the message runs
    // on the agent the user just took it away from. A refusal (a busy thread
    // that raced us, a gateway that has since been removed) stops the send —
    // `handToHermes` has already put the reason in the transcript.
    if (thread && handBackGateway && !(await actions.handToHermes(thread.id))) {
      return;
    }
    const outgoing = outgoingAttachments(attachments);
    const keptAttachments = attachments;
    const outgoingBody = replyTo ? formatReply(replyTo, body) : body;
    updateText("");
    updateAttachments([]);
    setAttachError(null);
    markJustSent();
    try {
      await actions.send(outgoingBody, outgoing);
      keptAttachments.forEach(releaseDraft);
      onClearReply();
    } catch {
      updateText(body); // restore so nothing is lost
      updateAttachments(keptAttachments);
    }
  }

  async function runCompact() {
    if (running && thread) {
      if (!acceptsRunningInput) {
        setAttachError(
          "Messages while working aren't supported for this agent — press Stop to interrupt.",
        );
        return;
      }
      markJustSent();
      try {
        await actions.steer("/compact");
      } catch {
        setAttachError("Couldn't compact the context.");
      }
      return;
    }
    markJustSent();
    try {
      await actions.send("/compact", []);
    } catch {
      setAttachError("Couldn't compact the context.");
    }
  }

  function patch(p: Partial<ThreadSettings>) {
    void actions.setSettings({ ...settings!, ...p });
  }

  function confirmClaudeSwitch(feature: "Context" | "Chrome") {
    const claude = agents.find((candidate) => candidate.id === "claude");
    if (!claude?.available) {
      setAttachError(claude?.authHint ?? "Claude is not available on this machine.");
      return;
    }
    const subject = thread ? "conversation" : "draft";
    if (
      !window.confirm(
        `${feature} is available only with Claude. Switch this ${subject} from Codex to Claude?`,
      )
    ) {
      return;
    }
    if (thread) void actions.setThreadAgent("claude");
    else actions.setDraftAgent("claude");
  }

  // AI + model now live in their own right-side pill (AgentModelPicker); these
  // option arrays feed it. Everything else folds into the plus-button menu.
  const isHermes = agent === "hermes";
  const agentOptions: SettingOption[] = agents
    .filter((a) => isAgentVisible(a.id))
    .map((a) => ({
      value: a.id,
      label: a.name,
      glyph: <AgentMark agent={a.id} size={17} />,
      tag: a.available ? undefined : "offline",
      selected: a.id === agent,
      onSelect: () =>
        thread ? void actions.setThreadAgent(a.id) : actions.setDraftAgent(a.id),
    }));

  const modelOptions: SettingOption[] = [];
  // A stored model the roster no longer advertises still names itself.
  if (!currentModel && settings.model) {
    modelOptions.push({
      value: settings.model,
      label: settings.model,
      selected: true,
      onSelect: () => undefined,
    });
  }
  for (const m of models) {
    const kind = isHermes ? hermesPresence(state.hermesStatuses[m.id]).kind : undefined;
    modelOptions.push({
      value: m.id,
      label: m.name,
      dot: kind,
      tag: kind === "offline" ? "offline" : kind === "checking" ? "checking" : undefined,
      selected: m.id === settings.model,
      onSelect: () =>
        patch({
          model: m.id,
          effort: effortForModel(m, settings.effort, usesProviderEffortDefault),
          wideContext:
            m.supportsWideContext && agent === "claude" ? settings.wideContext : undefined,
        }),
    });
  }
  const modelGroupLabel = isHermes ? "Gateway" : agent === "claudex" ? "Profile" : "Model";

  // Effort rides alongside model in the same AI pill — it belongs to the model.
  const effortOptionList: SettingOption[] = [];
  if (effortOptions.length > 0) {
    const effortValue =
      settings.effort && effortOptions.includes(settings.effort)
        ? settings.effort
        : usesProviderEffortDefault
          ? ""
          : (effortForModel(currentModel) ?? effortOptions[0]);
    if (usesProviderEffortDefault) {
      effortOptionList.push({
        value: "",
        label: `Default${currentModel?.defaultEffort ? ` (${effortLabel(currentModel.defaultEffort)})` : ""}`,
        selected: effortValue === "",
        onSelect: () => patch({ effort: undefined }),
      });
    }
    for (const id of effortOptions) {
      effortOptionList.push({
        value: id,
        label: effortLabel(id),
        selected: effortValue === id,
        onSelect: () => patch({ effort: id }),
      });
    }
  }

  // Context window and Chrome are properties of the AI, not of the message being
  // written, so they hang off the AI pill with the model and effort rather than
  // off the plus button — which is now only ever "attach a file".
  const aiSections: SettingRow[] = [];

  if (agent === "codex") {
    aiSections.push({
      key: "ctx",
      icon: <BracketsIcon size={15} />,
      label: "Context",
      valueGlyph: <AgentMark agent="claude" size={15} />,
      valueLabel: "Claude only",
      disabled: running,
      hint: "Claude only — click to confirm switching this conversation to Claude",
      options: [],
      action: () => confirmClaudeSwitch("Context"),
    });
  }

  if (agent === "claude" || ((agent === "claudex" || agent === "kimi") && fixedContextLabel)) {
    // Fixed-window models and 200K-only Claude models show the value but offer
    // no choice; only wide-context Claude gets a real toggle.
    const locked = !!fixedContextLabel || !supportsWideContext;
    aiSections.push({
      key: "ctx",
      icon: <BracketsIcon size={15} />,
      label: "Context",
      disabled: locked,
      valueLabel: fixedContextLabel
        ? fixedContextLabel
        : settings.wideContext && supportsWideContext
          ? "1M"
          : "200K",
      hint: fixedContextLabel
        ? `${currentModel?.name ?? "This model"} always uses a ${fixedContextLabel} context window`
        : supportsWideContext
          ? "Choose Claude's context-window size"
          : `${currentModel?.name ?? "This Claude model"} supports a 200K context window`,
      options: locked
        ? []
        : [
            {
              value: "200k",
              label: "200K",
              selected: !settings.wideContext,
              onSelect: () => patch({ wideContext: false }),
            },
            {
              value: "1m",
              label: "1M",
              selected: !!settings.wideContext,
              onSelect: () => patch({ wideContext: true }),
            },
          ],
    });
  }

  if (agent === "claude") {
    aiSections.push({
      key: "chrome",
      icon: <GlobeIcon size={15} />,
      label: "Chrome",
      disabled: running,
      hint: "Launch this Claude Code session with --chrome so it can use the Claude in Chrome extension",
      options: [
        {
          value: "default",
          label: "Default",
          selected: !settings.claudeChrome,
          onSelect: () => patch({ claudeChrome: false }),
        },
        {
          value: "enabled",
          label: "Enabled",
          selected: !!settings.claudeChrome,
          onSelect: () => patch({ claudeChrome: true }),
        },
      ],
    });
  } else if (agent === "codex") {
    aiSections.push({
      key: "chrome",
      icon: <GlobeIcon size={15} />,
      label: "Chrome",
      valueGlyph: <AgentMark agent="claude" size={15} />,
      valueLabel: "Claude only",
      disabled: running,
      hint: "Claude only — click to confirm switching this conversation to Claude",
      options: [],
      action: () => confirmClaudeSwitch("Chrome"),
    });
  }

  // Access and Mode stay out on the bar itself (see the pills below) rather than
  // inside any menu — they're the two settings changed often enough to want one
  // click, not two. Remote Hermes agents govern their own approvals/plan mode
  // server-side, so they get neither.

  const attachFull = attachments.length >= MAX_ATTACHMENTS;

  // "Build with Opus 5…" / "Plan with Opus 5…", falling back to the mode word
  // alone when the model doesn't name itself.
  const verb = settings.mode === "plan" ? "Plan" : "Build";
  const workPlaceholder = currentModel?.name
    ? `${verb} with ${currentModel.name}…`
    : settings.mode === "plan"
      ? "Chart a course — describe what to plan…"
      : "Give your orders…";
  const placeholder =
    running
      ? steersNow
        ? "Send a note while it works — Enter delivers it now…"
        : "Queue a follow-up — Enter queues, Stop interrupts…"
      : agentInfo && !agentInfo.available
        ? (agentInfo.authHint ?? `${agentInfo.name} is not available`)
        : quickHome
          ? quickMode === "build"
            ? "Describe what you want to build…"
            : "Ask anything…"
          : workPlaceholder;

  return (
    <div className="composer">
      {agentInfo && !agentInfo.available && agentInfo.authHint && (
        <div className="composer-warn">{agentInfo.authHint}</div>
      )}
      {/* Say what sending is about to do. The switch is a real change of who
          works this chat, and it happens on send rather than on a control the
          user pressed — so it is announced before, not discovered after. */}
      {handBackName && (
        <div className="composer-handback">
          Sending hands this chat back to <strong>{handBackName}</strong>
          {running ? " once the current turn finishes." : " for the next turn."}
        </div>
      )}
      {attachError && <div className="attach-err">{attachError}</div>}
      <div
        className={`composer-card${fileDragActive ? " file-drag" : ""}`}
        onDragEnter={(e) => {
          if (!Array.from(e.dataTransfer.types).includes("Files")) return;
          e.preventDefault();
          setFileDragActive(true);
        }}
        onDragOver={(e) => {
          if (!Array.from(e.dataTransfer.types).includes("Files")) return;
          e.preventDefault();
          e.dataTransfer.dropEffect = "copy";
          setFileDragActive(true);
        }}
        onDragLeave={(e) => {
          if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
            setFileDragActive(false);
          }
        }}
        onDrop={(e) => {
          const files = Array.from(e.dataTransfer.files);
          if (files.length === 0) return;
          e.preventDefault();
          setFileDragActive(false);
          void addFiles(files);
        }}
      >
        {quickMode === "build" && <BuildWorkspaceTray />}
        {queuedMessages.length > 0 && thread && (
          <div className="queued-messages" aria-label="Queued messages">
            {queuedMessages.map((message, index) => (
              <div
                className="queued-message"
                key={`${index}:${message.text}:${message.attachments?.map((a) => a.name).join(",") ?? ""}`}
              >
                <ClockIcon className="queued-message-mark" size={14} />
                <span className="queued-message-copy">
                  <span className="queued-message-label">Queued</span>
                  <span className="queued-message-text">
                    {message.text || "Attachment-only message"}
                  </span>
                  {message.attachments && message.attachments.length > 0 && (
                    <span
                      className="queued-message-attachments"
                      title={message.attachments.map((a) => a.name).join(", ")}
                    >
                      {message.attachments.slice(0, 3).map((attachment) => (
                        <AttachmentThumb key={attachment.name} attachment={attachment} compact />
                      ))}
                      <span className="queued-message-attachment-count">
                        {message.attachments.length} file{message.attachments.length === 1 ? "" : "s"}
                      </span>
                    </span>
                  )}
                </span>
                <button
                  type="button"
                  className="queued-message-remove"
                  aria-label="Remove queued message"
                  title="Remove queued message"
                  onClick={() => dispatch({ type: "clearQueuedMessage", threadId: thread.id, index })}
                >
                  <XIcon size={12} />
                </button>
              </div>
            ))}
          </div>
        )}
        {fileDragActive && <div className="composer-drop-hint">Drop files to attach</div>}
        {attachments.length > 0 && (
          <div className="composer-attachments">
            {attachments.map((a) => (
              <div
                className={
                  a.previewUrl
                    ? `attach-chip attach-chip-${mediaKind(a.name, a.mimeType)}`
                    : isImageAttachment(a.name, a.mimeType)
                      ? "attach-chip"
                      : "attach-chip attach-chip-file"
                }
                key={a.localId}
              >
                {a.progress !== undefined && (
                  <span className="attach-progress" role="status">
                    Uploading {Math.floor(a.progress * 100)}%
                  </span>
                )}
                {a.previewUrl ? (
                  mediaKind(a.name, a.mimeType) === "video" ? (
                    <>
                      <VideoPlayer url={a.previewUrl} name={a.name} />
                      <span className="attach-chip-name" title={a.name}>{a.name}</span>
                    </>
                  ) : (
                    <AudioPlayer url={a.previewUrl} name={a.name} compact />
                  )
                ) : isImageAttachment(a.name, a.mimeType) ? (
                  <>
                    <span className="attach-image-frame">
                      <img src={attachmentDataUrl(a)} alt={a.name} />
                    </span>
                    <span className="attach-chip-name" title={a.name}>{a.name}</span>
                  </>
                ) : (
                  <span className="attach-file-info">
                    <PaperclipIcon size={13} />
                    <span className="attach-file-name" title={a.name}>
                      {a.name}
                    </span>
                  </span>
                )}
                <button
                  type="button"
                  className="attach-remove"
                  title={`Remove ${a.name}`}
                  onClick={() => removeAttachment(a.localId)}
                >
                  <XIcon size={11} />
                </button>
              </div>
            ))}
          </div>
        )}
        <div
          ref={composerInputRef}
          className={`composer-input${mic === "transcribing" || micNote ? " busy" : ""}`}
        >
          {slashOpen && (
            <div className="slash-pop" role="listbox" aria-label="Commands">
              <div className="slash-pop-head">
                <span className="slash-pop-mark">/</span>
                <span>Commands</span>
                <span className="slash-pop-hint">↑↓ choose · Enter insert</span>
              </div>
              <div className="slash-pop-list">
                {slashCommands.map((command, index) => (
                  <button
                    key={command.name}
                    type="button"
                    role="option"
                    aria-selected={index === selectedSlashIndex}
                    className={`slash-option${index === selectedSlashIndex ? " selected" : ""}`}
                    onMouseDown={(event) => event.preventDefault()}
                    onMouseEnter={() => setSlashIndex(index)}
                    onClick={() => chooseSlashCommand(command)}
                  >
                    <span className="slash-option-name">{command.name}</span>
                    <span className="slash-option-copy">
                      <span className="slash-option-label">{command.label}</span>
                      <span className="slash-option-detail">{command.detail}</span>
                    </span>
                  </button>
                ))}
              </div>
            </div>
          )}
          {replyTo && (
            <div className="reply-context" role="status">
              {replyTo.attachments && replyTo.attachments.length > 0 &&
                isImageAttachment(replyTo.attachments[0].name, replyTo.attachments[0].mimeType) &&
                state.http && thread && (
                <span className="reply-context-image" aria-hidden="true">
                  <img
                    src={attachmentUrl(state.http, thread.id, replyTo.attachments[0].id, {
                      machineId: remoteMachineId(state, thread.machineId),
                    })}
                    alt=""
                  />
                </span>
              )}
              <div className="reply-context-copy">
                <span className="reply-context-label">Replying to {replyTo.author}</span>
                <span className="reply-context-text">
                  {replyPreview(replyTo.text) || (replyTo.attachments?.length ? "Attachment" : "Empty message")}
                </span>
              </div>
              <button
                type="button"
                className="reply-context-close"
                title="Cancel reply"
                aria-label="Cancel reply"
                onClick={onClearReply}
              >
                <XIcon size={14} />
              </button>
            </div>
          )}
          {(mic === "transcribing" || micNote) && (
            <div className="dictation-busy" role="status">
              <span className="dictation-spinner" aria-hidden="true" />
              <span>
                {micNote ? micNote.charAt(0).toUpperCase() + micNote.slice(1) : "Finishing…"}
              </span>
            </div>
          )}
          <div className="composer-md">
            <div ref={backdropRef} className="composer-md-backdrop" aria-hidden="true">
              {highlighted}
              {/* A trailing newline collapses in a div but not in a textarea;
                  this keeps the last empty line's height so the layers agree. */}
              {"\u200b"}
            </div>
            {/* Live dictation. A third copy of the draft, laid out exactly like
                the two around it and with invisible glyphs, whose only job is
                to put two marks at the right characters: a tint under the
                sentence still being heard, and the blue caret where the next
                words will land. The textarea's own caret stays the user's. */}
            {voiceRegion && (
              <div
                ref={voiceLayerRef}
                className="composer-md-backdrop composer-voice-layer"
                aria-hidden="true"
              >
                {text.slice(0, voiceRegion.anchor)}
                <span className="voice-guess">
                  {text.slice(voiceRegion.anchor, voiceRegion.anchor + voiceRegion.len)}
                </span>
                <span className="voice-caret" />
                {text.slice(voiceRegion.anchor + voiceRegion.len)}
                {"\u200b"}
              </div>
            )}
            <textarea
              ref={attachTextarea}
              rows={1}
              value={text}
              placeholder={placeholder}
              autoCorrect="on"
              autoCapitalize="sentences"
              spellCheck={true}
              onChange={(e) => {
                updateText(e.target.value);
                trackCursor(e.currentTarget);
              }}
              onClick={(e) => trackCursor(e.currentTarget)}
              onSelect={(e) => trackCursor(e.currentTarget)}
              onPaste={(e) => {
                const files = clipboardFiles(e.clipboardData);
                if (files.length > 0) {
                  e.preventDefault();
                  void addFiles(files);
                  return;
                }

                // Preserve ordinary browser text paste. In the desktop shell we
                // first check the native clipboard because WebKit can flatten a
                // copied file into indistinguishable plain path text.
                const pastedText = e.clipboardData.getData("text/plain");
                const hasText = pastedText.length > 0;
                const hasImageType = Array.from(e.clipboardData.types).some((type) =>
                  IMAGE_TYPES.includes(type),
                );
                const nativeShell = "__TAURI_INTERNALS__" in window;
                if (hasText && !hasImageType && !nativeShell) return;

                // Native Linux file copies can look exactly like a plain path to
                // WebKit. Hold the default text insertion until the backend has
                // checked the native file-list clipboard, then restore normal text
                // paste when it wasn't an image file.
                e.preventDefault();
                const start = e.currentTarget.selectionStart;
                const end = e.currentTarget.selectionEnd;
                void pasteFromClipboard(e.clipboardData).then((attached) => {
                  if (!attached && hasText) insertPastedText(pastedText, start, end);
                });
              }}
              onKeyDown={(e) => {
                if (slashOpen) {
                  if (e.key === "ArrowDown") {
                    e.preventDefault();
                    setSlashIndex((index) => (index + 1) % slashCommands.length);
                    return;
                  }
                  if (e.key === "ArrowUp") {
                    e.preventDefault();
                    setSlashIndex(
                      (index) => (index - 1 + slashCommands.length) % slashCommands.length,
                    );
                    return;
                  }
                  if (e.key === "Escape") {
                    e.preventDefault();
                    setDismissedSlashKey(slashKey);
                    return;
                  }
                  if (e.key === "Enter" && !e.shiftKey) {
                    e.preventDefault();
                    chooseSlashCommand(slashCommands[selectedSlashIndex]);
                    return;
                  }
                }
                if (e.key === "Enter" && !e.shiftKey) {
                  e.preventDefault();
                  void submit();
                }
              }}
              onScroll={(e) => {
                if (backdropRef.current) backdropRef.current.scrollTop = e.currentTarget.scrollTop;
                if (voiceLayerRef.current) {
                  voiceLayerRef.current.scrollTop = e.currentTarget.scrollTop;
                }
              }}
            />
          </div>
        </div>
        <input
          ref={fileRef}
          type="file"
          multiple
          hidden
          onChange={(e) => {
            void addFiles(Array.from(e.target.files ?? []));
            e.target.value = ""; // allow re-selecting the same file
          }}
        />
        <div className="composer-strip">
          <div className="composer-left">
            {/* One click, one thing: the plus attaches a file. Every setting
                that used to hide behind it now lives on the AI pill instead. */}
            <button
              type="button"
              className="cset-trigger"
              disabled={attachFull}
              aria-label="Attach files"
              title={
                attachFull
                  ? `You can attach at most ${MAX_ATTACHMENTS} files`
                  : "Attach images or files (or paste into the box)"
              }
              onClick={() => fileRef.current?.click()}
            >
              <PlusIcon size={19} strokeWidth={2.2} />
            </button>
            {agent !== "hermes" && (
              <>
                <PillPicker
                  ariaLabel="Mode"
                  value={settings.mode}
                  options={MODE_OPTIONS}
                  onChange={(m) => patch({ mode: m })}
                  showLabel
                />
                <PillPicker
                  ariaLabel="Access"
                  value={settings.access}
                  options={ACCESS_OPTIONS}
                  onChange={(a) => patch({ access: a })}
                  showLabel
                />
              </>
            )}
          </div>

          <div className="composer-actions">
            {latestUsage && (
              <ContextMeter
                usage={latestUsage}
                anchorRef={composerInputRef}
                onCompact={() => void runCompact()}
              />
            )}
            {readAloudState.speaking && <ReadAloudRate className="composer-rate" />}
            {showReadAloud && (
              <button
                type="button"
                className={`mic-btn read-aloud-btn${readAloudState.enabled ? " on" : ""}${readAloudState.speaking ? " speaking" : ""}`}
                aria-pressed={readAloudState.enabled}
                aria-label="Read replies aloud"
                title={
                  readAloudState.speaking
                    ? "Reading the reply aloud. Tap to stop"
                    : readAloudState.error
                      ? `Read-aloud failed: ${readAloudState.error}`
                      : readAloudState.enabled
                        ? "Read-aloud is on: replies are spoken on this device. Tap to turn off"
                        : "Read replies aloud on this device"
                }
                onClick={toggleReadAloud}
              >
                <SpeakerIcon size={18} />
              </button>
            )}
            {showMic && (
              <button
                type="button"
                className={`mic-btn${mic === "recording" ? " recording" : micBusy ? " working" : ""}`}
                disabled={micBusy}
                aria-pressed={mic === "recording"}
                aria-label="Dictate"
                title={
                  mic === "recording"
                      ? "Stop dictating (Esc also drops the sentence in progress)"
                      : mic === "transcribing"
                        ? "Finishing the last sentence…"
                        : mic === "starting"
                          ? "Opening the microphone…"
                          : "Dictate: your words appear as you speak. Click again to stop"
                }
                onClick={() => (mic === "recording" ? void stopDictating() : void startDictating())}
              >
                <MicIcon size={18} />
                {mic === "recording" && <span className="mic-time">{clock(micSeconds)}</span>}
              </button>
            )}
            {voice?.available && thread && (
              <button
                type="button"
                className={`mic-btn voice-btn${state.voice.frame?.sessionId ? " live" : ""}${voice.configured ? "" : " unconfigured"}`}
                aria-label="Voice conversation"
                title={
                  voice.configured
                    ? state.voice.frame?.sessionId
                      ? "Voice conversation is live — reopen it"
                      : "Start a voice conversation with this thread's agent"
                    : "Set up ElevenLabs in Settings → Voice to talk to your agent"
                }
                onClick={() => {
                  if (!voice.configured) {
                    dispatch({
                      type: "noticeAdd",
                      notice: {
                        id: Date.now(),
                        threadId: thread.id,
                        title: "Voice Parlay",
                        body: "Connect your ElevenLabs API key and pick a voice in Settings → Voice first.",
                      },
                    });
                    return;
                  }
                  if (state.voice.frame?.sessionId) {
                    dispatch({ type: "voiceOpen", open: true });
                    return;
                  }
                  void actions.startVoiceSession(thread.id).catch((e) => {
                    dispatch({
                      type: "noticeAdd",
                      notice: {
                        id: Date.now(),
                        threadId: thread.id,
                        title: "Voice Parlay",
                        body: e instanceof Error ? e.message : String(e),
                      },
                    });
                  });
                }}
              >
                <VoiceWaveIcon size={18} />
              </button>
            )}
            <AgentModelPicker
              agent={agent}
              showAgents={!hermesLocked}
              agentsDisabled={running}
              agentOptions={agentOptions}
              modelGroupLabel={modelGroupLabel}
              modelOptions={modelOptions}
              effortOptions={effortOptionList}
              sections={aiSections}
            />
            {running && !canQueue ? (
              // With an empty composer the primary button remains Stop. Once
              // the user types, it becomes the queue action below.
              <button
                type="button"
                className="send-btn stop"
                title={
                  queuedMessages.length > 0
                    ? "Interrupt turn and send queued message"
                    : "Interrupt turn"
                }
                aria-label={
                  queuedMessages.length > 0
                    ? "Interrupt turn and send queued message"
                    : "Interrupt turn"
                }
                onClick={() => void actions.interrupt().catch(() => undefined)}
              >
                <StopIcon size={16} />
              </button>
            ) : (
              <button
                type="button"
                className={`send-btn${running && !steersNow ? " queue" : ""}`}
                disabled={!canSend}
                title={
                  running
                    ? steersNow
                      ? "Send now (Enter)"
                      : "Queue message (Enter)"
                    : "Send (Enter)"
                }
                aria-label={
                  running
                    ? steersNow
                      ? "Send message now"
                      : "Queue message"
                    : "Send message"
                }
                onClick={() => void submit()}
              >
                {running && !steersNow ? (
                  <ClockIcon size={19} />
                ) : (
                  <ArrowUpIcon size={19} />
                )}
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
});
