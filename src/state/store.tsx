import { createContext, useContext } from "react";
import type {
  Access,
  Agent,
  AgentEvent,
  AgentModel,
  AiPalette,
  ArtifactRecord,
  Bosun,
  BosunTask,
  InboxEntry,
  Wake,
  ArchiveHeader,
  CustomTheme,
  SharedLayout,
  DiscoveredPeer,
  HelloData,
  HermesAgentInfo,
  HermesAgentStatus,
  OutgoingAttachment,
  PeerInfo,
  PersistedEvent,
  Person,
  RemoteServerInfo,
  Project,
  ProviderUsage,
  ReviewerPersona,
  Schedule,
  SmartSearchResult,
  TermInfo,
  Thread,
  ThreadSettings,
  ThreadStatus,
  Workspace,
} from "../lib/protocol";
import { isQuickHomeProjectId, OWNER_PERSON_ID } from "../lib/protocol";
import type { ConnState } from "../lib/ws";
import { isAgentVisible, setHermesConfigured } from "../lib/agentVisibility";
import { replayEvents, applyEvent, type FeedItem } from "./feed";

export const LS_LAST_THREAD = "threadknot.lastThread";
export const LS_LAST_PROJECT = "threadknot.lastProject";
const LS_NEW_THREAD_SETTINGS = "threadknot.newThreadSettings";
export const LS_THREAD_ATTENTION = "threadknot.threadAttention";
const LS_VIEW_PERSON = "threadknot.viewPerson";
const NEW_THREAD_DEFAULTS_VERSION = 3;
const RETIRED_CLAUDE_OPUS_MODEL = "claude-opus-4-8";
const CURRENT_CLAUDE_OPUS_MODEL = "claude-opus-5-5";

/** Completion/read state belongs to this client, not the server: opening a
 * chat on one person's phone must not mark it read on everyone else's. */
export function loadThreadAttention(): Record<string, true> {
  try {
    if (typeof localStorage === "undefined") return {};
    const parsed: unknown = JSON.parse(localStorage.getItem(LS_THREAD_ATTENTION) ?? "{}");
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    return Object.fromEntries(
      Object.entries(parsed).filter(
        ([threadId, unread]) => threadId.length > 0 && unread === true,
      ),
    );
  } catch {
    return {};
  }
}

/** Whose chats this browser was last looking at. Per-client on purpose: it is
 *  a view, not a setting, and the shared box is exactly where two people on two
 *  browsers must not push each other's sidebar around. */
export function loadViewPerson(): string | null {
  try {
    if (typeof localStorage === "undefined") return null;
    return localStorage.getItem(LS_VIEW_PERSON) || null;
  } catch {
    return null;
  }
}

function saveViewPerson(personId: string | null): void {
  try {
    if (personId) localStorage.setItem(LS_VIEW_PERSON, personId);
    else localStorage.removeItem(LS_VIEW_PERSON);
  } catch {
    // A view preference is not worth failing a render over.
  }
}

/** One remote server's catalog, fetched live and never persisted. */
export interface ServerCatalog {
  serverId: string;
  machineId: string;
  workspaces: Workspace[];
  projects: Project[];
}

/** Every workspace the sidebar should render: this machine's own, plus the ones
 *  each remote server is showing us.
 *
 *  A local record wins on an id collision. Ids are uuids so this should never
 *  happen, but "should never" is not a reason to let a guest link shadow
 *  something of ours. */
export function allWorkspaces(state: AppState): Workspace[] {
  const catalogs = Object.values(state.serverCatalogs);
  if (catalogs.length === 0) return state.workspaces;
  const seen = new Set(state.workspaces.map((w) => w.id));
  return [
    ...state.workspaces,
    ...catalogs.flatMap((c) => c.workspaces).filter((w) => !seen.has(w.id)),
  ];
}

export function allProjects(state: AppState): Project[] {
  const catalogs = Object.values(state.serverCatalogs);
  if (catalogs.length === 0) return state.projects;
  const seen = new Set(state.projects.map((p) => p.id));
  return [
    ...state.projects,
    ...catalogs.flatMap((c) => c.projects).filter((p) => !seen.has(p.id)),
  ];
}

/** The remote server a workspace belongs to, or undefined for one of ours.
 *
 *  Derived from membership rather than stored on the record: a workspace whose
 *  roots live on a machine we hold a server link for is that server's, and
 *  nothing has to remember to set a flag. */
export function workspaceServer(
  state: AppState,
  workspace: Workspace,
): RemoteServerInfo | undefined {
  if (state.servers.length === 0) return undefined;
  return state.servers.find((s) =>
    s.machineId && workspace.members.some((m) => m.machineId === s.machineId),
  );
}

/** The server a project id belongs to, if any. */
export function projectServer(
  state: AppState,
  projectId: string | undefined,
): RemoteServerInfo | undefined {
  if (!projectId || state.servers.length === 0) return undefined;
  for (const catalog of Object.values(state.serverCatalogs)) {
    if (catalog.projects.some((p) => p.id === projectId)) {
      return state.servers.find((s) => s.id === catalog.serverId);
    }
  }
  return undefined;
}

/** Who a chat belongs to. An unstamped chat is the owner's — that is every
 *  chat written before people existed, and every chat on an install that only
 *  ever had one person. */
export function threadAuthor(thread: Thread): string {
  return thread.author ?? OWNER_PERSON_ID;
}

/** Whether the sidebar's current view should show this chat.
 *
 *  Takes the id rather than the whole store on purpose, like `threadSettled`:
 *  callers memoize on `state.viewPerson`, which changes when someone clicks a
 *  face, instead of on `state`, which changes on every streamed token. `null`
 *  means everyone's, which is what a single-person install always is. */
export function threadInView(viewPerson: string | null, thread: Thread): boolean {
  return viewPerson === null || threadAuthor(thread) === viewPerson;
}

/** The person record for an id, when there is one. A stamp whose record was
 *  deleted deliberately resolves to `undefined` rather than to the owner: the
 *  chat was somebody else's, and saying so is more honest than reassigning it. */
export function personById(state: AppState, personId: string): Person | undefined {
  return state.people.find((p) => p.id === personId);
}

/** Whether this install has any reason to show the people UI at all. */
export function hasSeveralPeople(state: AppState): boolean {
  return state.people.length > 1;
}

export function persistThreadAttention(attention: Record<string, true>): void {
  try {
    localStorage.setItem(LS_THREAD_ATTENTION, JSON.stringify(attention));
  } catch {
    // Read markers are a convenience; locked-down storage must not block chat.
  }
}

/** localStorage key for the last-open thread; solo windows get their own slot
 *  so they don't stomp the fleet window's restore state (localStorage is
 *  shared across all windows of the app). */
export function lastThreadKey(solo: string | null): string {
  return solo ? `${LS_LAST_THREAD}.${solo}` : LS_LAST_THREAD;
}

/** localStorage key for the last project destination — the fallback startup
 *  destination when the remembered chat is gone (or there never was one). */
export function lastProjectKey(solo: string | null): string {
  return solo ? `${LS_LAST_PROJECT}.${solo}` : LS_LAST_PROJECT;
}

/** The chat this client was last reading, plus the machine that owns it: a
 *  remote chat has to be reopened by route, and its owner's thread list may
 *  not have landed yet when startup navigates. */
export interface LastThread {
  threadId: string;
  machineId?: string;
  /** When it was opened (ISO), to compare against the last task page. Absent
   *  on entries written before the task page was restorable. */
  at?: string;
}

export function loadLastThread(solo: string | null): LastThread | null {
  try {
    const raw = localStorage.getItem(lastThreadKey(solo));
    if (!raw) return null;
    // Installs that predate the machineId stored a bare thread id.
    if (!raw.startsWith("{")) return { threadId: raw };
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return null;
    const { threadId, machineId, at } = parsed as Record<string, unknown>;
    if (typeof threadId !== "string" || !threadId) return null;
    return {
      threadId,
      ...(typeof machineId === "string" ? { machineId } : {}),
      ...(typeof at === "string" ? { at } : {}),
    };
  } catch {
    return null;
  }
}

export function rememberLastThread(
  solo: string | null,
  threadId: string,
  machineId?: string,
): void {
  try {
    localStorage.setItem(
      lastThreadKey(solo),
      JSON.stringify({
        threadId,
        ...(machineId ? { machineId } : {}),
        at: new Date().toISOString(),
      }),
    );
  } catch {
    // Navigation persistence is a convenience only.
  }
}

export function forgetLastThread(solo: string | null): void {
  try {
    localStorage.removeItem(lastThreadKey(solo));
  } catch {
    // ditto
  }
}

export const LS_LAST_TASK = "threadknot.lastTask";

/** localStorage key for the last task page shown, per window like
 *  `lastThreadKey`. Startup reopens it instead of the last thread when it
 *  was opened after that thread. */
export function lastTaskKey(solo: string | null): string {
  return solo ? `${LS_LAST_TASK}.${solo}` : LS_LAST_TASK;
}

export interface LastTask {
  taskId: string;
  at: string;
}

export function loadLastTask(solo: string | null): LastTask | null {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(lastTaskKey(solo)) ?? "null");
    if (!parsed || typeof parsed !== "object") return null;
    const { taskId, at } = parsed as Record<string, unknown>;
    if (typeof taskId !== "string" || !taskId || typeof at !== "string") return null;
    return { taskId, at };
  } catch {
    return null;
  }
}

export function rememberLastTask(solo: string | null, taskId: string): void {
  try {
    localStorage.setItem(
      lastTaskKey(solo),
      JSON.stringify({ taskId, at: new Date().toISOString() }),
    );
  } catch {
    // Navigation persistence is a convenience only.
  }
}

export function forgetLastTask(solo: string | null): void {
  try {
    localStorage.removeItem(lastTaskKey(solo));
  } catch {
    // ditto
  }
}

/** New-thread choices are project-scoped and shared by fleet/solo windows. */
function newThreadSettingsKey(projectId: string): string {
  return `${LS_NEW_THREAD_SETTINGS}.${projectId}`;
}

export type WorkspaceTab = "files" | "git" | "artifacts" | "browser" | "terminal";

export interface DraftThread {
  projectId: string;
  /** Machine the new thread will live on (== hello.machineId for local). */
  machineId: string;
  agent: Agent;
  settings: ThreadSettings;
}

/** In-app toast (chat finished / awaiting input); click focuses the thread. */
export interface Notice {
  id: number;
  threadId: string;
  title: string;
  body: string;
}

/** A follow-up held until the current turn becomes idle. */
export interface QueuedMessage {
  text: string;
  attachments?: OutgoingAttachment[];
}

export interface AppState {
  conn: ConnState;
  isTauri: boolean;
  /** Non-null → this window is dedicated to one project (dragged out of the
   *  sidebar); holds that project's id. */
  solo: string | null;
  /** Project row currently being dragged out of the sidebar (shows the
   *  "open in new window" drop zone). */
  dragProject: Project | null;
  /** HTTP base + token for token-gated requests (attachment thumbnails). */
  /** `token` is empty in remote mode, where authentication is a cookie; `csrf`
   *  is the double-submit half a cookie session must send with state changes. */
  http: { base: string; token: string; csrf?: string } | null;
  hello: HelloData | null;
  projects: Project[];
  /** Sidebar top-level containers (NOT the `workspace` tab map below —
   *  that's the per-project side-panel state, an unrelated concept). */
  workspaces: Workspace[];
  /** Paired peer machines with live presence (Settings → machines; later the
   *  machine picker + chips). */
  peers: PeerInfo[];
  /** Unpaired Threadknots discovered on the LAN via mDNS. */
  discovered: DiscoveredPeer[];
  /** Remote Threadknots we are a guest on. Empty on almost every install. */
  servers: RemoteServerInfo[];
  /** What each of those servers is showing us, keyed by server id.
   *
   *  Held APART from `workspaces`/`projects` rather than merged into them, and
   *  that separation is load-bearing rather than tidiness: `state.workspaces`
   *  mirrors what this machine's own store holds, which is what its peers
   *  receive on their next connect. Anything a guest link learns must never
   *  find its way in there, so it lives here and the two are merged only at
   *  read time by `allWorkspaces` / `allProjects`. */
  serverCatalogs: Record<string, ServerCatalog>;
  /** Everyone using this machine. Length 1 (the seeded owner) on the
   *  overwhelming majority of installs, and the whole people UI hides itself
   *  in that case — nothing about the sidebar changes until someone adds a
   *  second person. */
  people: Person[];
  /** Which of them THIS connection speaks for, from `hello`. */
  actingPerson: string;
  /** Whose chats the sidebar is showing. `null` means everyone's, which is
   *  also what a single-person install always is. */
  viewPerson: string | null;
  /** Registered Hermes gateways (avatars for sidebar rows + chat headers). */
  hermesAgents: HermesAgentInfo[];
  /** Live Online/Offline presence per registered Hermes gateway, keyed by
   *  agentId. Seeded from `hermes.agent.statuses` on connect and kept fresh by
   *  the `hermes.statuses` broadcast; an agent absent from the map has no
   *  known status yet. */
  hermesStatuses: Record<string, HermesAgentStatus>;
  /** User-crafted appearance themes, stored server-side. Seeded on connect and
   *  kept fresh by the `state.changed { scope: "themes" }` broadcast. */
  customThemes: CustomTheme[];
  /** False until the first `theme.list` round trip has populated
   *  `customThemes`. ThemeSync gates on this so a crafted theme's id is never
   *  treated as "deleted elsewhere" (and permanently cleared) merely because
   *  the records have not loaded yet on boot. */
  themesLoaded: boolean;
  /** Highest presence `revision` applied so far. The server's revision is
   *  per-process, so this resets to -1 on every (re)connect (see the "conn"
   *  reducer) before the reconnect re-requests the snapshot; a frame or
   *  snapshot with `revision <= hermesRevision` is stale and dropped. */
  hermesRevision: number;
  threads: Record<string, Thread[]>; // keyed by projectId
  collapsed: Record<string, boolean>; // projectId -> collapsed
  activeThreadId: string | null;
  draft: DraftThread | null;
  feed: FeedItem[];
  feedThreadId: string | null; // which thread the feed belongs to
  feedLoading: boolean;
  feedEvents: PersistedEvent[];
  feedBefore: number | null;
  feedOlderLoading: boolean;
  lastSeq: number;
  sidebarOpen: boolean;
  usage: ProviderUsage[];
  /** The live voice session, driving the Voice Parlay overlay. `open` is the
   *  overlay's visibility, `minimized` docks it to a corner so the rest of
   *  the app stays usable mid-conversation; the frame is the server's latest
   *  state broadcast. */
  voice: {
    open: boolean;
    minimized: boolean;
    frame: import("../lib/protocol").VoiceStateFrame | null;
  };
  notices: Notice[];
  /** Open workspace tab (Files / Browser / Terminal side panel) per project;
   *  a project absent from the map has its panel closed. */
  workspace: Record<string, WorkspaceTab>;
  schedules: Schedule[];
  /** Bosuns hosted by this machine (docs/BOSUN.md). */
  bosuns: Bosun[];
  /** Ledger tail across every bosun, newest first. */
  bosunLedger: Wake[];
  /** Every bosun's tasks, closed ones from the last 3 days included
   *  (docs/BOSUN.md §10). Null until `bosun.task.list` has answered, and
   *  forever on a server that predates tasks: the UI reads null as "show the
   *  thread-based Bosun view". */
  bosunTasks: BosunTask[] | null;
  /** Bumped by every `state.changed` for `bosunPlan`, so the Today page
   *  refetches the day it shows. */
  bosunPlanRev: number;
  /** The notification inbox (`inbox.list`). Null until loaded, and on a
   *  server that predates it. */
  inbox: { entries: InboxEntry[]; unread: number } | null;
  /** The task shown in the main pane instead of the thread. Cleared whenever
   *  a thread or draft is opened. */
  activeTaskId: string | null;
  /** Persisted terminal tabs, keyed by projectId (loaded on demand). */
  terminals: Record<string, TermInfo[]>;
  /** Produced artifacts per project (loaded on demand for the Artifacts tab). */
  artifacts: Record<string, ArtifactRecord[]>;
  /** Artifact id the Artifacts pane should open in its viewer (deep link from
   *  a chat artifact card); consumed and cleared by ArtifactsPane. */
  artifactFocus: string | null;
  /** File reference requested by a chat citation; consumed by FilesPane. */
  fileFocus: { projectId: string; path: string; requestId: number } | null;
  /** Discovered git repos per project (fleet summaries for the Git tab). */
  git: Record<string, import("../lib/protocol").GitRepoInfo[]>;
  /** Archived (exported + removed) sessions per machine, newest first within
   *  each machine. Keyed by the owning machineId; the local machine's own
   *  archives live under `hello.machineId`. Archives live on the machine whose
   *  archiveDir holds them, so a fleet view pulls each peer's list separately. */
  archives: Record<string, ArchiveHeader[]>;
  /** Whether a newer origin/master exists than this running build. Null until
   *  the first answer arrives. Drives the settings-gear pulse. */
  update: import("../lib/protocol").UpdateStatus | null;
  /** Thread ids with an unseen moment worth attention — a turn finished, an
   *  approval/question is pending, or a turn errored — while the thread was
   *  NOT the one on screen. Cleared when the thread is opened and persisted
   *  client-side so refreshes do not lose the unread marker. */
  attention: Record<string, true>;
  /** Local follow-ups waiting for each thread to become idle. */
  queuedMessages: Record<string, QueuedMessage[]>;
  /** Threads waiting to be handed back to a Hermes gateway, keyed by threadId
   *  with the gateway id as the value.
   *
   *  Sending into a dormant chat from the Hermes view means "your agent takes
   *  this again", but the server refuses an agent switch mid-turn — and that
   *  is exactly when the message is a queued follow-up rather than a new turn.
   *  So the swap is armed here and applied the moment the thread goes idle,
   *  which puts the gateway in place for the turn that follow-up will run.
   *
   *  Deliberately not persisted: an arm only has to outlive one running turn,
   *  and a reload in that window is indistinguishable from the user changing
   *  their mind. The chat stays greyed under its agent either way, so the
   *  hand-back is one message away rather than lost. */
  pendingHermes: Record<string, string>;
  /** False until the cold-start restore has had its turn — reopening the chat
   *  this client was last reading, or deciding there isn't one. The sidebar's
   *  "nothing is open, so open a draft in the first workspace" fallback waits
   *  on this; without the gate it wins the race on every load and the restore
   *  arrives to find a destination it never chose already on screen. */
  restored: boolean;
}

export const initialState: AppState = {
  conn: "connecting",
  isTauri: false,
  solo: null,
  dragProject: null,
  http: null,
  hello: null,
  projects: [],
  workspaces: [],
  peers: [],
  discovered: [],
  servers: [],
  serverCatalogs: {},
  people: [],
  actingPerson: OWNER_PERSON_ID,
  viewPerson: null,
  hermesAgents: [],
  hermesStatuses: {},
  hermesRevision: -1,
  customThemes: [],
  themesLoaded: false,
  threads: {},
  collapsed: {},
  activeThreadId: null,
  draft: null,
  feed: [],
  feedThreadId: null,
  feedLoading: false,
  feedEvents: [],
  feedBefore: null,
  feedOlderLoading: false,
  lastSeq: 0,
  sidebarOpen: false,
  usage: [],
  voice: { open: false, minimized: false, frame: null },
  notices: [],
  workspace: {},
  schedules: [],
  bosuns: [],
  bosunLedger: [],
  bosunTasks: null,
  bosunPlanRev: 0,
  inbox: null,
  activeTaskId: null,
  terminals: {},
  artifacts: {},
  artifactFocus: null,
  fileFocus: null,
  git: {},
  archives: {},
  update: null,
  attention: loadThreadAttention(),
  queuedMessages: {},
  pendingHermes: {},
  restored: false,
};

export type Action =
  | { type: "conn"; conn: ConnState }
  | { type: "isTauri"; value: boolean }
  | { type: "solo"; projectId: string | null }
  | { type: "dragProject"; project: Project | null }
  | { type: "http"; value: { base: string; token: string; csrf?: string } }
  | { type: "hello"; data: HelloData }
  | { type: "projects"; projects: Project[] }
  | { type: "workspaces"; workspaces: Workspace[] }
  | { type: "peers"; peers: PeerInfo[]; discovered: DiscoveredPeer[] }
  | { type: "people"; people: Person[]; acting: string }
  | { type: "servers"; servers: RemoteServerInfo[] }
  | { type: "serverCatalog"; catalog: ServerCatalog }
  | { type: "viewPerson"; personId: string | null }
  | { type: "armHermesSwap"; threadId: string; hermesAgentId: string }
  | { type: "clearHermesSwap"; threadId: string }
  | { type: "hermesAgents"; agents: HermesAgentInfo[] }
  | { type: "hermesStatuses"; revision: number; statuses: HermesAgentStatus[] }
  | { type: "customThemes"; themes: CustomTheme[] }
  | { type: "threads"; projectId: string; threads: Thread[] }
  | { type: "toggleProject"; projectId: string }
  | { type: "openThread"; threadId: string }
  | { type: "restored" }
  | { type: "openDraft"; draft: DraftThread }
  | { type: "closeActive" }
  | { type: "feedLoaded"; threadId: string; thread: Thread; events: PersistedEvent[]; nextBefore?: number | null }
  | { type: "feedOlderLoading"; threadId: string; loading: boolean }
  | { type: "feedOlderLoaded"; threadId: string; before: number; events: PersistedEvent[]; nextBefore?: number | null }
  | AgentEventAction
  | { type: "agentEvents"; events: AgentEventAction[] }
  | { type: "threadUpserted"; thread: Thread }
  | { type: "threadDeleted"; threadId: string; projectId: string }
  | { type: "projectDeleted"; projectId: string }
  | { type: "draftSettings"; agent: Agent; settings: ThreadSettings }
  | { type: "approvalPending"; approvalId: string }
  | { type: "questionAnswer"; requestId: string; answers: Record<string, string[]> }
  | { type: "questionPending"; requestId: string }
  | { type: "sidebar"; open: boolean }
  | { type: "usage"; usage: ProviderUsage[] }
  | { type: "voiceFrame"; frame: import("../lib/protocol").VoiceStateFrame }
  | { type: "voiceOpen"; open: boolean }
  | { type: "voiceMinimized"; minimized: boolean }
  | { type: "noticeAdd"; notice: Notice }
  | { type: "noticeDismiss"; id: number }
  | { type: "workspace"; projectId: string; tab: WorkspaceTab | null }
  | { type: "schedules"; schedules: Schedule[] }
  | { type: "bosuns"; bosuns: Bosun[] }
  | { type: "bosunLedger"; wakes: Wake[] }
  | { type: "bosunTasks"; tasks: BosunTask[] | null }
  | { type: "bosunPlanChanged" }
  | { type: "inbox"; inbox: { entries: InboxEntry[]; unread: number } | null }
  | { type: "bosunTaskUpserted"; task: BosunTask }
  | { type: "bosunTaskRemoved"; taskId: string }
  | { type: "openTask"; taskId: string | null }
  | { type: "terminals"; projectId: string; terminals: TermInfo[] }
  | { type: "artifacts"; projectId: string; artifacts: ArtifactRecord[] }
  | { type: "artifactFocus"; artifactId: string | null }
  | { type: "fileFocus"; projectId: string; path: string }
  | { type: "fileFocusClear"; requestId: number }
  | { type: "git"; projectId: string; repos: import("../lib/protocol").GitRepoInfo[] }
  | { type: "archives"; machineId: string; archives: ArchiveHeader[] }
  | { type: "update"; update: import("../lib/protocol").UpdateStatus | null }
  | { type: "attentionSync"; attention: Record<string, true> }
  | { type: "attentionClear"; threadId: string }
  | { type: "attentionClearMany"; threadIds: readonly string[] }
  | {
      type: "queueMessage";
      threadId: string;
      text: string;
      attachments?: OutgoingAttachment[];
      front?: boolean;
    }
  | { type: "clearQueuedMessage"; threadId: string; index?: number };

export interface AgentEventAction {
  type: "agentEvent";
  threadId: string;
  seq: number;
  timestamp: string;
  /** Producing lane, when the server attributed the event to one. */
  speaker?: string;
  event: AgentEvent;
}

function statusFromEvent(ev: AgentEvent): ThreadStatus | null {
  switch (ev.kind) {
    case "turn_started":
      return "running";
    case "approval_request":
    case "question_request":
      return "waiting_approval";
    case "approval_resolved":
    case "question_resolved":
      return "running";
    case "turn_completed":
    case "turn_aborted":
    case "error":
      return "idle";
    default:
      return null;
  }
}

function sortThreads(list: Thread[]): Thread[] {
  return [...list].sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1));
}

/** Events that make an off-screen thread worth flagging in the sidebar. */
function isAttentionEvent(ev: AgentEvent): boolean {
  return (
    ev.kind === "turn_completed" ||
    ev.kind === "approval_request" ||
    ev.kind === "question_request" ||
    ev.kind === "error"
  );
}

function patchThread(
  threads: Record<string, Thread[]>,
  threadId: string,
  patch: (t: Thread) => Thread,
): Record<string, Thread[]> {
  for (const pid of Object.keys(threads)) {
    const list = threads[pid];
    const idx = list.findIndex((t) => t.id === threadId);
    if (idx >= 0) {
      const next = list.slice();
      next[idx] = patch(list[idx]);
      return { ...threads, [pid]: sortThreads(next) };
    }
  }
  return threads;
}

export function findThread(state: AppState, threadId: string): Thread | null {
  for (const pid of Object.keys(state.threads)) {
    const hit = state.threads[pid].find((t) => t.id === threadId);
    if (hit) return hit;
  }
  return null;
}

/** The sidebar container a project belongs to. Migration wrapped each project
 *  1:1 reusing its id, so the project id is a sound fallback. */
export function workspaceIdForProject(
  state: AppState,
  projectId: string | undefined,
): string | undefined {
  if (!projectId) return undefined;
  const ws = allWorkspaces(state).find((w) =>
    w.members.some((m) => m.projectId === projectId),
  );
  return ws?.id ?? projectId;
}

/** Does a thread warrant a nudge? An unseen attention moment (finished turn,
 *  error) or a live pending gate. `waiting_approval` is included even when
 *  unwatched-and-unflagged so it re-badges from the persisted status after a
 *  reload. */
export function threadNeedsAttention(state: AppState, thread: Thread): boolean {
  return !!state.attention[thread.id] || thread.status === "waiting_approval";
}

/** The chats here wearing an unread marker this device can put out.
 *
 *  `waiting_approval` is deliberately excluded. That badge is a live gate with
 *  an agent blocked behind it, and the only thing that resolves it is
 *  answering. Clearing it would put the light out while the work stays stuck,
 *  which is the one failure a notification exists to prevent. So a workspace
 *  held up by a real question keeps pulsing, and this returns nothing. */
export function clearableAttention(
  state: AppState,
  threads: readonly Thread[],
): string[] {
  return threads.filter((t) => state.attention[t.id]).map((t) => t.id);
}

/** What a whole project is doing, for the sidebar's project-level indicator.
 *
 *  `attention` outranks `working` deliberately, and it is the same precedence
 *  the rows use: a chat that wants a human beats one that is merely busy. A
 *  project with both should pull you toward the one you can act on. */
export type ProjectActivity = "attention" | "working" | null;

export function projectActivity(
  state: AppState,
  threads: readonly Thread[],
): ProjectActivity {
  let working = false;
  for (const thread of threads) {
    if (threadNeedsAttention(state, thread)) return "attention";
    if (thread.status === "running") working = true;
  }
  return working ? "working" : null;
}

const DAY_MS = 24 * 60 * 60 * 1000;

/** Reconcile this device's unread markers against server-side settling.
 *
 *  Unread lives in localStorage (it is per-person), settling lives on the
 *  server (it is per-chat). Without this they contradict each other across
 *  devices: settle a finished chat on your phone and the desktop still holds
 *  its own `attention` flag, which outranks settled — so the shelf you just
 *  tidied on one device stays untidy on the other, forever, because only
 *  opening the chat clears the flag. Observing `settledAt` is that
 *  acknowledgement arriving. */
function dropAttentionForSettled(
  attention: Record<string, true>,
  threads: readonly Thread[],
): Record<string, true> {
  let next: Record<string, true> | null = null;
  for (const t of threads) {
    if (t.settledAt && attention[t.id]) {
      next ??= { ...attention };
      delete next[t.id];
    }
  }
  return next ?? attention;
}

/** The slice of app state `threadSettled` reads. Narrower than `AppState` on
 *  purpose: callers memoize on these two fields instead of the whole store,
 *  which changes identity on every streamed token. `AppState` satisfies it
 *  structurally, so passing `state` still works. */
export interface SettleContext {
  attention: Record<string, true>;
  activeThreadId: string | null;
}

/** Is this chat parked in the settled shelf? Five rules, in order:
 *
 *  0. The chat you are READING is never parked. Auto-settle would otherwise
 *     swallow the row the moment you opened it — opening clears the unread
 *     marker, and a quiet-but-unread chat is exactly the kind that is past
 *     the idle window — leaving you reading a chat the sidebar says
 *     doesn't exist.
 *  1. Work that needs a human is NEVER parked. A live turn, a pending
 *     approval/question, or an unread finish outranks any settle — including
 *     an explicit one. The server un-settles on real activity too, but the
 *     client can see the new status a beat before that broadcast lands, and
 *     a chat asking for you must never be hidden in the meantime.
 *  2. An explicit settle parks it, full stop.
 *  3. A starred chat never parks ITSELF. The star is the one control that says
 *     "this one is mine, leave it where I put it", so it has to outrank the
 *     idle clock — otherwise the chats you care most about are exactly the
 *     ones that quietly vanish while you are away from them for a week. It
 *     sits BELOW rule 2 on purpose: starring exempts a chat from auto-settle,
 *     it does not take the manual settle away from you — park a starred chat
 *     by hand and it stays parked until you pull it back. Starring is
 *     per-person (the server resolves `favorite` against the acting person's
 *     overlay), so one person's star never pins a shared chat open in someone
 *     else's sidebar.
 *  4. Otherwise it settles itself once it has been quiet for `autoSettleDays`
 *     (null disables that entirely). Pulling a chat back out of the shelf
 *     restarts that clock rather than pinning it, so reading an old chat
 *     buys it a fresh window instead of exempting it forever.
 *
 *  `now` is passed in so callers can quantize it and keep the result stable
 *  across renders instead of recomputing against a moving clock. */
export function threadSettled(
  ctx: SettleContext,
  thread: Thread,
  autoSettleDays: number | null,
  now: number,
): boolean {
  if (ctx.activeThreadId === thread.id) return false;
  if (thread.status === "running" || thread.status === "waiting_approval") return false;
  if (ctx.attention[thread.id]) return false;
  if (thread.settledAt) return true;
  if (thread.favorite) return false;
  if (autoSettleDays === null) return false;
  const lastActivity = Math.max(
    Date.parse(thread.updatedAt),
    thread.keptActiveAt ? Date.parse(thread.keptActiveAt) : Number.NEGATIVE_INFINITY,
  );
  // A malformed timestamp must never park a chat by accident.
  if (!Number.isFinite(lastActivity)) return false;
  return lastActivity < now - autoSettleDays * DAY_MS;
}

/** Hermes chats currently asking to be looked at, most recently active first.
 *  Drives both the fleet-view attention dot and which chat the agents button
 *  jumps to. */
export function hermesAttentionThreads(state: AppState): Thread[] {
  return Object.values(state.threads)
    .flat()
    .filter((t) => t.agent === "hermes" && threadNeedsAttention(state, t))
    .sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1));
}

/** The machineId to attach to a routed RPC: the owner's id when it is NOT
 *  this machine, undefined for local (so local calls stay byte-identical). */
export function remoteMachineId(
  state: AppState,
  machineId: string | undefined,
): string | undefined {
  if (!machineId) return undefined;
  const local = state.hello?.machineId;
  return local && machineId !== local ? machineId : undefined;
}

/** Which machine owns a project, resolved from workspace membership.
 *
 *  Reads the MERGED list: a root on a remote server has to resolve to that
 *  server's machine id, or every RPC about it would be attempted locally and
 *  fail with "unknown project". This is the one function that makes a guest
 *  link's chats routable at all. */
export function projectOwner(state: AppState, projectId: string): string | undefined {
  for (const w of allWorkspaces(state)) {
    const m = w.members.find((x) => x.projectId === projectId);
    if (m) return m.machineId;
  }
  return undefined;
}

/** Resolve a projectId to something the workspace panes can render: the
 *  local Project record, or — for a root on another machine — a project
 *  view synthesized from the workspace-member snapshot plus the owning
 *  machineId (all pane traffic then routes/streams through the peer). */
export function resolveProjectView(
  state: AppState,
  projectId: string | null | undefined,
): { project: Project; machineId?: string } | null {
  if (!projectId) return null;
  const local = state.projects.find((p) => p.id === projectId);
  if (local) return { project: local };
  // A server's project IS a real record — just one we were handed rather than
  // one we own — so prefer it over the membership snapshot.
  for (const catalog of Object.values(state.serverCatalogs)) {
    const owned = catalog.projects.find((p) => p.id === projectId);
    if (owned) {
      const machineId = remoteMachineId(state, catalog.machineId);
      if (machineId) return { project: owned, machineId };
    }
  }
  for (const w of allWorkspaces(state)) {
    const m = w.members.find((x) => x.projectId === projectId);
    if (m) {
      const machineId = remoteMachineId(state, m.machineId);
      if (!machineId) return null; // claims local but no record — deleted
      return {
        project: {
          id: m.projectId,
          name: m.name ?? "remote folder",
          path: m.path ?? "",
          createdAt: w.createdAt,
        },
        machineId,
      };
    }
  }
  return null;
}

export function reducer(state: AppState, action: Action): AppState {
  switch (action.type) {
    case "conn":
      // A (re)connect begins fresh presence revisioning: the server numbers
      // revisions per-process, so drop our high-water mark now, before the
      // reconnect re-requests the snapshot, so the new process's frames apply.
      if (action.conn === "connecting")
        return { ...state, conn: action.conn, hermesRevision: -1 };
      return { ...state, conn: action.conn };
    case "isTauri":
      return { ...state, isTauri: action.value };
    case "solo":
      return { ...state, solo: action.projectId };
    case "dragProject":
      return { ...state, dragProject: action.project };
    case "http":
      return { ...state, http: action.value };
    case "hello":
      // The hermes surfaces render only on machines whose registry has
      // gateways; the hello's hermes entry carries that fact (available is
      // computed from the registry, not a probe). Fed to the module gate here
      // because every hello, from every transport, lands in this reducer.
      setHermesConfigured(
        action.data.agents.some((a) => a.id === "hermes" && a.available),
      );
      return { ...state, hello: action.data };
    case "attentionSync":
      return { ...state, attention: action.attention };
    case "attentionClear": {
      // Parking a chat is an acknowledgement: it must not land in the shelf
      // still wearing an unread dot (which would immediately pull it back
      // out, since unread outranks settled).
      if (!state.attention[action.threadId]) return state;
      const attention = { ...state.attention };
      delete attention[action.threadId];
      return { ...state, attention };
    }
    case "attentionClearMany": {
      // "I've seen all of these" for a whole workspace at once. Reading every
      // chat one by one is the only other way to put a rail tile's light out,
      // and chats settle or sit in collapsed folders where they are a hunt to
      // find, so the light outlives the work that earned it.
      const stale = action.threadIds.filter((id) => state.attention[id]);
      if (stale.length === 0) return state;
      const attention = { ...state.attention };
      for (const id of stale) delete attention[id];
      return { ...state, attention };
    }
    case "queueMessage": {
      const current = state.queuedMessages[action.threadId] ?? [];
      const message: QueuedMessage = {
        text: action.text,
        ...(action.attachments && action.attachments.length > 0
          ? { attachments: action.attachments }
          : {}),
      };
      const next = action.front ? [message, ...current] : [...current, message];
      return {
        ...state,
        queuedMessages: {
          ...state.queuedMessages,
          [action.threadId]: next,
        },
      };
    }
    case "clearQueuedMessage": {
      const current = state.queuedMessages[action.threadId] ?? [];
      if (current.length === 0) return state;
      const next =
        action.index == null
          ? current.slice(1)
          : current.filter((_, index) => index !== action.index);
      const queuedMessages = { ...state.queuedMessages };
      if (next.length > 0) queuedMessages[action.threadId] = next;
      else delete queuedMessages[action.threadId];
      return { ...state, queuedMessages };
    }
    case "projects": {
      // Drop thread lists for removed projects.
      const keep = new Set(action.projects.map((p) => p.id));
      // `project.list` is this machine's roots ONLY. A workspace member living
      // on a peer is never in it, so pruning against that list alone deleted
      // every remote project's threads on each refresh — and this action fires
      // on any state.changed the client has no branch for, several times a
      // minute. For the ~50-150ms until refreshRemoteThreads() refilled them,
      // findThread() could not see the open remote thread, so WorkspacePanel
      // and the split collapsed: the file viewer was destroyed mid-read and
      // the workspace snapped back to the chat. Membership is what makes a
      // project ours to remember, not locality.
      for (const w of state.workspaces) for (const m of w.members) keep.add(m.projectId);
      // A remote server's roots are ours to REMEMBER but never ours to own:
      // they are absent from `project.list` by construction, so without this
      // every refresh would drop their chats and the open one would vanish
      // mid-read — the same collapse the peer-membership line above prevents.
      for (const c of Object.values(state.serverCatalogs))
        for (const p of c.projects) keep.add(p.id);
      const threads: Record<string, Thread[]> = {};
      for (const pid of Object.keys(state.threads)) {
        if (keep.has(pid) || isQuickHomeProjectId(pid)) threads[pid] = state.threads[pid];
      }
      return { ...state, projects: action.projects, threads };
    }
    case "workspaces":
      return { ...state, workspaces: action.workspaces };
    case "peers":
      return { ...state, peers: action.peers, discovered: action.discovered };
    case "servers": {
      // Drop catalogs for servers that are gone, so a removed record cannot
      // leave its workspaces on screen with nothing behind them.
      const live = new Set(action.servers.map((s) => s.id));
      const serverCatalogs = Object.fromEntries(
        Object.entries(state.serverCatalogs).filter(([id]) => live.has(id)),
      );
      return { ...state, servers: action.servers, serverCatalogs };
    }
    case "serverCatalog":
      return {
        ...state,
        serverCatalogs: {
          ...state.serverCatalogs,
          [action.catalog.serverId]: action.catalog,
        },
      };
    case "people": {
      // A view pinned to someone who has since been removed would filter the
      // sidebar down to nothing with no obvious way back, so it falls open.
      const known = new Set(action.people.map((p) => p.id));
      const viewPerson =
        state.viewPerson && known.has(state.viewPerson) ? state.viewPerson : null;
      return { ...state, people: action.people, actingPerson: action.acting, viewPerson };
    }
    case "viewPerson":
      saveViewPerson(action.personId);
      return { ...state, viewPerson: action.personId };
    case "hermesAgents":
      return { ...state, hermesAgents: action.agents };
    case "armHermesSwap":
      return {
        ...state,
        pendingHermes: {
          ...state.pendingHermes,
          [action.threadId]: action.hermesAgentId,
        },
      };
    case "clearHermesSwap": {
      if (!(action.threadId in state.pendingHermes)) return state;
      const pendingHermes = { ...state.pendingHermes };
      delete pendingHermes[action.threadId];
      return { ...state, pendingHermes };
    }
    case "customThemes":
      // The first list (even an empty one) marks the records as seeded, so
      // ThemeSync can distinguish "not loaded yet" from "genuinely deleted".
      return { ...state, customThemes: action.themes, themesLoaded: true };
    case "hermesStatuses":
      // Drop a stale frame/snapshot that lost a delivery race with a fresher
      // one (equal revision is identical content — a harmless no-op to skip).
      if (action.revision <= state.hermesRevision) return state;
      return {
        ...state,
        hermesRevision: action.revision,
        hermesStatuses: Object.fromEntries(action.statuses.map((s) => [s.agentId, s])),
      };
    case "threads":
      return {
        ...state,
        threads: { ...state.threads, [action.projectId]: sortThreads(action.threads) },
        attention: dropAttentionForSettled(state.attention, action.threads),
      };
    case "toggleProject":
      return {
        ...state,
        collapsed: {
          ...state.collapsed,
          [action.projectId]: !state.collapsed[action.projectId],
        },
      };
    case "openThread": {
      // Opening a thread clears its unseen-attention flag.
      let attention = state.attention;
      if (attention[action.threadId]) {
        attention = { ...attention };
        delete attention[action.threadId];
      }
      return {
        ...state,
        activeThreadId: action.threadId,
        activeTaskId: null,
        draft: null,
        feed: [],
        feedThreadId: null,
        feedLoading: true,
        feedEvents: [],
        feedBefore: null,
        feedOlderLoading: false,
        lastSeq: 0,
        sidebarOpen: false,
        attention,
      };
    }
    case "restored":
      return state.restored ? state : { ...state, restored: true };
    case "openDraft":
      return {
        ...state,
        activeThreadId: null,
        activeTaskId: null,
        draft: action.draft,
        feed: [],
        feedThreadId: null,
        feedEvents: [],
        feedBefore: null,
        feedOlderLoading: false,
        feedLoading: false,
        lastSeq: 0,
        sidebarOpen: false,
      };
    case "closeActive":
      return {
        ...state,
        activeThreadId: null,
        draft: null,
        feed: [],
        feedThreadId: null,
        feedEvents: [],
        feedBefore: null,
        feedOlderLoading: false,
        feedLoading: false,
        lastSeq: 0,
      };
    case "feedOlderLoading":
      return state.activeThreadId === action.threadId
        ? { ...state, feedOlderLoading: action.loading } : state;
    case "feedOlderLoaded": {
      if (state.activeThreadId !== action.threadId || state.feedBefore !== action.before) return state;
      const feedEvents = [...action.events, ...state.feedEvents];
      return { ...state, feedEvents, feed: replayEvents(feedEvents),
        feedBefore: action.nextBefore ?? null, feedOlderLoading: false };
    }
    case "feedLoaded": {
      if (state.activeThreadId !== action.threadId) return state;
      const snapshotSeq = action.events[action.events.length - 1]?.seq ?? -1;
      const arrived = state.feedEvents.filter(pe => pe.seq > snapshotSeq);
      // Reconnect refreshes the tail without discarding history already loaded.
      const firstSeq = action.events[0]?.seq;
      const keepOlder = state.feedThreadId === action.threadId && firstSeq !== undefined && firstSeq <= state.lastSeq + 1;
      const older = keepOlder ? state.feedEvents.filter(pe => pe.seq >= 0 && pe.seq < firstSeq) : [];
      const feedEvents = [...older, ...action.events, ...arrived];
      const feed = replayEvents(feedEvents);
      const lastSeq = Math.max(0, snapshotSeq, ...arrived.map(pe => pe.seq));
      const threads = patchThread(state.threads, action.threadId, () => action.thread);
      return { ...state, feed, feedEvents, feedBefore: older.length ? state.feedBefore : action.nextBefore ?? null,
        feedOlderLoading: false, feedThreadId: action.threadId, feedLoading: false, lastSeq, threads };
    }
    case "agentEvent": {
      const { threadId, seq, timestamp, speaker, event } = action;
      let next = state;

      const status = statusFromEvent(event);
      const streamDelta =
        event.kind === "assistant_delta" ||
        event.kind === "thinking_delta" ||
        event.kind === "tool_output_delta";
      // Output deltas do not change anything the sidebar needs to display.
      // Avoid rebuilding and resorting every project's thread list for each
      // token; boundary events still update status and updatedAt immediately.
      const threads = streamDelta
        ? state.threads
        : patchThread(state.threads, threadId, (t) => ({
            ...t,
            status: status ?? t.status,
            updatedAt: seq > 0 ? timestamp : t.updatedAt,
          }));
      if (threads !== state.threads) next = { ...next, threads };

      const viewing = state.feedThreadId === threadId && state.activeThreadId === threadId;
      if (state.feedLoading && state.activeThreadId === threadId && seq >= 0) {
        next = { ...next, feedEvents: [...next.feedEvents, { seq, ts: timestamp, speaker, event }] };
      }
      if (viewing) {
        // Drop persisted duplicates during replay races; deltas (seq -1) always apply.
        if (seq > 0 && seq <= state.lastSeq) return next;
        const feed = applyEvent(
          next === state ? state.feed : next.feed,
          event,
          timestamp,
          speaker,
        );
        next = {
          ...next,
          feed,
          feedEvents: [...state.feedEvents, { seq, ts: timestamp, speaker, event }],
          lastSeq: seq > 0 ? seq : next.lastSeq,
        };
      } else if (seq >= 0 && isAttentionEvent(event) && !state.attention[threadId]) {
        // A moment worth attention landed on a thread the user isn't watching.
        // (seq < 0 are optimistic local echoes, never a reason to self-badge.)
        next = { ...next, attention: { ...next.attention, [threadId]: true } };
      }
      return next;
    }
    case "agentEvents":
      // High-frequency stream deltas are reduced as one state transition. The
      // events stay ordered, but React only has to render the resulting state
      // once per animation frame instead of once per token.
      return action.events.reduce((current, event) => reducer(current, event), state);
    case "threadUpserted": {
      const t = action.thread;
      const list = state.threads[t.projectId] ?? [];
      const idx = list.findIndex((x) => x.id === t.id);
      const nextList = idx >= 0 ? list.map((x) => (x.id === t.id ? t : x)) : [...list, t];
      return {
        ...state,
        threads: { ...state.threads, [t.projectId]: sortThreads(nextList) },
        attention: dropAttentionForSettled(state.attention, [t]),
      };
    }
    case "threadDeleted": {
      const list = (state.threads[action.projectId] ?? []).filter(
        (t) => t.id !== action.threadId,
      );
      const cleared = state.activeThreadId === action.threadId;
      let attention = state.attention;
      if (attention[action.threadId]) {
        attention = { ...attention };
        delete attention[action.threadId];
      }
      const queuedMessages = { ...state.queuedMessages };
      delete queuedMessages[action.threadId];
      return {
        ...state,
        threads: { ...state.threads, [action.projectId]: list },
        activeThreadId: cleared ? null : state.activeThreadId,
        feed: cleared ? [] : state.feed,
        feedThreadId: cleared ? null : state.feedThreadId,
        feedLoading: cleared ? false : state.feedLoading,
        attention,
        queuedMessages,
      };
    }
    case "projectDeleted": {
      const projects = state.projects.filter((p) => p.id !== action.projectId);
      // Mirror the server: drop the membership, and the workspace itself
      // once no members remain.
      const workspaces = state.workspaces
        .map((w) => ({
          ...w,
          members: w.members.filter((m) => m.projectId !== action.projectId),
        }))
        .filter((w) => w.members.length > 0);
      const threads = { ...state.threads };
      const gone = threads[action.projectId] ?? [];
      delete threads[action.projectId];
      const terminals = { ...state.terminals };
      delete terminals[action.projectId];
      const artifacts = { ...state.artifacts };
      delete artifacts[action.projectId];
      const git = { ...state.git };
      delete git[action.projectId];
      const workspace = { ...state.workspace };
      delete workspace[action.projectId];
      const activeGone =
        (state.activeThreadId && gone.some((t) => t.id === state.activeThreadId)) ||
        state.draft?.projectId === action.projectId;
      // Drop attention flags for the project's now-gone threads.
      let attention = state.attention;
      if (gone.some((t) => attention[t.id])) {
        attention = { ...attention };
        for (const t of gone) delete attention[t.id];
      }
      return {
        ...state,
        projects,
        workspaces,
        threads,
        terminals,
        artifacts,
        git,
        workspace,
        activeThreadId: activeGone ? null : state.activeThreadId,
        draft: activeGone ? null : state.draft,
        feed: activeGone ? [] : state.feed,
        feedThreadId: activeGone ? null : state.feedThreadId,
        attention,
      };
    }
    case "draftSettings":
      if (!state.draft) return state;
      return {
        ...state,
        draft: { ...state.draft, agent: action.agent, settings: action.settings },
      };
    case "approvalPending": {
      const feed = state.feed.map((it) =>
        it.type === "approval" && it.approvalId === action.approvalId
          ? { ...it, pending: true }
          : it,
      );
      return { ...state, feed };
    }
    case "questionAnswer": {
      const feed = state.feed.map((it) =>
        it.type === "question" && it.requestId === action.requestId && !it.answered
          ? { ...it, answers: action.answers }
          : it,
      );
      return { ...state, feed };
    }
    case "questionPending": {
      // Optimistically collapse to the answered summary on submit.
      const feed = state.feed.map((it) =>
        it.type === "question" && it.requestId === action.requestId
          ? { ...it, pending: true, answered: true }
          : it,
      );
      return { ...state, feed };
    }
    case "sidebar":
      return { ...state, sidebarOpen: action.open };
    case "usage":
      return { ...state, usage: action.usage };
    case "voiceFrame": {
      // Frames race the socket; the server's revision orders them.
      const prev = state.voice.frame;
      if (prev && action.frame.revision <= prev.revision) return state;
      // A session ending (idle with no sessionId) closes the overlay.
      const ended = action.frame.state === "idle" && !action.frame.sessionId;
      return {
        ...state,
        voice: {
          open: state.voice.open && !ended,
          minimized: !ended && state.voice.minimized,
          frame: action.frame,
        },
      };
    }
    case "voiceOpen":
      // Explicitly opening always restores the full stage.
      return {
        ...state,
        voice: { ...state.voice, open: action.open, minimized: false },
      };
    case "voiceMinimized":
      return {
        ...state,
        voice: { ...state.voice, minimized: action.minimized },
      };
    case "noticeAdd":
      // Newest last; cap the stack so an unattended session can't flood it.
      return { ...state, notices: [...state.notices.slice(-3), action.notice] };
    case "noticeDismiss":
      return { ...state, notices: state.notices.filter((n) => n.id !== action.id) };
    case "workspace": {
      const workspace = { ...state.workspace };
      if (action.tab == null) delete workspace[action.projectId];
      else workspace[action.projectId] = action.tab;
      return { ...state, workspace };
    }
    case "schedules":
      return { ...state, schedules: action.schedules };
    case "bosuns":
      return { ...state, bosuns: action.bosuns };
    case "bosunLedger":
      return { ...state, bosunLedger: action.wakes };
    case "bosunTasks":
      return { ...state, bosunTasks: action.tasks };
    case "bosunPlanChanged":
      return { ...state, bosunPlanRev: state.bosunPlanRev + 1 };
    case "inbox":
      return { ...state, inbox: action.inbox };
    case "bosunTaskUpserted": {
      const list = state.bosunTasks ?? [];
      const i = list.findIndex((t) => t.id === action.task.id);
      const next = i < 0 ? [...list, action.task] : list.map((t, j) => (j === i ? action.task : t));
      return { ...state, bosunTasks: next };
    }
    case "bosunTaskRemoved":
      return {
        ...state,
        bosunTasks: state.bosunTasks ? state.bosunTasks.filter((t) => t.id !== action.taskId) : null,
        activeTaskId: state.activeTaskId === action.taskId ? null : state.activeTaskId,
      };
    case "openTask":
      return {
        ...state,
        activeTaskId: action.taskId,
        sidebarOpen: action.taskId ? false : state.sidebarOpen,
      };
    case "terminals":
      return {
        ...state,
        terminals: { ...state.terminals, [action.projectId]: action.terminals },
      };
    case "artifacts":
      return {
        ...state,
        artifacts: { ...state.artifacts, [action.projectId]: action.artifacts },
      };
    case "artifactFocus":
      return { ...state, artifactFocus: action.artifactId };
    case "fileFocus":
      return {
        ...state,
        fileFocus: {
          projectId: action.projectId,
          path: action.path,
          requestId: Date.now() + Math.random(),
        },
      };
    case "fileFocusClear":
      return state.fileFocus?.requestId === action.requestId
        ? { ...state, fileFocus: null }
        : state;
    case "git":
      return {
        ...state,
        git: { ...state.git, [action.projectId]: action.repos },
      };
    case "archives":
      return {
        ...state,
        archives: { ...state.archives, [action.machineId]: action.archives },
      };
    case "update":
      return { ...state, update: action.update };
    default:
      return state;
  }
}

// ---- context -------------------------------------------------------------

export interface ThreadknotActions {
  /** All four take the machine whose logins are being managed; omitted means
   *  this one. */
  listBrowserProfiles: (machineId?: string) => Promise<{
    profiles: import("../lib/protocol").BrowserProfileInfo[];
    keyPresent: boolean;
    requireKey: boolean;
  }>;
  createBrowserProfile: (
    name: string,
    origins: string[],
    machineId?: string,
  ) => Promise<import("../lib/protocol").BrowserProfileInfo>;
  updateBrowserProfile: (
    profileId: string,
    patch: { name?: string; origins?: string[] },
    machineId?: string,
  ) => Promise<import("../lib/protocol").BrowserProfileInfo>;
  deleteBrowserProfile: (profileId: string, machineId?: string) => Promise<void>;
  promoteBrowserLogin: (
    sessionKey: string,
    name: string,
    origins: string[],
    machineId?: string,
  ) => Promise<import("../lib/protocol").BrowserProfileInfo>;
  setBrowserLoginSecurity: (
    requireKey: boolean,
    machineId?: string,
  ) => Promise<{ requireKey: boolean }>;
  listMobileDevices: () => Promise<import("../lib/protocol").MobileDeviceInfo[]>;
  revokeMobileDevice: (deviceId: string) => Promise<void>;
  /** Replace a paired device's grants. Narrowing them also closes whatever
   *  sockets that device currently holds. */
  setMobileDeviceCapabilities: (
    deviceId: string,
    capabilities: import("../lib/protocol").DeviceCapability[],
  ) => Promise<import("../lib/protocol").MobileDeviceInfo>;
  /** Mint a one-time pairing code + QR for the phone to scan, bound to the
   *  grants the owner picked and to the address it should point at. */
  beginMobilePairing: (
    capabilities?: import("../lib/protocol").DeviceCapability[],
    target?: import("../lib/protocol").PairingTarget,
  ) => Promise<import("../lib/protocol").PairingQr>;
  /** The hosted relay connector for THIS machine. Master-only on the server. */
  getConnectorStatus: () => Promise<import("../lib/protocol").ConnectorStatus>;
  /** Register with the relay using a token copied from the console. The
   *  hostname comes back from the server; this machine never proposes one. */
  enrollConnector: (
    enrollmentToken: string,
    machineName?: string,
  ) => Promise<import("../lib/protocol").ConnectorStatus>;
  /** Ask the relay to open a connection request and start watching for the
   *  answer. Nothing sensitive is displayed: the owner opens a URL and presses
   *  Approve, and the connector notices by itself. */
  beginConnectorApproval: (
    machineName?: string,
  ) => Promise<import("../lib/protocol").ConnectorApproval>;
  /** Stop watching. The request stays valid server-side until it expires. */
  cancelConnectorApproval: () => Promise<import("../lib/protocol").ConnectorStatus>;
  setConnectorEnabled: (
    enabled: boolean,
  ) => Promise<import("../lib/protocol").ConnectorStatus>;
  /** Remote access for THIS machine. Master-only on the server. */
  getRemoteAccess: () => Promise<import("../lib/protocol").RemoteAccess>;
  setRemoteAccess: (patch: {
    enabled?: boolean;
    origin?: string | null;
  }) => Promise<import("../lib/protocol").RemoteAccess>;
  /** Kill outstanding pairing codes the moment the QR is dismissed. */
  cancelMobilePairing: () => Promise<void>;
  listHermesAgents: () => Promise<import("../lib/protocol").HermesAgentInfo[]>;
  /** Probes the gateway before storing; rejects with a readable error. */
  addHermesAgent: (
    baseUrl: string,
    apiKey: string,
    name?: string,
  ) => Promise<import("../lib/protocol").HermesAgentInfo>;
  removeHermesAgent: (agentId: string) => Promise<void>;
  setHermesAgentImage: (agentId: string, image?: string) => Promise<import("../lib/protocol").HermesAgentInfo>;
  /** Set/clear an agent's profile photo (null clears). */
  setHermesAgentAvatar: (
    agentId: string,
    image: string | null,
  ) => Promise<import("../lib/protocol").HermesAgentInfo>;
  /** Live tools/skills/MCP snapshot fetched from the remote gateway. */
  hermesAgentDetails: (
    agentId: string,
  ) => Promise<import("../lib/protocol").HermesAgentDetails>;
  listClaudexProfiles: () => Promise<import("../lib/protocol").ClaudexProfileInfo[]>;
  addClaudexProfile: (
    input: import("../lib/protocol").ClaudexProfileInput,
  ) => Promise<import("../lib/protocol").ClaudexProfileInfo>;
  /** Omitted fields keep their stored value — including `authToken`. */
  updateClaudexProfile: (
    profileId: string,
    input: import("../lib/protocol").ClaudexProfileInput,
  ) => Promise<import("../lib/protocol").ClaudexProfileInfo>;
  removeClaudexProfile: (profileId: string) => Promise<void>;
  setClaudexProfileAvatar: (
    profileId: string,
    image: string | null,
  ) => Promise<import("../lib/protocol").ClaudexProfileInfo>;
  /** Reachability check; starts the profile's sidecar if it has one. */
  testClaudexProfile: (profileId: string) => Promise<{
    sidecar: import("../lib/protocol").ClaudexSidecarState;
    baseUrl: string;
  }>;
  /** The shared sidebar layout record, or null when none exists yet. */
  getSharedLayout: () => Promise<SharedLayout | null>;
  /** Upload the synced subset of the sidebar layout (server stamps it). */
  setSharedLayout: (layout: Record<string, unknown>) => Promise<SharedLayout>;
  /** Reload the machine's custom themes into `state.customThemes`. */
  listThemes: () => Promise<CustomTheme[]>;
  /** Upsert a theme; the server stamps its timestamps and returns it. */
  saveTheme: (theme: CustomTheme) => Promise<CustomTheme>;
  removeTheme: (themeId: string) => Promise<void>;
  /** Ask the local Claude CLI to design a palette from a wallpaper data URL. */
  aiPalette: (imageDataUrl: string, hint?: string) => Promise<AiPalette>;
  refreshProjects: () => Promise<void>;
  /** Reload the sidebar's workspace containers into `state.workspaces`. */
  refreshWorkspaces: () => Promise<void>;
  renameWorkspace: (workspaceId: string, name: string) => Promise<void>;
  setWorkspaceFavorite(workspaceId: string, favorite: boolean): Promise<void>;
  /** Stash a workspace out of the sidebar, or bring it back. Nothing is
   *  deleted: its roots, chats and running agents are untouched. */
  setWorkspaceHidden(workspaceId: string, hidden: boolean): Promise<void>;
  setWorkspaceImage: (workspaceId: string, image?: string) => Promise<void>;
  /** Group supplied chat titles with a cheap ephemeral Codex run. */
  organizeChats: (
    workspaces: Array<{
      id: string;
      name: string;
      chats: Array<{ id: string; title: string }>;
    }>,
  ) => Promise<import("../lib/protocol").OrganizedChatFolder[]>;
  /** Reload paired peers + LAN-discovered machines into state. */
  refreshPeers: () => Promise<void>;
  /** Re-pull the people roster and which of them this connection is. */
  refreshPeople: () => Promise<void>;
  /** Re-pull the remote-server list and each one's catalog. */
  refreshServers: () => Promise<void>;
  refreshServerCatalog: (machineId: string) => Promise<void>;
  /** Become a guest on another Threadknot. `token` is a LAN-only convenience;
   *  over a relay a one-time pairing code is the only accepted proof. */
  addServer: (input: {
    origin: string;
    pairingCode?: string;
    token?: string;
  }) => Promise<void>;
  removeServer: (serverId: string) => Promise<void>;
  /** Point the sidebar at one person's chats, or at everyone's (`null`). */
  setViewPerson: (personId: string | null) => void;
  /** Master-only. Add someone who shares this machine. */
  createPerson: (name: string) => Promise<Person>;
  /** Master-only. Omitted field = unchanged, null = clear. */
  updatePerson: (
    personId: string,
    patch: { name?: string; avatar?: string | null; color?: string | null },
  ) => Promise<void>;
  /** Master-only. Their devices are handed back to the owner, and their chats
   *  keep the stamp. */
  deletePerson: (personId: string) => Promise<void>;
  /** Master-only. Give this person their own Claude login; resolves with the
   *  one-off command they run to sign in (null when handing it back). */
  setPersonClaudeLogin: (personId: string, isolated: boolean) => Promise<string | null>;
  /** Master-only. Which person a paired credential speaks for. */
  setDevicePerson: (deviceId: string, personId: string | null) => Promise<void>;
  /** Attach a folder on `machineId` as a new root of the workspace; resolves
   *  with the (created or reused) project on that machine. */
  attachRoot: (workspaceId: string, machineId: string, path: string) => Promise<Project>;
  /** Detach a root (the founding root can't be detached). */
  detachRoot: (workspaceId: string, machineId: string, projectId: string) => Promise<void>;
  /** Pair with another Threadknot: URL (may embed ?token=…) + optional token. */
  addPeer: (url: string, token?: string) => Promise<void>;
  removePeer: (machineId: string) => Promise<void>;
  /** Rename THIS machine (the name peers see); refreshes hello. */
  renameDevice: (name: string) => Promise<void>;
  /** Set THIS machine's avatar/color (omitted field = unchanged, null = clear). */
  setDeviceAppearance: (patch: { image?: string | null; color?: string | null }) => Promise<void>;
  /** Local override for how a PEER looks on this machine (this machine only). */
  setPeerAppearance: (
    machineId: string,
    patch: { image?: string | null; color?: string | null },
  ) => Promise<void>;
  /** Edit a PEER's REAL profile everywhere via a routed mesh command: name via
   *  device.rename and/or avatar/color via device.setAppearance, both carrying
   *  the target machineId so they run on (and gossip from) that machine. */
  setPeerProfile: (
    machineId: string,
    patch: { name?: string; image?: string | null; color?: string | null },
  ) => Promise<void>;
  refreshThreads: (projectId: string, machineId?: string) => Promise<void>;
  /** Re-pull remote workspace members' threads (e.g. after a peer reconnects). */
  refreshRemoteThreads: () => Promise<void>;
  /** Open a thread normally, or refresh its transcript in place while keeping
   *  mounted chat UI (scroll position, open HUD/popovers) intact. Resolves
   *  false when the thread is gone and nothing was put on screen. */
  selectThread: (
    threadId: string,
    options?: { preserveFeed?: boolean },
  ) => Promise<boolean>;
  /** Reopen a remembered chat at startup, routed by the machineId stored
   *  alongside it: its owner's thread list may not have arrived yet, so the
   *  route cannot be resolved from state the way `selectThread` does. */
  restoreThread: (threadId: string, machineId?: string) => Promise<boolean>;
  /** Full text of a historical tool call whose replay copy was elided. */
  loadOlderEvents: (threadId: string) => Promise<void>;
  toolDetail: (threadId: string, callId: string) => Promise<string | null>;
  toolOutput: (threadId: string, callId: string) => Promise<string | null>;
  openDraft: (projectId: string, machineId?: string) => void;
  /** Start a folderless chat in an isolated scratch directory on a machine. */
  openQuickDraft: (machineId?: string) => void;
  /** Start a chat with one Hermes gateway: a draft in the hidden Hermes home
   *  project, locked to agent "hermes" with `model` = the registry agent id. */
  openHermesDraft: (hermesAgentId: string) => void;
  send: (text: string, attachments?: import("../lib/protocol").OutgoingAttachment[]) => Promise<void>;
  /** Start a turn on a specific existing thread, regardless of which chat is open. */
  sendToThread: (
    threadId: string,
    text: string,
    attachments?: import("../lib/protocol").OutgoingAttachment[],
  ) => Promise<void>;
  /** Inject or queue extra context without interrupting the running work. */
  steer: (text: string) => Promise<void>;
  interrupt: () => Promise<void>;
  respondApproval: (approvalId: string, optionId: string) => Promise<void>;
  setQuestionAnswers: (requestId: string, answers: Record<string, string[]>) => void;
  respondQuestion: (requestId: string, answers: Record<string, string[]>) => Promise<void>;
  setSettings: (settings: ThreadSettings) => Promise<void>;
  setDraftAgent: (agent: Agent) => void;
  /** Mid-thread provider switch: next turn runs on `agent`, context carried
   *  over. Defaults to the open chat; pass `threadId` to switch another one.
   *  Resolves to whether the thread ended up on `agent`. */
  setThreadAgent: (agent: Agent, threadId?: string) => Promise<boolean>;
  /** Hand a chat back to the Hermes agent it is bound to, for its next turn —
   *  what sending into a dormant chat from the Hermes view means. Immediate
   *  when the chat is idle, armed for the turn boundary when it is busy (the
   *  server refuses a mid-turn switch). False if the chat has no gateway. */
  handToHermes: (threadId: string) => Promise<boolean>;
  /** Perform any armed Hermes hand-backs whose thread has gone idle. Driven
   *  off thread-status changes; a no-op when nothing is armed. */
  applyArmedHermesSwaps: () => void;
  /** Throw an adversarial reviewer at the active thread for one turn
   *  (Parley). The reviewer reads the real transcript via the handoff seed and
   *  yields the floor back to the builder when it's done. `settings.access`
   *  omitted means read-only. */
  reviewThread: (
    agent: Agent,
    settings: { model?: string; effort?: string; access?: Access },
    instructions?: string,
  ) => Promise<void>;
  /** Start a structured multi-agent debate (Parley): reviewers argue with the
   *  builder's work in rounds until they converge — then, with `execute`, the
   *  builder implements what was agreed. */
  startParley: (
    reviewers: {
      agent: Agent;
      model?: string;
      effort?: string;
      access?: Access;
      name?: string;
      personaId?: string;
      personality?: string;
    }[],
    opts: { rounds?: number; execute?: boolean; instructions?: string },
  ) => Promise<void>;
  /** Create/update a named reviewer persona (personas ride hello). */
  savePersona: (persona: ReviewerPersona) => Promise<void>;
  deletePersona: (personaId: string) => Promise<void>;
  /** The Library — installed skills, installed MCP servers, and the shipped
   *  catalog — for one machine (omitted = this one). */
  listLibrary: (
    machineId?: string,
  ) => Promise<import("../lib/protocol").LibraryData>;
  installSkill: (
    payload: {
      agents: import("../lib/protocol").SkillTarget[];
      catalogId?: string;
      source?: string;
      name?: string;
    },
    machineId?: string,
  ) => Promise<import("../lib/protocol").InstalledSkill>;
  /** Spread an already-installed skill into other agents' directories. */
  copySkill: (
    skillId: string,
    agents: import("../lib/protocol").SkillTarget[],
    machineId?: string,
  ) => Promise<void>;
  removeSkill: (
    skillId: string,
    agents: import("../lib/protocol").SkillTarget[],
    machineId?: string,
  ) => Promise<void>;
  saveMcpServer: (
    server: import("../lib/protocol").McpServerInfo,
    machineId?: string,
  ) => Promise<import("../lib/protocol").McpServerInfo>;
  installMcpServer: (
    payload: { catalogId: string; inputs?: Record<string, string>; name?: string },
    machineId?: string,
  ) => Promise<import("../lib/protocol").McpServerInfo>;
  deleteMcpServer: (serverId: string, machineId?: string) => Promise<void>;
  /** Create a workspace from a folder — on this machine, or on a peer when
   *  `machineId` is given (the folder is browsed/created there via fs.*). */
  addProject: (path: string, machineId?: string) => Promise<void>;
  deleteProject: (projectId: string) => Promise<void>;
  deleteThread: (threadId: string, projectId: string) => Promise<void>;
  renameThread: (threadId: string, title: string) => Promise<void>;
  /** Park a chat in the settled shelf, or pull it back out. Server-backed,
   *  so the shelf looks the same on every device. */
  setThreadSettled: (threadId: string, settled: boolean) => Promise<void>;
  setThreadFavorite(threadId: string, favorite: boolean): Promise<void>;
  /** One-shot log preview for the sidebar hover card. Routes to the owning
   *  machine automatically (like the other thread.* calls); never mutates
   *  store state - the caller caches the result itself. */
  threadPreview: (
    threadId: string,
  ) => Promise<import("../lib/protocol").ThreadPreview>;
  /** Search persisted transcript content across the supplied threads. Requests
   *  are grouped and routed to each thread's owning machine. */
  searchThreads: (query: string, threadIds: string[]) => Promise<string[]>;
  indexedSearchThreads: (query: string, threadIds: string[]) => Promise<import("../lib/protocol").IndexedSearchResponse>;
  /** AI-ranked content search (`thread.smartSearch`): describe the chat you
   *  remember and get back matching threads with a reason each, merged across
   *  every owning machine. `rankedByModel` is false when every machine fell
   *  back to keyword hits. Rejects only when no machine could search at all. */
  smartSearchThreads: (
    query: string,
    threadIds: string[],
    model: string,
  ) => Promise<{ results: SmartSearchResult[]; rankedByModel: boolean }>;
  listDir: (
    path?: string,
    machineId?: string,
  ) => Promise<import("../lib/protocol").ListDirData>;
  /** Create a folder on the target machine; resolves to its canonical path. */
  mkdir: (path: string, machineId?: string) => Promise<{ path: string }>;
  refreshUsage: () => Promise<void>;
  /** The build's embedded update notes + git changelog, newest first
   *  (app.changelog). `notes` are client-facing; `entries` are internal. */
  fetchChangelog: () => Promise<{
    entries: import("../lib/protocol").ChangelogEntry[];
    notes: import("../lib/protocol").ReleaseNote[];
  }>;
  fsTree: (
    projectId: string,
    machineId?: string,
  ) => Promise<import("../lib/protocol").FileTreeData>;
  fsRead: (
    projectId: string,
    path: string,
    machineId?: string,
  ) => Promise<import("../lib/protocol").FileReadData>;
  /** Load a project's produced artifacts into `state.artifacts[projectId]`. */
  listArtifacts: (projectId: string) => Promise<ArtifactRecord[]>;
  /** Delete Threadknot's record and durable snapshot, leaving the project file intact. */
  deleteArtifact: (artifactId: string) => Promise<void>;
  scanPorts: () => Promise<{ ports: import("../lib/protocol").PortInfo[] }>;
  getDictationSettings: () => Promise<import("../lib/protocol").DictationSettings>;
  saveDictationSettings: (
    input: import("../lib/protocol").DictationSettingsInput,
  ) => Promise<import("../lib/protocol").DictationSettings>;
  /** Start recording this machine's mic; resolves to the id the other two take. */
  startDictation: () => Promise<string>;
  /** Stop and transcribe. Empty string means the clip held no speech. */
  stopDictation: (recordingId: string) => Promise<string>;
  /** Stop a dictation whose words were arriving live. `segments` carries the
   *  same text by sentence so frames that had not landed yet can be applied. */
  stopDictationLive: (recordingId: string) => Promise<{ text: string; segments?: string[] }>;
  /** Drop the clip without transcribing it. */
  cancelDictation: (recordingId: string) => Promise<void>;
  /** Transcribe a clip this client recorded itself (base64). Empty = nothing said. */
  transcribeClip: (audio: string, mime: string) => Promise<string>;
  getVoiceSettings: () => Promise<import("../lib/protocol").VoiceOutputSettings>;
  saveVoiceSettings: (
    input: import("../lib/protocol").VoiceOutputSettingsInput,
  ) => Promise<import("../lib/protocol").VoiceOutputSettings>;
  /** Validate the saved ElevenLabs key. `scoped` = works but can't read the
   *  subscription (a restricted key), so there is no usage to show. */
  testVoice: () => Promise<{
    subscription?: import("../lib/protocol").VoiceSubscription;
    scoped?: boolean;
  }>;
  listVoiceModels: () => Promise<import("../lib/protocol").VoiceTtsModel[]>;
  searchVoices: (query: {
    search?: string;
    category?: string;
    pageToken?: string;
  }) => Promise<{
    voices: import("../lib/protocol").VoiceSummary[];
    nextPageToken?: string;
  }>;
  /** ElevenLabs' own voice-settings defaults, for the reset button. */
  getVoiceDefaults: () => Promise<import("../lib/protocol").VoiceTuning>;
  /** Threadknot's own TTS consumption aggregates (estimates). */
  getVoiceLocalUsage: () => Promise<
    import("../lib/protocol").RequestMap["voice.usage.get"]["data"]
  >;
  /** Play a voice sample through the serving machine's speakers. */
  previewVoice: (voiceId?: string, previewUrl?: string) => Promise<void>;
  stopVoicePreview: () => Promise<void>;
  /** Open the conversation loop on a thread; resolves to the session id. */
  startVoiceSession: (threadId: string) => Promise<string>;
  stopVoiceSession: (sessionId: string) => Promise<void>;
  setVoiceMuted: (sessionId: string, muted: boolean) => Promise<void>;
  /** Stop playback now and interrupt the agent turn (the barge-in path). */
  interruptVoice: (sessionId: string) => Promise<void>;
  /** Rescan the project folder for repos; loads `state.git[projectId]`. */
  refreshGitRepos: (projectId: string) => Promise<import("../lib/protocol").GitRepoInfo[]>;
  gitStatus: (repoId: string) => Promise<import("../lib/protocol").GitStatusData>;
  gitDiff: (
    repoId: string,
    path: string,
    scope: import("../lib/protocol").GitDiffScope,
  ) => Promise<import("../lib/protocol").GitDiffData>;
  /** Mutations resolve with the repo's fresh status (server also broadcasts). */
  gitStage: (repoId: string, paths: string[]) => Promise<import("../lib/protocol").GitStatusData>;
  gitUnstage: (repoId: string, paths: string[]) => Promise<import("../lib/protocol").GitStatusData>;
  gitDiscard: (repoId: string, paths: string[]) => Promise<import("../lib/protocol").GitStatusData>;
  gitCommit: (
    repoId: string,
    message: string,
  ) => Promise<import("../lib/protocol").GitStatusData & { hash: string; subject: string }>;
  gitBranches: (repoId: string) => Promise<import("../lib/protocol").GitBranchesData>;
  gitCheckout: (
    repoId: string,
    branch: string,
    create?: boolean,
  ) => Promise<import("../lib/protocol").GitStatusData>;
  /** One page of history (all refs unless `branch`); see RequestMap["git.log"]. */
  gitLog: (
    repoId: string,
    opts?: Omit<import("../lib/protocol").RequestMap["git.log"]["payload"], "repoId" | "machineId">,
  ) => Promise<import("../lib/protocol").GitLogData>;
  /** One commit in full: message, refs and the files it touched. */
  gitShow: (repoId: string, hash: string) => Promise<import("../lib/protocol").GitCommitDetails>;
  /** A file's patch within one commit (against its first parent). */
  gitCommitDiff: (
    repoId: string,
    hash: string,
    path: string,
    origPath?: string,
  ) => Promise<import("../lib/protocol").GitDiffData>;
  gitPush: (repoId: string) => Promise<import("../lib/protocol").GitStatusData & { output: string }>;
  gitPull: (repoId: string) => Promise<import("../lib/protocol").GitStatusData & { output: string }>;
  /** Commit several repos in one action; `link` stamps a shared Threadknot-Change trailer. */
  gitCommitMany: (
    payload: import("../lib/protocol").RequestMap["git.commitMany"]["payload"],
  ) => Promise<{ results: import("../lib/protocol").GitOpResult[]; changeId?: string | null }>;
  /** Create-or-switch the same branch across several repos. */
  gitCheckoutMany: (
    projectId: string,
    repoIds: string[],
    branch: string,
  ) => Promise<{ results: import("../lib/protocol").GitOpResult[] }>;
  /** Open a PR for the repo's current branch via the gh CLI. */
  gitPr: (
    repoId: string,
    title?: string,
    body?: string,
  ) => Promise<{ url?: string | null; output: string }>;
  /** Load this project's terminal tabs into `state.terminals[projectId]`. */
  refreshTerminals: (projectId: string) => Promise<void>;
  /** Create a new terminal tab; resolves with its record. */
  createTerminal: (projectId: string, name?: string) => Promise<import("../lib/protocol").TermInfo>;
  renameTerminal: (termId: string, name: string) => Promise<void>;
  /** Permanently delete a terminal tab (kills its shell + saved history). */
  deleteTerminal: (termId: string) => Promise<void>;
  refreshSchedules: () => Promise<void>;
  createSchedule: (
    payload: import("../lib/protocol").RequestMap["schedule.create"]["payload"],
  ) => Promise<Schedule>;
  updateSchedule: (
    payload: import("../lib/protocol").RequestMap["schedule.update"]["payload"],
  ) => Promise<Schedule>;
  deleteSchedule: (scheduleId: string) => Promise<void>;
  /** Fires the schedule immediately; resolves with the new thread's id. */
  runSchedule: (scheduleId: string) => Promise<string>;
  refreshBosuns: () => Promise<void>;
  createBosun: (
    payload: import("../lib/protocol").RequestMap["bosun.create"]["payload"],
  ) => Promise<Bosun>;
  updateBosun: (
    payload: import("../lib/protocol").RequestMap["bosun.update"]["payload"],
  ) => Promise<Bosun>;
  deleteBosun: (bosunId: string) => Promise<void>;
  /** Run every enabled lookout now, then wake. */
  runBosun: (
    bosunId: string,
  ) => Promise<import("../lib/protocol").RequestMap["bosun.run"]["data"]>;
  /** Run one lookout once; nothing is enqueued and the watermark stays put. */
  testLookout: (
    bosunId: string,
    lookout: import("../lib/protocol").Lookout,
  ) => Promise<import("../lib/protocol").RequestMap["bosun.lookout.test"]["data"]>;
  /** Load the ledger tail into `state.bosunLedger` (all bosuns). */
  loadBosunLedger: (limit?: number) => Promise<Wake[]>;
  bosunWebhookUrl: (bosunId: string, lookoutId: string) => Promise<string>;
  /** Load every task into `state.bosunTasks` (closed ones from the last 3
   *  days included). Rejects on a server without `bosun.task.*`, leaving the
   *  state null. */
  refreshBosunTasks: () => Promise<BosunTask[]>;
  /** Load the notification inbox into `state.inbox`. */
  refreshInbox: () => Promise<void>;
  /** Mark inbox entries read: by id, every entry of a thread, or all. */
  markInboxRead: (
    payload: import("../lib/protocol").RequestMap["inbox.markRead"]["payload"],
  ) => Promise<void>;
  /** Resolves with the task, plus `orbitClose` when the update closed a
   *  to-do linked to an Orbit ticket (docs/BOSUN.md §10.8). */
  updateTask: (
    payload: import("../lib/protocol").RequestMap["bosun.task.update"]["payload"],
  ) => Promise<import("../lib/protocol").RequestMap["bosun.task.update"]["data"]>;
  /** Open or continue the task's thread, then navigate to it. Resolves with
   *  the thread id. */
  workTask: (taskId: string, instruction?: string) => Promise<string>;
  createTask: (
    payload: import("../lib/protocol").RequestMap["bosun.task.create"]["payload"],
  ) => Promise<BosunTask>;
  deleteTask: (taskId: string) => Promise<void>;
  /** Close a to-do's Orbit ticket whatever its origin (the confirm for a
   *  client ticket that `updateTask` held back). */
  closeTaskInOrbit: (
    taskId: string,
  ) => Promise<import("../lib/protocol").OrbitCloseOutcome>;
  /** The day plan for `date` (local YYYY-MM-DD; default today). */
  getPlan: (
    date?: string,
  ) => Promise<import("../lib/protocol").RequestMap["bosun.plan.get"]["data"]>;
  /** Replace a day's plan whole; resolves with what the server kept. */
  setPlan: (
    date: string,
    blocks: import("../lib/protocol").PlanBlock[],
  ) => Promise<import("../lib/protocol").DayPlan>;
  /** "Plan my day": open the Bosun thread that drafts the plan. */
  draftPlan: (
    date: string,
    instruction?: string,
  ) => Promise<import("../lib/protocol").RequestMap["bosun.plan.draft"]["data"]>;
  /** Show a task in the main pane (null closes it, back to the thread). */
  openTask: (taskId: string | null) => void;
  /** The tail of any thread (not necessarily the open one), routed to its
   *  owner; the task page reads its latest message and pending question. */
  threadTail: (
    threadId: string,
    limit?: number,
  ) => Promise<import("../lib/protocol").RequestMap["thread.get"]["data"]>;
  /** `question.respond` for a thread that need not be the active one (the
   *  task page answers its thread's question in place). */
  answerThreadQuestion: (
    threadId: string,
    requestId: string,
    answers: Record<string, string[]>,
  ) => Promise<void>;
  /** Export a thread to the archive dir and remove it from the live list. */
  archiveThread: (threadId: string, projectId: string) => Promise<void>;
  /** Reload one machine's archive list into `state.archives[machineId]`.
   *  Omit `machineId` (or pass the local id) for this machine; a remote id
   *  routes `archive.list` to that peer. */
  refreshArchives: (machineId?: string) => Promise<void>;
  /** Recreate an archived thread as a live thread on its owning machine, then
   *  navigate to it. `machineId` routes the restore to the owner (omit for
   *  local). */
  restoreArchive: (archiveId: string, machineId?: string) => Promise<void>;
  /** Permanently delete an archived session on its owning machine. `machineId`
   *  routes the delete to the owner (omit for local). */
  deleteArchive: (archiveId: string, machineId?: string) => Promise<void>;
  /** Current on-disk archive storage directory. */
  getArchiveDir: () => Promise<string>;
  /** Change the archive storage directory; resolves with the applied path. */
  setArchiveDir: (path: string) => Promise<string>;
  /** Load this machine's update status into `state.update`. */
  refreshUpdate: () => Promise<void>;
  /** Ask the server to re-check master now; the answer arrives via broadcast. */
  checkForUpdate: () => Promise<void>;
  /** Update status for any machine in the fleet (omit for this one). */
  updateStatusFor: (
    machineId?: string,
  ) => Promise<import("../lib/protocol").UpdateStatus>;
  /** Fast-forward a machine's checkout onto origin/master. Rejects when the
   *  machine carries local commits or uncommitted changes. With `chain`, the
   *  machine goes on to rebuild and restart itself, and this resolves once that
   *  run is claimed rather than when it ends. */
  pullUpdate: (machineId?: string, chain?: boolean, force?: boolean) => Promise<void>;
  /** Start a rebuild. Returns once the build is claimed, not once it is done:
   *  progress arrives on the `updates` broadcast. */
  rebuildUpdate: (machineId?: string) => Promise<void>;
  /** Relaunch a machine into the binary already built on its disk. `force`
   *  overrides the guard that protects threads mid-turn. */
  restartUpdate: (machineId?: string, force?: boolean) => Promise<void>;
  /** Download the newest published release onto a machine, install it over the
   *  copy running there, and relaunch it. Resolves once the run is claimed;
   *  progress arrives on the `updates` broadcast. `force` overrides the guard
   *  that protects threads mid-turn. */
  installUpdate: (machineId?: string, force?: boolean) => Promise<void>;
  /** Which route a machine takes to a newer build: published releases, its own
   *  checkout, or `auto` — derived from whether it has one (machine-local). */
  setUpdateChannel: (
    channel: "release" | "source" | "auto",
    machineId?: string,
  ) => Promise<void>;
  /** Point a machine at its Threadknot source checkout (machine-local setting). */
  setUpdateRepoPath: (path: string, machineId?: string) => Promise<void>;
}

export interface StoreValue {
  state: AppState;
  dispatch: React.Dispatch<Action>;
  actions: ThreadknotActions;
}

export const StoreContext = createContext<StoreValue | null>(null);
/** Full snapshot for the few surfaces that render the active transcript. */
export const FeedStoreContext = createContext<StoreValue | null>(null);

export function useStore(): StoreValue {
  const ctx = useContext(StoreContext);
  if (!ctx) throw new Error("useStore outside provider");
  return ctx;
}

export function useFeedStore(): StoreValue {
  const ctx = useContext(FeedStoreContext);
  if (!ctx) throw new Error("useFeedStore outside provider");
  return ctx;
}

/**
 * Pick a valid effort override for a model. Claude's preferred default is the
 * absence of an override: the CLI then applies Anthropic's model-specific
 * default without receiving an --effort flag.
 */
export function effortForModel(
  model: AgentModel | undefined,
  current?: string,
  preferProviderDefault = false,
): string | undefined {
  const efforts = model?.efforts;
  if (!efforts || efforts.length === 0) return undefined;
  if (current && efforts.includes(current)) return current;
  if (preferProviderDefault) return undefined;
  if (model!.defaultEffort && efforts.includes(model!.defaultEffort)) return model!.defaultEffort;
  return efforts.includes("medium") ? "medium" : efforts[0];
}

/** Remember the last controls the user chose for the next chat in this project. */
export function rememberNewThreadSettings(
  projectId: string,
  agent: Agent,
  settings: ThreadSettings,
): void {
  try {
    localStorage.setItem(
      newThreadSettingsKey(projectId),
      JSON.stringify({ agent, settings, defaultsVersion: NEW_THREAD_DEFAULTS_VERSION }),
    );
  } catch {
    // Preferences are a convenience; private/locked-down storage must not block chat.
  }
}

export function forgetNewThreadSettings(projectId: string): void {
  try {
    localStorage.removeItem(newThreadSettingsKey(projectId));
  } catch {
    // See rememberNewThreadSettings.
  }
}

function storedNewThreadSettings(
  projectId: string,
): { agent: Agent; settings: unknown; defaultsVersion?: number } | null {
  try {
    const raw = localStorage.getItem(newThreadSettingsKey(projectId));
    if (!raw) return null;
    const value: unknown = JSON.parse(raw);
    if (!value || typeof value !== "object") return null;
    const agent = (value as { agent?: unknown }).agent;
    const settings = (value as { settings?: unknown }).settings;
    const defaultsVersion = (value as { defaultsVersion?: unknown }).defaultsVersion;
    if (
      (agent !== "claude" &&
        agent !== "codex" &&
        agent !== "kimi" &&
        agent !== "hermes" &&
        agent !== "claudex") ||
      !settings ||
      typeof settings !== "object"
    ) {
      return null;
    }
    return {
      agent,
      settings,
      defaultsVersion: typeof defaultsVersion === "number" ? defaultsVersion : undefined,
    };
  } catch {
    return null;
  }
}

export function defaultDraft(
  state: AppState,
  projectId: string,
  machineId?: string,
): DraftThread {
  const agents = (state.hello?.agents ?? []).filter((a) => isAgentVisible(a.id));
  const stored = storedNewThreadSettings(projectId);
  const active = state.activeThreadId ? findThread(state, state.activeThreadId) : null;
  const recent =
    active?.projectId === projectId ? active : (state.threads[projectId]?.[0] ?? null);
  // On the first run after this feature lands, seed from the project's current/
  // most-recent session. Once the user changes a control, the explicit project
  // preference above wins and merely opening an older chat cannot overwrite it.
  const remembered =
    stored ?? (recent ? { agent: recent.agent, settings: recent.settings } : null);
  const preferred =
    agents.find((a) => a.id === remembered?.agent) ??
    agents.find((a) => a.available) ??
    agents[0];
  const agent: Agent = preferred?.id ?? "claude";
  const storedSettings = remembered?.settings as Partial<ThreadSettings> | undefined;
  // Preserve a user's per-project Opus preference across the model replacement.
  // The server performs the same migration for persisted threads/schedules.
  const rememberedModel =
    preferred?.id === "claude" && storedSettings?.model === RETIRED_CLAUDE_OPUS_MODEL
      ? CURRENT_CLAUDE_OPUS_MODEL
      : storedSettings?.model;
  const storedModel =
    typeof rememberedModel === "string" &&
    preferred?.models.some((m) => m.id === rememberedModel)
      ? rememberedModel
      : undefined;
  const modelId = storedModel ?? preferred?.defaultModel ?? preferred?.models[0]?.id ?? "";
  const model = preferred?.models.find((m) => m.id === modelId);
  // Existing installations remembered Sol's old provider default ("low").
  // Upgrade that one legacy default to Threadknot's new high default once; choices
  // explicitly saved after this change continue to be remembered as usual.
  const migratedCodexEffort =
    remembered?.agent === "codex" &&
    modelId === "gpt-5.6-sol" &&
    remembered.defaultsVersion !== NEW_THREAD_DEFAULTS_VERSION &&
    storedSettings?.effort === "low"
      ? undefined
      : storedSettings?.effort;
  // Claude used to persist Anthropic's advertised default as a concrete
  // override. Migrate that indistinguishable old default once so existing
  // project drafts adopt the new flag-free Default choice.
  const rememberedEffort =
    remembered?.agent === "claude" &&
    remembered.defaultsVersion !== NEW_THREAD_DEFAULTS_VERSION &&
    migratedCodexEffort === model?.defaultEffort
      ? undefined
      : migratedCodexEffort;
  const access =
    storedSettings?.access === "read" ||
    storedSettings?.access === "edits" ||
    storedSettings?.access === "full"
      ? storedSettings.access
      : "full";
  const mode =
    storedSettings?.mode === "plan" || storedSettings?.mode === "build"
      ? storedSettings.mode
      : "build";
  return {
    projectId,
    machineId: machineId ?? projectOwner(state, projectId) ?? state.hello?.machineId ?? "",
    agent,
    settings: {
      model: modelId,
      effort: effortForModel(
        model,
        typeof rememberedEffort === "string" ? rememberedEffort : undefined,
        agent === "claude",
      ),
      wideContext:
        agent === "claude" && model?.supportsWideContext && storedSettings?.wideContext === true
          ? true
          : undefined,
      claudeChrome:
        agent === "claude" && storedSettings?.claudeChrome === true ? true : undefined,
      access,
      mode,
    },
  };
}
