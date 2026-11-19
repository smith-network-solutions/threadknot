import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { SharedLayout } from "./protocol";
import { useStore } from "../state/store";

export interface ChatFolder {
  id: string;
  workspaceId: string;
  name: string;
}

/** Sidebar presentation preferences, persisted whole so a single read/write
 *  keeps the four knobs in sync. Consumed by the Sidebar and (later) the card
 *  view and hover cards built on top of it. */
export interface SidebarLayout {
  /** Slim list rows, denser compact rows, or the richer card grid. */
  view: "list" | "compact" | "cards";
  /** Bigger, semibold workspace names for readability. */
  bigNames: boolean;
  /** Float workspaces that live on this machine to the top of the fleet. */
  pinLocal: boolean;
  /** Show the relative-time column on thread rows (list + cards). Compact view
   *  always hides it regardless (the time still lives in the hover card). */
  showTimes: boolean;
  /** Show the model/agent mark beside each chat row. */
  showAgents: boolean;
  /** Reveal workspaces stashed with "Hide project" alongside the rest, marked
   *  rather than removed, so a batch can be brought back in place. This is a
   *  per-device view toggle; what is hidden is on the workspace record and
   *  syncs mesh-wide. */
  showHidden: boolean;
  /** List threads a Bosun opened inline in their workspace. Off by default:
   *  each workspace folds them into one "<bosun> · N need you" row that opens
   *  the Bosun task list (docs/BOSUN.md §10.7). */
  showBosunThreads: boolean;
  /** Sidebar width in px, mirrored onto the --sidebar-w CSS variable. */
  width: number;
  /** Collapsed (animated to zero width) on desktop. Ignored on mobile, where
   *  the sidebar is a slide-over drawer toggled by the hamburger instead. */
  collapsed: boolean;
  /** Manual workspace order by id. Listed ids sort first in this order; ids
   *  absent from the list fall back to their activity order after them; ids no
   *  longer in state are ignored and pruned on the next reorder write. Excluded
   *  from the filter tint - a drag order is not a "filter". */
  workspaceOrder: string[];
  /** Manual chat order by thread id, across every workspace (ids are unique,
   *  and a drag only ever reorders within the list it happened in). Unlike
   *  `workspaceOrder` this places chats into the slots activity already gave
   *  them rather than floating them above everything unlisted — see
   *  `applyThreadOrder`, and why a new chat still arrives at the top. */
  threadOrder: string[];
  /** User-made chat groups inside workspaces. Like manual order, these are
   *  presentation preferences for this device rather than project metadata. */
  chatFolders: ChatFolder[];
  /** Thread id -> folder id. Missing means the chat stays at workspace root. */
  chatFolderAssignments: Record<string, string>;
}

export const SIDEBAR_WIDTH_DEFAULT = 292;
export const SIDEBAR_WIDTH_MIN = 240;
export const SIDEBAR_WIDTH_MAX = 460;

const LS_SIDEBAR_LAYOUT = "threadknot.sidebarLayout";

const DEFAULTS: SidebarLayout = {
  view: "list",
  bigNames: false,
  pinLocal: true,
  showTimes: true,
  showAgents: true,
  showHidden: false,
  showBosunThreads: false,
  width: SIDEBAR_WIDTH_DEFAULT,
  collapsed: false,
  workspaceOrder: [],
  threadOrder: [],
  chatFolders: [],
  chatFolderAssignments: {},
};

/** True when nothing is at its default: drives the filter button's tint.
 *  workspaceOrder is deliberately excluded - a drag order is not a "filter". */
export function isNonDefaultLayout(l: SidebarLayout): boolean {
  return (
    l.view !== DEFAULTS.view ||
    l.bigNames !== DEFAULTS.bigNames ||
    l.pinLocal !== DEFAULTS.pinLocal ||
    l.showTimes !== DEFAULTS.showTimes ||
    l.showAgents !== DEFAULTS.showAgents ||
    l.showHidden !== DEFAULTS.showHidden ||
    l.showBosunThreads !== DEFAULTS.showBosunThreads
  );
}

/** Turn any untrusted value (persisted JSON, a shared record from another
 *  machine) into a complete, valid layout; absent or malformed fields fall
 *  back to their defaults. */
export function sanitizeLayout(input: unknown): SidebarLayout {
  if (!input || typeof input !== "object" || Array.isArray(input)) return { ...DEFAULTS };
  const parsed = input as Partial<SidebarLayout>;
  {
    return {
      // Unknown values fall back to "list".
      view:
        parsed.view === "cards"
          ? "cards"
          : parsed.view === "compact"
            ? "compact"
            : "list",
      bigNames: parsed.bigNames === true,
      // pinLocal defaults to true, so only an explicit false turns it off.
      pinLocal: parsed.pinLocal !== false,
      // showTimes defaults to true, so only an explicit false turns it off.
      showTimes: parsed.showTimes !== false,
      // showAgents defaults to true, so only an explicit false turns it off.
      showAgents: parsed.showAgents !== false,
      showHidden: parsed.showHidden === true,
      showBosunThreads: parsed.showBosunThreads === true,
      width: clampWidth(
        typeof parsed.width === "number" ? parsed.width : SIDEBAR_WIDTH_DEFAULT,
      ),
      collapsed: parsed.collapsed === true,
      workspaceOrder: Array.isArray(parsed.workspaceOrder)
        ? parsed.workspaceOrder.filter((x): x is string => typeof x === "string")
        : [],
      threadOrder: Array.isArray(parsed.threadOrder)
        ? parsed.threadOrder.filter((x): x is string => typeof x === "string")
        : [],
      chatFolders: Array.isArray(parsed.chatFolders)
        ? parsed.chatFolders.filter(
            (folder): folder is ChatFolder =>
              !!folder &&
              typeof folder === "object" &&
              typeof (folder as ChatFolder).id === "string" &&
              typeof (folder as ChatFolder).workspaceId === "string" &&
              typeof (folder as ChatFolder).name === "string" &&
              (folder as ChatFolder).name.trim().length > 0,
          )
        : [],
      chatFolderAssignments:
        parsed.chatFolderAssignments &&
        typeof parsed.chatFolderAssignments === "object" &&
        !Array.isArray(parsed.chatFolderAssignments)
          ? Object.fromEntries(
              Object.entries(parsed.chatFolderAssignments).filter(
                (entry): entry is [string, string] =>
                  typeof entry[0] === "string" && typeof entry[1] === "string",
              ),
            )
          : {},
    };
  }
}

/** Read the persisted layout, tolerating missing/malformed JSON. */
function loadLayout(): SidebarLayout {
  try {
    const raw = localStorage.getItem(LS_SIDEBAR_LAYOUT);
    if (!raw) return { ...DEFAULTS };
    return sanitizeLayout(JSON.parse(raw));
  } catch {
    return { ...DEFAULTS };
  }
}

/* ---- Cross-machine sync ----
 * Opt-in per device. The synced subset rides one record on the server
 * (`layout.shared.*`), replicated to every paired machine, newest write wins.
 * Width and collapsed always stay local. */
export const SYNCED_KEYS = [
  "workspaceOrder",
  "threadOrder",
  "chatFolders",
  "chatFolderAssignments",
  "view",
  "bigNames",
  "pinLocal",
  "showTimes",
  "showAgents",
  "showHidden",
  "showBosunThreads",
] as const satisfies readonly (keyof SidebarLayout)[];

export type SyncedLayout = Pick<SidebarLayout, (typeof SYNCED_KEYS)[number]>;

export function pickSynced(l: SidebarLayout): SyncedLayout {
  const out: Record<string, unknown> = {};
  for (const k of SYNCED_KEYS) out[k] = l[k];
  return out as unknown as SyncedLayout;
}

/** Overlay a shared record's synced fields onto `local`. Only keys the record
 *  actually carries are taken (each validated through sanitizeLayout); width
 *  and collapsed are never touched. */
export function mergeSynced(local: SidebarLayout, shared: unknown): SidebarLayout {
  if (!shared || typeof shared !== "object" || Array.isArray(shared)) return local;
  const clean = sanitizeLayout(shared);
  const next: Record<string, unknown> = { ...local };
  for (const k of SYNCED_KEYS) {
    if (k in (shared as object)) next[k] = clean[k];
  }
  return next as unknown as SidebarLayout;
}

export function syncedEqual(a: SidebarLayout, b: SidebarLayout): boolean {
  return JSON.stringify(pickSynced(a)) === JSON.stringify(pickSynced(b));
}

const LS_SYNC = "threadknot.sidebarLayout.sync";
/** Window event App raises on `state.changed { scope: "sharedLayout" }`. */
export const SHARED_LAYOUT_EVENT = "threadknot:sharedLayout";

const syncListeners = new Set<() => void>();
let syncOn: boolean | null = null;

export function getSyncEnabled(): boolean {
  if (syncOn === null) {
    try {
      syncOn = localStorage.getItem(LS_SYNC) === "true";
    } catch {
      syncOn = false;
    }
  }
  return syncOn;
}

export function setSyncEnabled(on: boolean): void {
  if (getSyncEnabled() === on) return;
  syncOn = on;
  try {
    localStorage.setItem(LS_SYNC, String(on));
  } catch {
    // Persistence is a convenience only.
  }
  syncListeners.forEach((fn) => fn());
}

function subscribeSync(fn: () => void): () => void {
  syncListeners.add(fn);
  return () => {
    syncListeners.delete(fn);
  };
}

/** The per-device sync switch, shared by the sidebar menu and Settings. */
export function useSyncLayoutEnabled(): [boolean, (on: boolean) => void] {
  const on = useSyncExternalStore(subscribeSync, getSyncEnabled, () => false);
  return [on, setSyncEnabled];
}

export function clampWidth(w: number): number {
  if (!Number.isFinite(w)) return SIDEBAR_WIDTH_DEFAULT;
  return Math.min(SIDEBAR_WIDTH_MAX, Math.max(SIDEBAR_WIDTH_MIN, Math.round(w)));
}

/* ---- Search mode ----
 * While the conversation search is laid over the sidebar, it gets its OWN
 * width: results carry a reason and an excerpt, which want more room than a
 * chat list, and reading them should not leave the everyday sidebar wide.
 * Same drag handle, separate number, separate persistence. The ceiling is
 * relative to the window so a wide search still leaves the chat readable. */
export const SEARCH_WIDTH_DEFAULT = 400;
export const SEARCH_WIDTH_MIN = 240;
const LS_SEARCH_WIDTH = "threadknot.search.width";

export function searchWidthMax(): number {
  return Math.max(SEARCH_WIDTH_MIN, Math.round(window.innerWidth * 0.6));
}

export function clampSearchWidth(w: number): number {
  if (!Number.isFinite(w)) return SEARCH_WIDTH_DEFAULT;
  return Math.min(searchWidthMax(), Math.max(SEARCH_WIDTH_MIN, Math.round(w)));
}

export function loadSearchWidth(): number {
  const v = parseFloat(localStorage.getItem(LS_SEARCH_WIDTH) ?? "");
  return Number.isFinite(v) ? clampSearchWidth(v) : SEARCH_WIDTH_DEFAULT;
}

export function persistSearchWidth(w: number): void {
  try {
    localStorage.setItem(LS_SEARCH_WIDTH, String(clampSearchWidth(w)));
  } catch {
    // Persistence is a convenience only.
  }
}

export interface UseSidebarLayout {
  layout: SidebarLayout;
  /** Merge a patch into the layout and persist the whole object. */
  update: (patch: Partial<SidebarLayout>) => void;
  /** Set the width in state + CSS var WITHOUT persisting, for live drag. */
  setWidthLive: (width: number) => void;
  /** Set when sync was just turned on and a shared layout already exists: the
   *  caller shows the adopt-or-upload choice. */
  syncChoice: SharedLayout | null;
  resolveSyncChoice: (choice: "adopt" | "upload") => void;
}

const SYNC_DEBOUNCE_MS = 400;

/** Instantiated once in Sidebar and threaded down. Keeps the --sidebar-w CSS
 *  variable in lockstep with the width so every consumer of the var (e.g. the
 *  pop-out zone) follows resizes without reading our state. */
export function useSidebarLayout(): UseSidebarLayout {
  const { actions } = useStore();
  const actionsRef = useRef(actions);
  actionsRef.current = actions;
  const [layout, setLayout] = useState<SidebarLayout>(loadLayout);
  // Latest layout for the live-width path, which sets the var directly and
  // must not stomp other fields when it later persists.
  const ref = useRef(layout);
  ref.current = layout;
  const [syncOn] = useSyncLayoutEnabled();
  const syncRef = useRef(syncOn);
  syncRef.current = syncOn;
  const [syncChoice, setSyncChoice] = useState<SharedLayout | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastSeen = useRef<string>("");
  const firstRun = useRef(true);

  // Mirror the width onto the document so all var(--sidebar-w) users follow.
  // Runs on mount and on every width change.
  useEffect(() => {
    document.documentElement.style.setProperty("--sidebar-w", `${layout.width}px`);
  }, [layout.width]);

  const persist = useCallback((next: SidebarLayout) => {
    try {
      localStorage.setItem(LS_SIDEBAR_LAYOUT, JSON.stringify(next));
    } catch {
      // Persistence is a convenience only.
    }
  }, []);

  const upload = useCallback(() => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
    actionsRef.current
      .setSharedLayout(pickSynced(ref.current) as unknown as Record<string, unknown>)
      .then((rec) => {
        lastSeen.current = rec.updatedAt;
      })
      .catch(() => undefined);
  }, []);

  const scheduleUpload = useCallback(() => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(upload, SYNC_DEBOUNCE_MS);
  }, [upload]);

  const adopt = useCallback(
    (rec: SharedLayout) => {
      lastSeen.current = rec.updatedAt;
      const prev = ref.current;
      const next = mergeSynced(prev, rec.layout);
      if (syncedEqual(prev, next)) return;
      ref.current = next;
      persist(next);
      setLayout(next);
    },
    [persist],
  );

  // Pull the shared record. `fromToggle` offers the adopt-or-upload choice
  // when a record already exists; otherwise (boot, broadcast) the shared
  // record wins, or seeds from this machine when there is none yet. A pending
  // local edit (debounce running) is never overwritten by an incoming change.
  const pull = useCallback(
    async (fromToggle: boolean) => {
      try {
        const rec = await actionsRef.current.getSharedLayout();
        if (!syncRef.current) return;
        if (!rec) upload();
        else if (fromToggle) setSyncChoice(rec);
        else if (rec.updatedAt !== lastSeen.current && !timer.current) adopt(rec);
      } catch {
        // Offline or older server: keep the local layout.
      }
    },
    [adopt, upload],
  );

  // Sync switched on (or on at boot), and following remote changes. Only a
  // switch flipped during this session raises the adopt-or-upload choice.
  useEffect(() => {
    const fromToggle = !firstRun.current;
    firstRun.current = false;
    if (!syncOn) {
      setSyncChoice(null);
      if (timer.current) clearTimeout(timer.current);
      timer.current = null;
      return;
    }
    void pull(fromToggle);
    const onChanged = () => void pull(false);
    window.addEventListener(SHARED_LAYOUT_EVENT, onChanged);
    return () => window.removeEventListener(SHARED_LAYOUT_EVENT, onChanged);
  }, [syncOn, pull]);

  const resolveSyncChoice = useCallback(
    (choice: "adopt" | "upload") => {
      setSyncChoice((rec) => {
        if (rec && choice === "adopt") queueMicrotask(() => adopt(rec));
        return null;
      });
      if (choice === "upload") upload();
    },
    [adopt, upload],
  );

  const update = useCallback(
    (patch: Partial<SidebarLayout>) => {
      setLayout((prev) => {
        const next = { ...prev, ...patch };
        if (patch.width !== undefined) next.width = clampWidth(next.width);
        persist(next);
        return next;
      });
      if (syncRef.current && SYNCED_KEYS.some((k) => k in patch)) scheduleUpload();
    },
    [persist, scheduleUpload],
  );

  // Live drag: update state + var but skip localStorage on every pointer move;
  // the caller persists once on pointer-up via update({ width }).
  const setWidthLive = useCallback((width: number) => {
    const w = clampWidth(width);
    setLayout((prev) => (prev.width === w ? prev : { ...prev, width: w }));
  }, []);

  return { layout, update, setWidthLive, syncChoice, resolveSyncChoice };
}
