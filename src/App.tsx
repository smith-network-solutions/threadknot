import { revealThreadWorkspace } from "./lib/sidebarView";
import { useCallback, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState } from "react";
import { discoverServer, pickDirectoryNative } from "./lib/discovery";
import {
  advertiseSoloWindow,
  detectSoloProject,
  hasSoloWindow,
  openProjectWindow,
} from "./lib/solo";
import {
  chime,
  getNotifyPrefs,
  invalidateNotifyPrefs,
  showSystemNotification,
  vibrate,
  wantsWorkspace,
} from "./lib/notify";
import {
  initNativeBridge,
  isNativeShell,
  postToNative,
  reportBadge,
  setNativeNavigationHandler,
  setNativeResumeHandler,
} from "./lib/native";
import { isWindowFocused, startFocusTracking } from "./lib/focus";
import { startDesktopActivity } from "./lib/desktopActivity";
import { initZoomHotkeys } from "./lib/hotwheel";
import { installExternalLinkHandler } from "./lib/links";
import { VoiceSession } from "./components/VoiceSession";
import { LinkOpenModal } from "./components/LinkOpenModal";
import { getSidebarPrefs } from "./lib/appearance";
import type {
  InboxEntry,
  Access,
  Agent,
  ClaudexProfileInput,
  EventFrame,
  OutgoingAttachment,
  ReviewerPersona,
  ThreadSettings,
} from "./lib/protocol";
import {
  HERMES_HOME_PROJECT_ID,
  isQuickHomeProjectId,
  OWNER_PERSON_ID,
  quickHomeProjectId,
} from "./lib/protocol";
import { HERMES_ENABLED_EVENT, isAgentVisible } from "./lib/agentVisibility";
import { hermesGatewayId } from "./lib/hermesBinding";
import { ThreadknotClient } from "./lib/ws";
import { publishDictationFrame } from "./lib/liveDictation";
import { claimReply, readAloud } from "./lib/speech";
import { bindTraceStore, traceDispatch } from "./lib/renderTrace";
import { markUsed } from "./lib/recentUse";
import {
  defaultDraft,
  effortForModel,
  findThread,
  allWorkspaces,
  forgetLastTask,
  forgetLastThread,
  forgetNewThreadSettings,
  initialState,
  loadLastTask,
  loadLastThread,
  loadThreadAttention,
  loadViewPerson,
  LS_THREAD_ATTENTION,
  persistThreadAttention,
  lastProjectKey,
  projectOwner,
  remoteMachineId,
  rememberLastTask,
  rememberLastThread,
  rememberNewThreadSettings,
  reducer,
  FeedStoreContext,
  StoreContext,
  threadSettled,
  workspaceIdForProject,
  type Action,
  type AgentEventAction,
  type AppState,
  type ThreadknotActions,
} from "./state/store";
import { XIcon } from "./components/icons";
import { Sidebar } from "./components/Sidebar";
import { ThemeSync } from "./components/ThemeStudio";
import { MainSplit } from "./components/MainSplit";
import { DirPicker } from "./components/DirPicker";
import { NewWorkspaceModal } from "./components/NewWorkspaceModal";
import { SchedulesPanel } from "./components/SchedulesPanel";
import { BosunPanel } from "./components/BosunPanel";
import { INBOX_ID } from "./components/InboxView";
import { TASK_REVIEW_ID, TASK_TODAY_ID, displayTitle, stripTitleMarks, touchBosunThread, touchTask } from "./lib/bosun";
import { AvatarCropHost } from "./components/AvatarCropModal";
import { PullToRefresh } from "./components/PullToRefresh";
import { PairBrowser } from "./components/PairBrowser";
import { SHARED_LAYOUT_EVENT } from "./lib/sidebarLayout";

function makeActions(
  client: ThreadknotClient,
  dispatch: React.Dispatch<Action>,
  getState: () => AppState,
): ThreadknotActions {
  const rememberProject = (projectId: string, machineId?: string) => {
    if (isQuickHomeProjectId(projectId) || projectId === HERMES_HOME_PROJECT_ID) return;
    try {
      localStorage.setItem(
        lastProjectKey(getState().solo),
        JSON.stringify({ projectId, ...(machineId ? { machineId } : {}) }),
      );
    } catch {
      // Navigation persistence is a convenience only.
    }
  };

  /** The machineId to route a thread's RPCs by (undefined = local). */
  const routeFor = (threadId: string): string | undefined =>
    remoteMachineId(getState(), findThread(getState(), threadId)?.machineId);

  /** Route by a project's owning machine (from workspace membership). */
  const projectRoute = (projectId: string): string | undefined =>
    remoteMachineId(getState(), projectOwner(getState(), projectId));

  /** Route a workspace's sidebar preferences by whoever owns the record.
   *
   *  Undefined for our own workspaces, which keeps those calls byte-identical
   *  to what they have always been — the flags there ride the mesh replica and
   *  must stay a LOCAL write. A workspace belonging to a remote server we are a
   *  guest on routes there instead, where it lands in our own person overlay
   *  rather than editing their record. */
  const workspaceRoute = (workspaceId: string): string | undefined => {
    const s = getState();
    const server = s.servers.find((srv) =>
      Object.values(s.serverCatalogs).some(
        (c) => c.serverId === srv.id && c.workspaces.some((w) => w.id === workspaceId),
      ),
    );
    return remoteMachineId(s, server?.machineId);
  };

  /** Route a repoId via the project its record belongs to. */
  const repoRoute = (repoId: string): string | undefined => {
    const s = getState();
    for (const pid of Object.keys(s.git)) {
      if (s.git[pid].some((r) => r.id === repoId)) return projectRoute(pid);
    }
    return undefined;
  };

  /** Route a termId via the project whose tab list holds it. */
  const termRoute = (termId: string): string | undefined => {
    const s = getState();
    for (const pid of Object.keys(s.terminals)) {
      if (s.terminals[pid].some((t) => t.id === termId)) return projectRoute(pid);
    }
    return undefined;
  };

  const route = (machineId: string | undefined) =>
    machineId ? { machineId } : {};

  /** Put an updated workspace back wherever it came from.
   *
   *  One of ours lands in `state.workspaces`; one belonging to a remote server
   *  lands in that server's catalog. Writing the second into the first would
   *  put a guest link's record into the list our own peers are sent. */
  const applyWorkspacePatch = (ws: import("./lib/protocol").Workspace) => {
    const s = getState();
    if (s.workspaces.some((w) => w.id === ws.id)) {
      dispatch({
        type: "workspaces",
        workspaces: s.workspaces.map((w) => (w.id === ws.id ? ws : w)),
      });
      return;
    }
    const catalog = Object.values(s.serverCatalogs).find((c) =>
      c.workspaces.some((w) => w.id === ws.id),
    );
    if (catalog) {
      dispatch({
        type: "serverCatalog",
        catalog: {
          ...catalog,
          workspaces: catalog.workspaces.map((w) => (w.id === ws.id ? ws : w)),
        },
      });
    }
  };

  const refreshThreads = async (projectId: string, machineId?: string) => {
    const { threads } = await client.request(
      "thread.list",
      machineId ? { projectId, machineId } : { projectId },
    );
    dispatch({ type: "threads", projectId, threads });
  };

  const refreshWorkspaces = async () => {
    const { workspaces } = await client.request("workspace.list", {});
    dispatch({ type: "workspaces", workspaces });
    // Remote roots' threads come via the owner (proxied); best-effort — an
    // offline machine's threads just keep their last-known state.
    const local = getState().hello?.machineId;
    for (const w of workspaces) {
      for (const m of w.members) {
        if (local && m.machineId !== local) {
          void refreshThreads(m.projectId, m.machineId).catch(() => undefined);
        }
      }
    }
  };

  const refreshPeople = async () => {
    // Old servers have no `person.list`. That is not an error state — it is a
    // single-person install by definition, so fall back to one implicit owner
    // and leave the people UI hidden.
    try {
      const { people, acting } = await client.request("person.list", {});
      dispatch({ type: "people", people, acting });
    } catch {
      dispatch({ type: "people", people: [], acting: OWNER_PERSON_ID });
    }
  };

  /** Refetch ONE server's catalog.
   *
   *  Creating a workspace on a server broadcasts over there, and the frame
   *  reaches us carrying that machine as its origin. Every scope handler
   *  predates servers and treats a broadcast as local, so the frame ran a
   *  refresh of OUR workspace list — which can never contain theirs. The result
   *  was a workspace made on the box staying invisible here until the link was
   *  torn down and rebuilt. */
  const refreshServerCatalog = async (machineId: string) => {
    const s = getState();
    const server = s.servers.find((srv) => srv.machineId === machineId);
    if (!server) return;
    const catalog = await client.request("server.catalog", { serverId: server.id });
    dispatch({ type: "serverCatalog", catalog });
    await Promise.all(
      catalog.projects.map((p) =>
        refreshThreads(p.id, catalog.machineId).catch(() => undefined),
      ),
    );
  };

  const refreshServers = async () => {
    // Old servers have no `server.list`; an install with no guest links is the
    // same shape as one that cannot have them, so both read as an empty list.
    let servers = [];
    try {
      ({ servers } = await client.request("server.list", {}));
    } catch {
      dispatch({ type: "servers", servers: [] });
      return;
    }
    dispatch({ type: "servers", servers });
    // Pull each catalog, then the chats for every root it holds. Best effort
    // per server: one that is still connecting must not stop the others.
    await Promise.all(
      servers
        .filter((s) => s.online && s.machineId)
        .map(async (s) => {
          try {
            const catalog = await client.request("server.catalog", { serverId: s.id });
            dispatch({ type: "serverCatalog", catalog });
            await Promise.all(
              catalog.projects.map((p) =>
                refreshThreads(p.id, catalog.machineId).catch(() => undefined),
              ),
            );
          } catch {
            // Offline mid-fetch, or the credential was revoked. The record
            // stays listed (and shows as offline) rather than disappearing.
          }
        }),
    );
  };

  const refreshPeers = async () => {
    const { peers, discovered } = await client.request("peer.list", {});
    dispatch({ type: "peers", peers, discovered });
    // Quick Threads are deliberately absent from the replicated workspace
    // catalog, so discover each online machine's hidden home directly.
    for (const peer of peers) {
      if (peer.online) {
        void refreshThreads(quickHomeProjectId(peer.machineId), peer.machineId).catch(
          () => undefined,
        );
      }
    }
  };

  const listThemes = async () => {
    const { themes } = await client.request("theme.list", {});
    dispatch({ type: "customThemes", themes });
    return themes;
  };

  /**
   * Re-pull every remote member's thread list from the workspaces already in
   * state.
   *
   * A machine that was offline answers `thread.list` with an error, so a client
   * that booted during the outage has nothing for it and renders "no threads
   * yet" — while a client that was open beforehand keeps showing its last-known
   * list. Reconnecting has to actually refill the newly-reachable machine, or
   * whether you see a peer's chats comes down to when your tab happened to
   * load.
   */
  const refreshRemoteThreads = async () => {
    const s = getState();
    const local = s.hello?.machineId;
    if (!local) return;
    await Promise.all(
      [
        ...s.workspaces.flatMap((w) =>
          w.members
            .filter((m) => m.machineId && m.machineId !== local)
            .map((m) =>
              refreshThreads(m.projectId, m.machineId).catch(() => undefined),
            ),
        ),
        ...s.peers
          .filter((peer) => peer.online)
          .map((peer) =>
            refreshThreads(quickHomeProjectId(peer.machineId), peer.machineId).catch(
              () => undefined,
            ),
          ),
      ],
    );
  };

  const refreshProjects = async () => {
    const { projects } = await client.request("project.list", {});
    dispatch({ type: "projects", projects });
    // The sidebar renders workspaces above projects — keep both in step.
    await refreshWorkspaces().catch(() => undefined);
    await Promise.all(
      projects.map((p) =>
        refreshThreads(p.id).catch(() => undefined),
      ),
    );
  };

  const refreshGitRepos = async (projectId: string) => {
    const { repos } = await client.request("git.repos", {
      projectId,
      ...route(projectRoute(projectId)),
    });
    dispatch({ type: "git", projectId, repos });
    return repos;
  };

  /** Per-machine request generation, so a slow `archive.list` can't clobber a
   *  newer one. Keyed by the same storage key the list is committed under. */
  const archiveGen = new Map<string, number>();

  const refreshArchives = async (machineId?: string) => {
    // Archives are machine-scoped: `archive.list` routes to the owner when
    // `machineId` names a remote machine, and the result is keyed under the
    // owning machineId (the local id when omitted). Bail if we have no local
    // identity yet and nothing to key under.
    const routed = remoteMachineId(getState(), machineId);
    const key = machineId ?? getState().hello?.machineId;
    if (!key) return;
    // Guard against out-of-order commits: two overlapping refreshes for the
    // same machine can resolve in either order, so tag each with a generation
    // and only commit if a newer request hasn't started meanwhile.
    const gen = (archiveGen.get(key) ?? 0) + 1;
    archiveGen.set(key, gen);
    const { archives } = await client.request(
      "archive.list",
      routed ? { machineId: routed } : {},
    );
    if (archiveGen.get(key) !== gen) return;
    dispatch({ type: "archives", machineId: key, archives });
  };

  const refreshUpdate = async () => {
    // Cached read: the server polls master on its own schedule, so this never
    // waits on the network.
    const update = await client.request("git.selfUpdateStatus", {});
    dispatch({ type: "update", update });
  };

  // Navigate to a thread using an explicit route rather than reading it back
  // out of state. restoreArchive relies on this because a remote restore's
  // thread list may not be committed to React state yet when it navigates.
  // Answers whether a transcript ended up on screen, so startup's restore can
  // fall back to a workspace draft when the remembered chat has been deleted.
  const selectThreadRouted = async (
    threadId: string,
    machineId?: string,
    preserveFeed = false,
    restoring = false,
  ): Promise<boolean> => {
    // Reconnect/resync reads must not blank a transcript that is already on
    // screen. `openThread` intentionally clears the feed for real navigation;
    // doing that for a background refresh also resets every piece of mounted
    // UI state (open agent HUD, scroll position, expanded cards) and produces
    // a visible full-pane blink.
    let touched = false;
    if (!preserveFeed) {
      // Opening a chat reads its notifications, on every device.
      if (getState().inbox?.entries.some((e) => !e.readAt && e.threadId === threadId)) {
        void markInboxRead({ threadId }).catch(() => undefined);
      }
      dispatch({ type: "openThread", threadId });
      const known = findThread(getState(), threadId);
      rememberLastThread(getState().solo, threadId, known?.machineId ?? machineId);
      if (known) rememberProject(known.projectId, known.machineId);
      // A startup restore is not you opening it again.
      if (known && !restoring) {
        touchBosunThread(known);
        touched = true;
      }
      // What the sidebar's "recently used first" floats sort by. Stamped here,
      // inside the `!preserveFeed` branch, because that is the branch that
      // means a person navigated: a background resync reaches this function
      // too, and letting it stamp would turn the float back into the activity
      // sort it deliberately is not.
      markUsed({ threadId, projectId: known?.projectId });
    }
    try {
      const { thread, events, nextBefore } = await client.request(
        "thread.get",
        { threadId, machineId, limit: 1000 },
      );
      if (!isAgentVisible(thread.agent)) {
        if (!preserveFeed) {
          forgetLastThread(getState().solo);
          dispatch({ type: "closeActive" });
        }
        return false;
      }
      dispatch({ type: "feedLoaded", threadId, thread, events, nextBefore });
      if (!preserveFeed) {
        rememberLastThread(getState().solo, threadId, thread.machineId);
        rememberProject(thread.projectId, thread.machineId);
        // Covers a thread that wasn't in the list yet (a fresh Work on it).
        if (!restoring && !touched) touchBosunThread(thread);
        // Re-stamp with the project the server actually reports. The stamp
        // above runs before the fetch and has no project for a chat that was
        // not in local state yet (a peer's thread opened from search), which
        // is exactly the case where the workspace float needs it most.
        markUsed({ threadId, projectId: thread.projectId });
      }
      // Repo summaries power the per-repo badges on chat diff cards — load
      // them once per project without waiting for the Git tab to be opened
      // (auto-routed to the owner for remote projects).
      if (!getState().git[thread.projectId]) {
        void refreshGitRepos(thread.projectId).catch(() => undefined);
      }
      return true;
    } catch (err) {
      // An in-place refresh is opportunistic. Keep the transcript the user is
      // reading if its owner is still reconnecting; a later peer/open-socket
      // event will retry without replacing useful content with an error card.
      if (preserveFeed) return true;
      const reason = err instanceof Error ? err.message : String(err);
      const known = findThread(getState(), threadId);
      // Only the owner saying "I don't have this" means the thread is really
      // gone. A remote thread whose machine is asleep fails here too, and
      // forgetting it — the old behaviour — closed the pane with no
      // explanation at all: the chat you clicked just didn't open.
      if (/unknown thread/i.test(reason) || !known) {
        // A startup restore reaches here for a chat on a machine that is
        // merely asleep — its thread list never arrived, so `known` is null
        // for a chat that exists. Forgetting it there would cost the phone its
        // place permanently; only the owner's own "I don't have this" is
        // proof. Either way the pane falls back to a workspace draft.
        if (!restoring || /unknown thread/i.test(reason)) {
          forgetLastThread(getState().solo);
        }
        dispatch({ type: "closeActive" });
        return false;
      }
      dispatch({
        type: "feedLoaded",
        threadId,
        thread: known,
        events: [
          {
            seq: -1,
            ts: new Date().toISOString(),
            event: { kind: "error", message: `Can't open this chat — ${reason}.` },
          },
        ],
      });
      return true;
    }
  };

  const selectThread = (
    threadId: string,
    options?: { preserveFeed?: boolean },
  ) => {
    const thread = findThread(getState(), threadId);
    if (thread && !isAgentVisible(thread.agent)) return Promise.resolve(false);
    return selectThreadRouted(threadId, routeFor(threadId), options?.preserveFeed);
  };

  const noteError = (threadId: string, message: string) => {
    dispatch({
      type: "agentEvent",
      threadId,
      seq: -1,
      timestamp: new Date().toISOString(),
      event: { kind: "error", message },
    });
  };

  /** Armed hand-backs whose round trip is still out. The arm is only cleared
   *  when the switch lands, so without this the turn-boundary effect would
   *  re-fire the same switch on every render until it did. */
  const swapsInFlight = new Set<string>();

  /** Point one thread's next turn at a different agent, optimistically then for
   *  real. A local rather than a method because `handToHermes` and the armed
   *  turn-boundary swap both need it and the actions object has no `this` to
   *  reach itself through. Answers whether the thread ended up on `agent`.  */
  const switchThreadAgent = async (
    threadId: string,
    agent: Agent,
  ): Promise<boolean> => {
    const s = getState();
    if (!s.hello) return false;
    const cur = findThread(s, threadId);
    if (!cur) return false;
    // Already there — reported as success, so a caller that switches before
    // sending doesn't read a no-op as a refusal.
    if (cur.agent === agent) return true;
    const info = s.hello.agents.find((a) => a.id === agent);
    // Handing a chat BACK to Hermes returns it to the gateway it already
    // belongs to, not to the registry's first entry — a Hermes "model" IS the
    // gateway, so re-defaulting it would silently reassign the chat to a
    // different agent.
    const bound = hermesGatewayId(cur);
    const modelId =
      (agent === "hermes" && bound && info?.models.some((m) => m.id === bound)
        ? bound
        : undefined) ??
      info?.defaultModel ??
      info?.models[0]?.id ??
      "";
    const model = info?.models.find((m) => m.id === modelId);
    const settings = {
      ...cur.settings,
      model: modelId,
      effort: effortForModel(model, undefined, agent === "claude"),
      wideContext: undefined,
      claudeChrome: undefined,
      // Mirrors what the server will store, so the workspace badge and the
      // Hermes view settle on the right answer before the round trip lands.
      hermesAgentId: agent === "hermes" ? modelId : bound,
    };
    dispatch({ type: "threadUpserted", thread: { ...cur, agent, settings } });
    try {
      const machineId = routeFor(threadId);
      const thread = await client.request("thread.setAgent", {
        threadId,
        agent,
        settings,
        ...(machineId ? { machineId } : {}),
      });
      dispatch({ type: "threadUpserted", thread });
      rememberNewThreadSettings(thread.projectId, thread.agent, thread.settings);
      return true;
    } catch (e) {
      dispatch({ type: "threadUpserted", thread: cur }); // roll back
      noteError(threadId, e instanceof Error ? e.message : String(e));
      return false;
    }
  };

  async function markInboxRead(
    payload: import("./lib/protocol").RequestMap["inbox.markRead"]["payload"],
  ): Promise<void> {
    const { unread } = await client.request("inbox.markRead", payload);
    const cur = getState().inbox;
    if (cur) {
      const now = new Date().toISOString();
      const hit = (e: InboxEntry) =>
        !e.readAt &&
        (payload.all || payload.ids?.includes(e.id) || (!!payload.threadId && e.threadId === payload.threadId));
      dispatch({
        type: "inbox",
        inbox: { unread, entries: cur.entries.map((e) => (hit(e) ? { ...e, readAt: now } : e)) },
      });
    }
    reportBadge(unread);
  }

  return {
    refreshProjects,
    refreshWorkspaces,
    refreshPeers,
    refreshPeople,
    refreshServers,
    refreshServerCatalog,

    async addServer(input: { origin: string; pairingCode?: string; token?: string }) {
      await client.request("server.add", input);
      await refreshServers();
    },

    async removeServer(serverId: string) {
      await client.request("server.remove", { serverId });
      await refreshServers();
    },

    setViewPerson(personId: string | null) {
      dispatch({ type: "viewPerson", personId });
    },

    async createPerson(name: string) {
      const person = await client.request("person.create", { name });
      await refreshPeople();
      return person;
    },

    async updatePerson(
      personId: string,
      patch: { name?: string; avatar?: string | null; color?: string | null },
    ) {
      await client.request("person.update", { personId, ...patch });
      await refreshPeople();
    },

    async deletePerson(personId: string) {
      await client.request("person.delete", { personId });
      await refreshPeople();
    },

    async setPersonClaudeLogin(personId: string, isolated: boolean) {
      const { loginCommand } = await client.request("person.setClaudeLogin", {
        personId,
        isolated,
      });
      await refreshPeople();
      return loginCommand;
    },

    async setDevicePerson(deviceId: string, personId: string | null) {
      await client.request("device.setPerson", { deviceId, personId });
      await refreshPeople();
    },

    refreshRemoteThreads,
    refreshThreads,
    selectThread,

    restoreThread(threadId: string, machineId?: string) {
      // Route by the stored owner first: a remote chat's machine may not have
      // answered `thread.list` yet, so `routeFor` would resolve it as local
      // and the reopen would fail with "unknown thread" — which also throws
      // the remembered id away.
      return selectThreadRouted(
        threadId,
        remoteMachineId(getState(), machineId) ?? routeFor(threadId),
        false,
        true,
      );
    },

    async loadOlderEvents(threadId: string) {
      const state = getState();
      const before = state.feedBefore;
      if (state.activeThreadId !== threadId || before === null || state.feedOlderLoading) return;
      dispatch({ type: "feedOlderLoading", threadId, loading: true });
      try {
        const page = await client.request("thread.get", { threadId, machineId: routeFor(threadId), before, limit: 1000 });
        dispatch({ type: "feedOlderLoaded", threadId, before, events: page.events, nextBefore: page.nextBefore });
      } catch (err) {
        dispatch({ type: "feedOlderLoading", threadId, loading: false });
        throw err;
      }
    },

    async toolDetail(threadId: string, callId: string) {
      const { detail } = await client.request("thread.toolOutput", { threadId, callId, machineId: routeFor(threadId), includeDetail: true });
      return detail ?? null;
    },

    async toolOutput(threadId: string, callId: string) {
      const machineId = routeFor(threadId);
      const { output } = await client.request(
        "thread.toolOutput",
        machineId ? { threadId, callId, machineId } : { threadId, callId },
      );
      return output;
    },

    async addPeer(url: string, token?: string) {
      await client.request("peer.add", token ? { url, token } : { url });
      await refreshPeers();
    },

    async removePeer(machineId: string) {
      await client.request("peer.remove", { machineId });
      await refreshPeers();
    },

    async renameDevice(name: string) {
      await client.request("device.rename", { name });
      // friendlyName rides in hello — re-pull so Settings shows the change.
      const hello = await client.request("hello", {});
      dispatch({ type: "hello", data: hello });
    },

    async setDeviceAppearance(patch) {
      const data = await client.request("device.setAppearance", patch);
      const hello = getState().hello;
      if (hello) {
        dispatch({ type: "hello", data: { ...hello, avatar: data.avatar, color: data.color } });
      }
    },

    async setPeerAppearance(machineId, patch) {
      const peer = await client.request("peer.setAppearance", { machineId, ...patch });
      const s = getState();
      dispatch({
        type: "peers",
        peers: s.peers.map((p) => (p.machineId === peer.machineId ? peer : p)),
        discovered: s.discovered,
      });
    },

    async setPeerProfile(machineId, patch) {
      // Routed real edits: they run on the target machine (which updates its
      // own device.json and gossips the change). The name goes via
      // device.rename, avatar/color via device.setAppearance. The updated
      // peer record arrives back through the "peers" broadcast the gossip
      // triggers, so no local dispatch is needed here.
      if (patch.name !== undefined) {
        await client.request("device.rename", { machineId, name: patch.name });
      }
      if (patch.image !== undefined || patch.color !== undefined) {
        const appearance: { machineId: string; image?: string | null; color?: string | null } = {
          machineId,
        };
        if (patch.image !== undefined) appearance.image = patch.image;
        if (patch.color !== undefined) appearance.color = patch.color;
        await client.request("device.setAppearance", appearance);
      }
      await refreshPeers();
    },

    async renameWorkspace(workspaceId: string, name: string) {
      const ws = await client.request("workspace.rename", { workspaceId, name });
      dispatch({
        type: "workspaces",
        workspaces: getState().workspaces.map((w) => (w.id === ws.id ? ws : w)),
      });
    },

    async setWorkspaceFavorite(workspaceId: string, favorite: boolean) {
      const ws = await client.request("workspace.setFavorite", {
        workspaceId,
        favorite,
        ...route(workspaceRoute(workspaceId)),
      });
      applyWorkspacePatch(ws);
    },

    async setWorkspaceHidden(workspaceId: string, hidden: boolean) {
      const ws = await client.request("workspace.setHidden", {
        workspaceId,
        hidden,
        ...route(workspaceRoute(workspaceId)),
      });
      applyWorkspacePatch(ws);
    },

    async setWorkspaceImage(workspaceId: string, image?: string) {
      const ws = await client.request("workspace.setImage", {
        workspaceId,
        image: image ?? null,
        ...route(workspaceRoute(workspaceId)),
      });
      applyWorkspacePatch(ws);
    },

    async organizeChats(workspaces) {
      const result = await client.request("thread.organize", { workspaces });
      return result.folders;
    },

    // Browser logins belong to the machine whose Chrome holds the session, so
    // every one of these takes the machine it applies to; omitted means here.
    async listBrowserProfiles(machineId?: string) {
      // The response now also carries the security-key gate flags; the panel
      // reads them to decide whether to show its locked state.
      return client.request("browser.profile.list", { machineId }) as Promise<{
        profiles: import("./lib/protocol").BrowserProfileInfo[];
        keyPresent: boolean;
        requireKey: boolean;
      }>;
    },

    /** Save a live disposable browser session as a durable login (the "keep
     *  this session?" prompt). Returns the created profile. */
    async promoteBrowserLogin(
      sessionKey: string,
      name: string,
      origins: string[],
      machineId?: string,
    ) {
      return client.request("browser.profile.promote", {
        sessionKey,
        name,
        origins,
        machineId,
      });
    },

    /** Turn the FIDO gate on saved logins on or off. */
    async setBrowserLoginSecurity(requireKey: boolean, machineId?: string) {
      return client.request("browser.profile.security", { requireKey, machineId });
    },

    async createBrowserProfile(name: string, origins: string[], machineId?: string) {
      return client.request("browser.profile.create", { name, origins, machineId });
    },

    async updateBrowserProfile(
      profileId: string,
      patch: { name?: string; origins?: string[] },
      machineId?: string,
    ) {
      return client.request("browser.profile.update", { profileId, ...patch, machineId });
    },

    async deleteBrowserProfile(profileId: string, machineId?: string) {
      await client.request("browser.profile.delete", { profileId, machineId });
    },

    async listLibrary(machineId?: string) {
      return client.request("library.list", { machineId });
    },

    async installSkill(
      payload: {
        agents: import("./lib/protocol").SkillTarget[];
        catalogId?: string;
        source?: string;
        name?: string;
      },
      machineId?: string,
    ) {
      const { skill } = await client.request("library.skill.install", {
        ...payload,
        machineId,
      });
      return skill;
    },

    async copySkill(
      skillId: string,
      agents: import("./lib/protocol").SkillTarget[],
      machineId?: string,
    ) {
      await client.request("library.skill.copy", { skillId, agents, machineId });
    },

    async removeSkill(
      skillId: string,
      agents: import("./lib/protocol").SkillTarget[],
      machineId?: string,
    ) {
      await client.request("library.skill.remove", { skillId, agents, machineId });
    },

    async saveMcpServer(
      server: import("./lib/protocol").McpServerInfo,
      machineId?: string,
    ) {
      const saved = await client.request("library.mcp.save", { server, machineId });
      return saved.server;
    },

    async installMcpServer(
      payload: { catalogId: string; inputs?: Record<string, string>; name?: string },
      machineId?: string,
    ) {
      const saved = await client.request("library.mcp.install", { ...payload, machineId });
      return saved.server;
    },

    async deleteMcpServer(serverId: string, machineId?: string) {
      await client.request("library.mcp.delete", { serverId, machineId });
    },

    async listMobileDevices() {
      const { devices } = await client.request("mobile.device.list", {});
      return devices;
    },

    async beginMobilePairing(capabilities, target) {
      return await client.request("mobile.pair.begin", {
        ...(capabilities ? { capabilities } : {}),
        ...(target ? { target } : {}),
      });
    },

    async getConnectorStatus() {
      return await client.request("connector.status", {});
    },

    async enrollConnector(enrollmentToken: string, machineName?: string) {
      return await client.request("connector.enroll", {
        enrollmentToken,
        ...(machineName ? { machineName } : {}),
      });
    },

    async beginConnectorApproval(machineName?: string) {
      return await client.request("connector.beginApproval", {
        ...(machineName ? { machineName } : {}),
      });
    },

    async cancelConnectorApproval() {
      return await client.request("connector.cancelApproval", {});
    },

    async setConnectorEnabled(enabled: boolean) {
      return await client.request("connector.setEnabled", { enabled });
    },

    async getRemoteAccess() {
      return await client.request("remote.get", {});
    },

    async setRemoteAccess(patch) {
      return await client.request("remote.set", patch);
    },

    async cancelMobilePairing() {
      await client.request("mobile.pair.cancel", {});
    },

    async revokeMobileDevice(deviceId: string) {
      await client.request("mobile.device.revoke", { deviceId });
    },

    async setMobileDeviceCapabilities(deviceId, capabilities) {
      const { device } = await client.request("mobile.device.setCapabilities", {
        deviceId,
        capabilities,
      });
      return device;
    },

    listThemes,

    async getSharedLayout() {
      return (await client.request("layout.shared.get", {})).shared;
    },

    async setSharedLayout(layout) {
      return (await client.request("layout.shared.set", { layout })).shared;
    },

    async saveTheme(theme) {
      const saved = await client.request("theme.save", { theme });
      // The server also broadcasts state.changed("themes"); refresh now so the
      // caller's own client updates without waiting on the round trip.
      void listThemes().catch(() => undefined);
      return saved;
    },

    async removeTheme(themeId: string) {
      await client.request("theme.remove", { themeId });
      void listThemes().catch(() => undefined);
    },

    async aiPalette(imageDataUrl, hint) {
      // The desktop always designs on its own machine, so no machineId here.
      return client.request("theme.aiPalette", { imageDataUrl, hint });
    },

    async listHermesAgents() {
      const { agents } = await client.request("hermes.agent.list", {});
      // Keep the global copy in step: sidebar rows and chat headers render
      // agent avatars from it.
      dispatch({ type: "hermesAgents", agents });
      return agents;
    },

    async addHermesAgent(baseUrl: string, apiKey: string, name?: string) {
      return client.request("hermes.agent.add", { baseUrl, apiKey, name });
    },

    async removeHermesAgent(agentId: string) {
      await client.request("hermes.agent.remove", { agentId });
    },

    async setHermesAgentImage(agentId: string, image?: string) {
      return client.request("hermes.agent.setImage", { agentId, image: image ?? null });
    },

    async setHermesAgentAvatar(agentId: string, image: string | null) {
      const agent = await client.request("hermes.agent.setAvatar", { agentId, image });
      const s = getState();
      dispatch({
        type: "hermesAgents",
        agents: s.hermesAgents.map((a) => (a.id === agent.id ? agent : a)),
      });
      return agent;
    },

    async hermesAgentDetails(agentId: string) {
      return client.request("hermes.agent.details", { agentId });
    },

    async listClaudexProfiles() {
      const { profiles } = await client.request("claudex.profile.list", {});
      return profiles;
    },

    async addClaudexProfile(input: ClaudexProfileInput) {
      return client.request("claudex.profile.add", input);
    },

    async updateClaudexProfile(profileId: string, input: ClaudexProfileInput) {
      return client.request("claudex.profile.update", { ...input, profileId });
    },

    async removeClaudexProfile(profileId: string) {
      await client.request("claudex.profile.remove", { profileId });
    },

    async setClaudexProfileAvatar(profileId: string, image: string | null) {
      return client.request("claudex.profile.setAvatar", { profileId, image });
    },

    async testClaudexProfile(profileId: string) {
      return client.request("claudex.profile.test", { profileId });
    },

    openDraft(projectId: string, machineId?: string) {
      rememberProject(projectId, machineId);
      dispatch({
        type: "openDraft",
        draft: defaultDraft(getState(), projectId, machineId),
      });
    },

    openQuickDraft(machineId?: string) {
      const s = getState();
      const owner = machineId ?? s.hello?.machineId ?? "";
      if (!owner) return;
      const draft = defaultDraft(s, quickHomeProjectId(owner), owner);
      dispatch({
        type: "openDraft",
        draft: {
          ...draft,
          // A casual question should never inherit a project's broad authority.
          // The existing composer control can deliberately raise this when the
          // user actually wants a computer task.
          settings: { ...draft.settings, access: "read", mode: "build" },
        },
      });
    },

    openHermesDraft(hermesAgentId: string) {
      const s = getState();
      const model = s.hello?.agents
        .find((a) => a.id === "hermes")
        ?.models.find((m) => m.id === hermesAgentId);
      dispatch({
        type: "openDraft",
        draft: {
          projectId: HERMES_HOME_PROJECT_ID,
          machineId: s.hello?.machineId ?? "",
          agent: "hermes",
          settings: {
            model: hermesAgentId,
            hermesAgentId,
            effort: effortForModel(model),
            access: "full",
            mode: "build",
          },
        },
      });
    },

    async send(text: string, attachments?: OutgoingAttachment[]) {
      const s = getState();
      const atts = attachments && attachments.length > 0 ? attachments : undefined;
      if (s.draft) {
        rememberNewThreadSettings(s.draft.projectId, s.draft.agent, s.draft.settings);
        const draftRoute = remoteMachineId(s, s.draft.machineId);
        const thread = await client.request("thread.create", {
          projectId: s.draft.projectId,
          agent: s.draft.agent,
          settings: s.draft.settings,
          ...(draftRoute ? { machineId: draftRoute } : {}),
        });
        dispatch({ type: "threadUpserted", thread });
        dispatch({ type: "openThread", threadId: thread.id });
        dispatch({ type: "feedLoaded", threadId: thread.id, thread, events: [] });
        rememberLastThread(s.solo, thread.id, thread.machineId);
        await client.request("turn.start", {
          threadId: thread.id,
          text,
          attachments: atts,
          ...(draftRoute ? { machineId: draftRoute } : {}),
        });
      } else if (s.activeThreadId) {
        try {
          const machineId = routeFor(s.activeThreadId);
          await client.request("turn.start", {
            threadId: s.activeThreadId,
            text,
            attachments: atts,
            ...(machineId ? { machineId } : {}),
          });
        } catch (e) {
          noteError(s.activeThreadId, e instanceof Error ? e.message : String(e));
          throw e;
        }
      }
    },

    async sendToThread(threadId: string, text: string, attachments?: OutgoingAttachment[]) {
      const machineId = routeFor(threadId);
      try {
        await client.request("turn.start", {
          threadId,
          text,
          attachments: attachments && attachments.length > 0 ? attachments : undefined,
          ...(machineId ? { machineId } : {}),
        });
      } catch (e) {
        noteError(threadId, e instanceof Error ? e.message : String(e));
        throw e;
      }
    },

    async steer(text: string) {
      const s = getState();
      if (!s.activeThreadId) return;
      try {
        const machineId = routeFor(s.activeThreadId);
        await client.request("turn.steer", {
          threadId: s.activeThreadId,
          text,
          ...(machineId ? { machineId } : {}),
        });
      } catch (e) {
        noteError(s.activeThreadId, e instanceof Error ? e.message : String(e));
        throw e;
      }
    },

    async interrupt() {
      const s = getState();
      if (!s.activeThreadId) return;
      const machineId = routeFor(s.activeThreadId);
      await client.request("turn.interrupt", {
        threadId: s.activeThreadId,
        ...(machineId ? { machineId } : {}),
      });
    },

    async respondApproval(approvalId: string, optionId: string) {
      const s = getState();
      if (!s.activeThreadId) return;
      dispatch({ type: "approvalPending", approvalId });
      try {
        const machineId = routeFor(s.activeThreadId);
        await client.request("approval.respond", {
          threadId: s.activeThreadId,
          approvalId,
          optionId,
          ...(machineId ? { machineId } : {}),
        });
      } catch (e) {
        noteError(s.activeThreadId, e instanceof Error ? e.message : String(e));
      }
    },

    setQuestionAnswers(requestId: string, answers: Record<string, string[]>) {
      dispatch({ type: "questionAnswer", requestId, answers });
    },

    async respondQuestion(requestId: string, answers: Record<string, string[]>) {
      const s = getState();
      if (!s.activeThreadId) return;
      dispatch({ type: "questionPending", requestId });
      try {
        const machineId = routeFor(s.activeThreadId);
        await client.request("question.respond", {
          threadId: s.activeThreadId,
          requestId,
          answers,
          ...(machineId ? { machineId } : {}),
        });
      } catch (e) {
        noteError(s.activeThreadId, e instanceof Error ? e.message : String(e));
      }
    },

    async setSettings(settings: ThreadSettings) {
      const s = getState();
      if (s.draft) {
        dispatch({ type: "draftSettings", agent: s.draft.agent, settings });
        rememberNewThreadSettings(s.draft.projectId, s.draft.agent, settings);
        return;
      }
      if (!s.activeThreadId) return;
      const cur = findThread(s, s.activeThreadId);
      if (cur) dispatch({ type: "threadUpserted", thread: { ...cur, settings } });
      try {
        const machineId = routeFor(s.activeThreadId);
        const thread = await client.request("thread.setSettings", {
          threadId: s.activeThreadId,
          settings,
          ...(machineId ? { machineId } : {}),
        });
        dispatch({ type: "threadUpserted", thread });
        rememberNewThreadSettings(thread.projectId, thread.agent, thread.settings);
      } catch {
        if (cur) dispatch({ type: "threadUpserted", thread: cur }); // roll back
      }
    },

    setDraftAgent(agent: Agent) {
      const s = getState();
      if (!s.draft || !s.hello) return;
      const info = s.hello.agents.find((a) => a.id === agent);
      const modelId = info?.defaultModel ?? info?.models[0]?.id ?? "";
      const model = info?.models.find((m) => m.id === modelId);
      const settings = {
        ...s.draft.settings,
        model: modelId,
        effort: effortForModel(model, undefined, agent === "claude"),
        wideContext: undefined,
        claudeChrome: undefined,
      };
      dispatch({
        type: "draftSettings",
        agent,
        settings,
      });
      rememberNewThreadSettings(s.draft.projectId, agent, settings);
    },

    async setThreadAgent(agent: Agent, threadId?: string) {
      // `threadId` is for the armed hand-back, which fires from a turn-boundary
      // effect rather than from the composer — by then the user may well have
      // opened something else, and the switch still belongs to the chat that
      // was armed.
      const target = threadId ?? getState().activeThreadId;
      return target ? switchThreadAgent(target, agent) : false;
    },

    async handToHermes(threadId: string) {
      const cur = findThread(getState(), threadId);
      if (!cur || cur.agent === "hermes") return true;
      const gateway = hermesGatewayId(cur);
      if (!gateway) return false;
      // A turn is in flight: the server refuses a mid-turn switch, and the
      // message being sent is a queued follow-up rather than a new turn. Arm
      // it — `applyArmedHermesSwaps` performs the switch at the boundary, so
      // the gateway is in place for the turn the follow-up runs on.
      if (cur.status !== "idle") {
        dispatch({ type: "armHermesSwap", threadId, hermesAgentId: gateway });
        return true;
      }
      return switchThreadAgent(threadId, "hermes");
    },

    applyArmedHermesSwaps() {
      const s = getState();
      for (const threadId of Object.keys(s.pendingHermes)) {
        const thread = findThread(s, threadId);
        // Gone, already back on Hermes, or handed somewhere else deliberately
        // while the turn ran — in every case the arming is spent.
        if (!thread || thread.agent === "hermes" || !hermesGatewayId(thread)) {
          dispatch({ type: "clearHermesSwap", threadId });
          continue;
        }
        if (thread.status !== "idle" || swapsInFlight.has(threadId)) continue;
        swapsInFlight.add(threadId);
        // Cleared only once the switch has actually landed. A queued follow-up
        // for this thread is held back for exactly as long as the arm stands,
        // and releasing it while the round trip was still out would run it on
        // the agent being handed away from.
        void switchThreadAgent(threadId, "hermes").finally(() => {
          swapsInFlight.delete(threadId);
          dispatch({ type: "clearHermesSwap", threadId });
        });
      }
    },

    async reviewThread(
      agent: Agent,
      settings: { model?: string; effort?: string; access?: Access },
      instructions?: string,
    ) {
      const s = getState();
      if (!s.activeThreadId || !s.hello) return;
      const info = s.hello.agents.find((a) => a.id === agent);
      // Profile-backed kinds (hermes, claudex) have no default — their "models"
      // are registry entries, so the server refuses a review without one.
      const model = settings.model ?? info?.defaultModel ?? info?.models[0]?.id;
      try {
        const machineId = routeFor(s.activeThreadId);
        await client.request("thread.review", {
          threadId: s.activeThreadId,
          agent,
          ...(model ? { model } : {}),
          ...(settings.effort ? { effort: settings.effort } : {}),
          ...(settings.access ? { access: settings.access } : {}),
          ...(instructions ? { instructions } : {}),
          ...(machineId ? { machineId } : {}),
        });
        // The reviewer lane and the running turn both arrive over the
        // thread.list broadcast + event stream; nothing to patch optimistically.
      } catch (e) {
        noteError(s.activeThreadId, e instanceof Error ? e.message : String(e));
        throw e;
      }
    },

    async startParley(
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
    ) {
      const s = getState();
      if (!s.activeThreadId || !s.hello) return;
      // Fill in each reviewer's default model — required for the profile-backed
      // kinds (hermes, claudex), whose "models" are registry entries.
      const specs = reviewers.map((r) => {
        const info = s.hello!.agents.find((a) => a.id === r.agent);
        const model = r.model ?? info?.defaultModel ?? info?.models[0]?.id;
        return {
          agent: r.agent,
          ...(model ? { model } : {}),
          ...(r.effort ? { effort: r.effort } : {}),
          ...(r.access ? { access: r.access } : {}),
          ...(r.name ? { name: r.name } : {}),
          ...(r.personaId ? { personaId: r.personaId } : {}),
          ...(r.personality ? { personality: r.personality } : {}),
        };
      });
      try {
        const machineId = routeFor(s.activeThreadId);
        await client.request("thread.parley.start", {
          threadId: s.activeThreadId,
          reviewers: specs,
          ...(opts.rounds ? { rounds: opts.rounds } : {}),
          ...(opts.execute ? { execute: true } : {}),
          ...(opts.instructions ? { instructions: opts.instructions } : {}),
          ...(machineId ? { machineId } : {}),
        });
        // Lanes, parley state and the running turns all arrive over the
        // thread.list broadcast + event stream; nothing to patch optimistically.
      } catch (e) {
        noteError(s.activeThreadId, e instanceof Error ? e.message : String(e));
        throw e;
      }
    },

    async savePersona(persona: ReviewerPersona) {
      await client.request("persona.save", { persona });
      // The identity broadcast refetches hello; refresh eagerly so the dialog
      // sees the save without waiting for the round trip.
      try {
        const hello = await client.request("hello", {});
        dispatch({ type: "hello", data: hello });
      } catch {
        /* the broadcast will land it */
      }
    },

    async deletePersona(personaId: string) {
      await client.request("persona.delete", { personaId });
      try {
        const hello = await client.request("hello", {});
        dispatch({ type: "hello", data: hello });
      } catch {
        /* the broadcast will land it */
      }
    },

    async addProject(path: string, machineId?: string) {
      const project = await client.request("project.create", {
        path,
        ...(machineId ? { machineId } : {}),
      });
      // A workspace created on a server lives in THEIR catalog and never in our
      // project list, so refreshing ours would leave the draft below pointing
      // at a workspace this side has never heard of. Waiting on the relayed
      // broadcast instead would race the draft.
      const isServer =
        !!machineId && getState().servers.some((s) => s.machineId === machineId);
      if (isServer && machineId) {
        await refreshServerCatalog(machineId).catch(() => undefined);
      } else {
        await refreshProjects();
      }
      dispatch({
        type: "openDraft",
        draft: defaultDraft(getState(), project.id, machineId),
      });
    },

    async deleteProject(projectId: string) {
      await client.request("project.delete", { projectId }).catch(() => undefined);
      forgetNewThreadSettings(projectId);
      try {
        const key = lastProjectKey(getState().solo);
        const remembered = JSON.parse(localStorage.getItem(key) ?? "null");
        if (remembered?.projectId === projectId) localStorage.removeItem(key);
      } catch {
        // A malformed convenience value should not block project removal.
      }
      dispatch({ type: "projectDeleted", projectId });
    },

    async deleteThread(threadId: string, projectId: string) {
      const machineId = routeFor(threadId);
      await client
        .request("thread.delete", { threadId, ...(machineId ? { machineId } : {}) })
        .catch(() => undefined);
      const solo = getState().solo;
      if (loadLastThread(solo)?.threadId === threadId) forgetLastThread(solo);
      dispatch({ type: "threadDeleted", threadId, projectId });
    },

    async renameThread(threadId: string, title: string) {
      const machineId = routeFor(threadId);
      const thread = await client.request("thread.rename", {
        threadId,
        title,
        ...(machineId ? { machineId } : {}),
      });
      dispatch({ type: "threadUpserted", thread });
    },

    async setThreadSettled(threadId: string, settled: boolean) {
      const machineId = routeFor(threadId);
      let thread;
      try {
        thread = await client.request("thread.setSettled", {
          threadId,
          settled,
          ...(machineId ? { machineId } : {}),
        });
      } catch (err) {
        // The row's `canSettle` guard covers the steady state, but a turn can
        // start between the render and the click, and the server rejects a
        // settle on a busy thread. Say so — the alternative is a button that
        // silently does nothing.
        const id = noticeSeq++;
        dispatch({
          type: "noticeAdd",
          notice: {
            id,
            threadId,
            title: settled ? "Couldn't settle that chat" : "Couldn't bring that chat back",
            body: err instanceof Error ? err.message : String(err),
          },
        });
        setTimeout(() => dispatch({ type: "noticeDismiss", id }), 8000);
        return;
      }
      // Only after the server agrees: parking is an acknowledgement, so the
      // unread marker goes too (it outranks settled and would otherwise pull
      // the row straight back out). Clearing it BEFORE the request would
      // throw the marker away for good if the request then failed.
      if (settled) dispatch({ type: "attentionClear", threadId });
      dispatch({ type: "threadUpserted", thread });
      // Settling the chat you are READING must move you on: the open chat is
      // exempt from the shelf (threadSettled rule 0), so without this the row
      // sat where it was looking un-settled — until you clicked another chat
      // and the old one "vanished" into the collapsed shelf. Land on the next
      // live chat in the same project (sidebar order: newest-created first),
      // or on a fresh draft when the shelf just swallowed the last one.
      const s = getState();
      if (settled && s.activeThreadId === threadId) {
        const ctx = { attention: s.attention, activeThreadId: null };
        const autoSettleDays = getSidebarPrefs().autoSettleDays;
        const now = Date.now();
        const next = (s.threads[thread.projectId] ?? [])
          // `s` predates the upsert above, so exclude the just-settled chat
          // by id rather than trusting its settledAt to have landed.
          .filter(
            (t) => t.id !== threadId && !threadSettled(ctx, t, autoSettleDays, now),
          )
          .sort(
            (a, b) =>
              (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0) ||
              (a.id < b.id ? 1 : a.id > b.id ? -1 : 0),
          )[0];
        if (next) await selectThread(next.id);
        else
          dispatch({
            type: "openDraft",
            draft: defaultDraft(s, thread.projectId, thread.machineId),
          });
      }
    },

    async setThreadFavorite(threadId: string, favorite: boolean) {
      const machineId = routeFor(threadId);
      const thread = await client.request("thread.setFavorite", {
        threadId,
        favorite,
        ...(machineId ? { machineId } : {}),
      });
      dispatch({ type: "threadUpserted", thread });
    },

    threadPreview(threadId: string) {
      // Routed by the thread's owning machine, exactly like rename/delete: the
      // backend forwards the request to the peer when machineId names one.
      const machineId = routeFor(threadId);
      return client.request("thread.preview", {
        threadId,
        ...(machineId ? { machineId } : {}),
      });
    },

    async searchThreads(query: string, threadIds: string[]) {
      // One request per owning Threadknot keeps full transcripts on their machines
      // while still making the fleet-wide sidebar search feel like one index.
      const grouped = new Map<string | undefined, string[]>();
      for (const threadId of threadIds) {
        const machineId = routeFor(threadId);
        const group = grouped.get(machineId) ?? [];
        group.push(threadId);
        grouped.set(machineId, group);
      }
      const results = await Promise.all(
        [...grouped].map(async ([machineId, ids]) => {
          try {
            const result = await client.request("thread.search", {
              query,
              threadIds: ids,
              ...(machineId ? { machineId } : {}),
            });
            return result.threadIds;
          } catch {
            // One offline/outdated peer should not erase matches returned by
            // this machine or the rest of the fleet.
            return [];
          }
        }),
      );
      return results.flat();
    },

    async indexedSearchThreads(query: string, threadIds: string[]) {
      const grouped = new Map<string | undefined, string[]>();
      for (const id of threadIds) {
        const machine = routeFor(id);
        const ids = grouped.get(machine) ?? [];
        ids.push(id);
        grouped.set(machine, ids);
      }
      const replies = await Promise.allSettled([...grouped].map(([machineId, ids]) =>
        client.request("thread.indexedSearch", { query, threadIds: ids, ...(machineId ? { machineId } : {}) }),
      ));
      const answered = replies.flatMap((r) => r.status === "fulfilled" ? [r.value] : []);
      if (replies.length && !answered.length) throw new Error("Conversation search is unavailable. Showing title matches.");
      const errors = answered.flatMap((r) => r.index.error ? [r.index.error] : []);
      if (answered.length < replies.length) errors.push("Some machines could not be searched");
      return {
        results: answered.flatMap((r) => r.results).sort((a, b) => b.score - a.score).slice(0, 60),
        index: {
          ready: answered.every((r) => r.index.ready),
          indexedThreads: answered.reduce((n, r) => n + r.index.indexedThreads, 0),
          totalThreads: answered.reduce((n, r) => n + r.index.totalThreads, 0),
          error: errors.join("; ") || null,
        },
      };
    },

    async smartSearchThreads(query: string, threadIds: string[], model: string) {
      // Same fan-out as searchThreads: each owning Threadknot ranks its own
      // transcripts, and the lists are merged by score here.
      const grouped = new Map<string | undefined, string[]>();
      for (const threadId of threadIds) {
        const machineId = routeFor(threadId);
        const group = grouped.get(machineId) ?? [];
        group.push(threadId);
        grouped.set(machineId, group);
      }
      const settled = await Promise.all(
        [...grouped].map(async ([machineId, ids]) => {
          try {
            const result = await client.request("thread.smartSearch", {
              query,
              threadIds: ids,
              model,
              ...(machineId ? { machineId } : {}),
            });
            return { ok: true as const, ...result };
          } catch (e) {
            return { ok: false as const, error: e };
          }
        }),
      );
      const answered = settled.filter((r) => r.ok);
      if (answered.length === 0) {
        const first = settled.find((r) => !r.ok);
        throw first && "error" in first ? first.error : new Error("search failed");
      }
      const results = answered
        .flatMap((r) => r.results)
        .sort((a, b) => b.score - a.score);
      return {
        results,
        rankedByModel: answered.some((r) => r.rankedByModel),
      };
    },

    listDir(path?: string, machineId?: string) {
      return client.request("fs.listDir", {
        ...(path ? { path } : {}),
        ...(machineId ? { machineId } : {}),
      });
    },

    mkdir(path: string, machineId?: string) {
      return client.request("fs.mkdir", {
        path,
        ...(machineId ? { machineId } : {}),
      });
    },

    fsTree(projectId: string, machineId?: string) {
      return client.request("fs.tree", {
        projectId,
        ...route(machineId ?? projectRoute(projectId)),
      });
    },

    fsRead(projectId: string, path: string, machineId?: string) {
      return client.request("fs.read", {
        projectId,
        path,
        ...route(machineId ?? projectRoute(projectId)),
      });
    },

    async attachRoot(workspaceId: string, machineId: string, path: string) {
      const { project } = await client.request("workspace.attachRoot", {
        workspaceId,
        machineId,
        path,
      });
      await refreshProjects();
      return project;
    },

    async detachRoot(workspaceId: string, machineId: string, projectId: string) {
      await client.request("workspace.detachRoot", { workspaceId, machineId, projectId });
      await refreshProjects();
    },

    async listArtifacts(projectId: string) {
      const { artifacts } = await client.request("artifacts.list", {
        projectId,
        ...route(projectRoute(projectId)),
      });
      dispatch({ type: "artifacts", projectId, artifacts });
      return artifacts;
    },

    async deleteArtifact(artifactId: string) {
      // Server broadcasts state.changed("artifacts") so every client refreshes.
      const s = getState();
      let owner: string | undefined;
      for (const pid of Object.keys(s.artifacts)) {
        if (s.artifacts[pid].some((a) => a.id === artifactId)) {
          owner = projectRoute(pid);
          break;
        }
      }
      await client.request("artifacts.delete", { artifactId, ...route(owner) });
    },

    scanPorts() {
      return client.request("ports.scan", {});
    },

    getDictationSettings() {
      return client.request("dictation.settings.get", {});
    },

    async saveDictationSettings(input) {
      const settings = await client.request("dictation.settings.save", input);
      // Capability rides hello, so make the mic appear/disappear immediately
      // instead of waiting for the identity broadcast to round-trip.
      const hello = await client.request("hello", {});
      dispatch({ type: "hello", data: hello });
      return settings;
    },

    getVoiceSettings() {
      return client.request("voice.settings.get", {});
    },

    async saveVoiceSettings(input) {
      const settings = await client.request("voice.settings.save", input);
      // Capability rides hello, so make the voice button appear/disappear
      // immediately instead of waiting for the identity broadcast.
      const hello = await client.request("hello", {});
      dispatch({ type: "hello", data: hello });
      return settings;
    },

    async testVoice() {
      const { subscription, scoped } = await client.request("voice.test", {});
      return { subscription, scoped };
    },

    async listVoiceModels() {
      const { models } = await client.request("voice.models.list", {});
      return models;
    },

    searchVoices(query) {
      return client.request("voice.voices.search", query);
    },

    getVoiceDefaults() {
      return client.request("voice.voiceSettings.default", {});
    },

    getVoiceLocalUsage() {
      return client.request("voice.usage.get", {});
    },

    async previewVoice(voiceId, previewUrl) {
      await client.request("voice.preview", {
        ...(voiceId ? { voiceId } : {}),
        ...(previewUrl ? { previewUrl } : {}),
      });
    },

    async stopVoicePreview() {
      await client.request("voice.preview.stop", {});
    },

    async startVoiceSession(threadId) {
      const { sessionId } = await client.request("voice.session.start", { threadId });
      dispatch({ type: "voiceOpen", open: true });
      return sessionId;
    },

    async stopVoiceSession(sessionId) {
      await client.request("voice.session.stop", { sessionId });
    },

    async setVoiceMuted(sessionId, muted) {
      await client.request("voice.mute", { sessionId, muted });
    },

    async interruptVoice(sessionId) {
      await client.request("voice.interrupt", { sessionId });
    },

    async startDictation() {
      const { recordingId } = await client.request("dictation.start", {});
      return recordingId;
    },

    async stopDictation(recordingId: string) {
      const { text } = await client.request("dictation.stop", { recordingId });
      return text;
    },

    stopDictationLive(recordingId: string) {
      return client.request("dictation.stop", { recordingId });
    },

    async cancelDictation(recordingId: string) {
      await client.request("dictation.cancel", { recordingId });
    },

    async transcribeClip(audio: string, mime: string) {
      const { text } = await client.request("speech.transcribe", { audio, mime });
      return text;
    },

    refreshGitRepos,

    gitStatus(repoId: string) {
      return client.request("git.status", { repoId, ...route(repoRoute(repoId)) });
    },

    gitDiff(repoId: string, path: string, scope: "staged" | "worktree" | "untracked") {
      return client.request("git.diff", { repoId, path, scope, ...route(repoRoute(repoId)) });
    },

    gitStage(repoId: string, paths: string[]) {
      return client.request("git.stage", { repoId, paths, ...route(repoRoute(repoId)) });
    },

    gitUnstage(repoId: string, paths: string[]) {
      return client.request("git.unstage", { repoId, paths, ...route(repoRoute(repoId)) });
    },

    gitDiscard(repoId: string, paths: string[]) {
      return client.request("git.discard", { repoId, paths, ...route(repoRoute(repoId)) });
    },

    gitCommit(repoId: string, message: string) {
      return client.request("git.commit", { repoId, message, ...route(repoRoute(repoId)) });
    },

    gitBranches(repoId: string) {
      return client.request("git.branches", { repoId, ...route(repoRoute(repoId)) });
    },

    gitCheckout(repoId: string, branch: string, create?: boolean) {
      return client.request("git.checkout", {
        repoId,
        branch,
        ...(create ? { create } : {}),
        ...route(repoRoute(repoId)),
      });
    },

    gitLog(repoId: string, opts = {}) {
      return client.request("git.log", { repoId, ...opts, ...route(repoRoute(repoId)) });
    },

    gitShow(repoId: string, hash: string) {
      return client.request("git.show", { repoId, hash, ...route(repoRoute(repoId)) });
    },

    gitCommitDiff(repoId: string, hash: string, path: string, origPath?: string) {
      return client.request("git.commitDiff", {
        repoId,
        hash,
        path,
        ...(origPath ? { origPath } : {}),
        ...route(repoRoute(repoId)),
      });
    },

    gitPush(repoId: string) {
      return client.request("git.push", { repoId, ...route(repoRoute(repoId)) });
    },

    gitPull(repoId: string) {
      return client.request("git.pull", { repoId, ...route(repoRoute(repoId)) });
    },

    gitCommitMany(payload) {
      return client.request("git.commitMany", {
        ...payload,
        ...route(projectRoute(payload.projectId)),
      });
    },

    gitCheckoutMany(projectId: string, repoIds: string[], branch: string) {
      return client.request("git.checkoutMany", {
        projectId,
        repoIds,
        branch,
        ...route(projectRoute(projectId)),
      });
    },

    gitPr(repoId: string, title?: string, body?: string) {
      return client.request("git.pr", {
        repoId,
        ...(title ? { title, body } : {}),
        ...route(repoRoute(repoId)),
      });
    },

    async refreshTerminals(projectId: string) {
      const owner = route(projectRoute(projectId));
      const { terms } = await client.request("term.list", { projectId, ...owner });
      dispatch({ type: "terminals", projectId, terminals: terms });
    },

    async createTerminal(projectId: string, name?: string) {
      const owner = route(projectRoute(projectId));
      const term = await client.request("term.create", {
        projectId,
        ...(name ? { name } : {}),
        ...owner,
      });
      const { terms } = await client.request("term.list", { projectId, ...owner });
      dispatch({ type: "terminals", projectId, terminals: terms });
      return term;
    },

    async renameTerminal(termId: string, name: string) {
      // Server broadcasts state.changed("terminals") → refreshTerminals runs.
      await client.request("term.rename", { termId, name, ...route(termRoute(termId)) });
    },

    async deleteTerminal(termId: string) {
      // Server broadcasts state.changed("terminals") → refreshTerminals runs.
      await client
        .request("term.delete", { termId, ...route(termRoute(termId)) })
        .catch(() => undefined);
    },

    async refreshUsage() {
      await client.request("usage.refresh", {}).catch(() => undefined);
    },

    async fetchChangelog() {
      const { entries, notes } = await client.request("app.changelog", {});
      return { entries: entries ?? [], notes: notes ?? [] };
    },

    async refreshSchedules() {
      const { schedules } = await client.request("schedule.list", {});
      dispatch({ type: "schedules", schedules });
    },

    async createSchedule(payload) {
      const schedule = await client.request("schedule.create", payload);
      dispatch({ type: "schedules", schedules: [schedule, ...getState().schedules] });
      return schedule;
    },

    async updateSchedule(payload) {
      const schedule = await client.request("schedule.update", payload);
      dispatch({
        type: "schedules",
        schedules: getState().schedules.map((s) => (s.id === schedule.id ? schedule : s)),
      });
      return schedule;
    },

    async deleteSchedule(scheduleId) {
      await client.request("schedule.delete", { scheduleId }).catch(() => undefined);
      dispatch({
        type: "schedules",
        schedules: getState().schedules.filter((s) => s.id !== scheduleId),
      });
    },

    async runSchedule(scheduleId) {
      const { threadId } = await client.request("schedule.run", { scheduleId });
      return threadId;
    },

    async refreshBosuns() {
      const { bosuns } = await client.request("bosun.list", {});
      dispatch({ type: "bosuns", bosuns: bosuns ?? [] });
    },

    async createBosun(payload) {
      const bosun = await client.request("bosun.create", payload);
      dispatch({ type: "bosuns", bosuns: [...getState().bosuns, bosun] });
      return bosun;
    },

    async updateBosun(payload) {
      const bosun = await client.request("bosun.update", payload);
      dispatch({
        type: "bosuns",
        bosuns: getState().bosuns.map((b) => (b.id === bosun.id ? bosun : b)),
      });
      return bosun;
    },

    async deleteBosun(bosunId) {
      await client.request("bosun.delete", { bosunId });
      dispatch({
        type: "bosuns",
        bosuns: getState().bosuns.filter((b) => b.id !== bosunId),
      });
    },

    async runBosun(bosunId) {
      return client.request("bosun.run", { bosunId });
    },

    async testLookout(bosunId, lookout) {
      return client.request("bosun.lookout.test", { bosunId, lookout });
    },

    async loadBosunLedger(limit = 200) {
      const { wakes } = await client.request("bosun.ledger", { limit });
      dispatch({ type: "bosunLedger", wakes: wakes ?? [] });
      return wakes ?? [];
    },

    async refreshInbox() {
      const inbox = await client.request("inbox.list", { limit: 300 });
      dispatch({ type: "inbox", inbox });
      // Whatever arrived for the chat already on screen was seen as it
      // happened; only an app in the background leaves it unread.
      const s = getState();
      const open = s.activeThreadId;
      if (
        open &&
        document.visibilityState === "visible" &&
        inbox.entries.some((e) => !e.readAt && e.threadId === open)
      ) {
        void markInboxRead({ threadId: open }).catch(() => undefined);
      }
      reportBadge(inbox.unread);
    },

    markInboxRead,

    async refreshBosunTasks() {
      const { tasks } = await client.request("bosun.task.list", { includeClosed: true });
      dispatch({ type: "bosunTasks", tasks: tasks ?? [] });
      return tasks ?? [];
    },

    async updateTask(payload) {
      touchTask(payload.taskId);
      const task = await client.request("bosun.task.update", payload);
      dispatch({ type: "bosunTaskUpserted", task });
      // Again once the server has written its history, so the change itself
      // doesn't read as the Bosun replying.
      touchTask(payload.taskId);
      return task;
    },

    async workTask(taskId, instruction) {
      touchTask(taskId);
      const { threadId } = await client.request("bosun.task.work", {
        taskId,
        ...(instruction?.trim() ? { instruction: instruction.trim() } : {}),
      });
      // The thread may be brand new; the server's state.changed refreshes the
      // list, and thread.get below works before that lands.
      await selectThreadRouted(threadId, routeFor(threadId));
      touchTask(taskId);
      void client
        .request("bosun.task.list", { includeClosed: true })
        .then(({ tasks }) => dispatch({ type: "bosunTasks", tasks: tasks ?? [] }))
        .catch(() => undefined);
      return threadId;
    },

    async createTask(payload) {
      const task = await client.request("bosun.task.create", payload);
      dispatch({ type: "bosunTaskUpserted", task });
      return task;
    },

    async deleteTask(taskId) {
      await client.request("bosun.task.delete", { taskId });
      dispatch({ type: "bosunTaskRemoved", taskId });
    },

    async closeTaskInOrbit(taskId) {
      return client.request("bosun.task.orbitClose", { taskId });
    },

    async getPlan(date) {
      return client.request("bosun.plan.get", date ? { date } : {});
    },

    async setPlan(date, blocks) {
      return client.request("bosun.plan.set", { date, blocks });
    },

    async draftPlan(date, instruction) {
      return client.request("bosun.plan.draft", {
        date,
        ...(instruction?.trim() ? { instruction: instruction.trim() } : {}),
      });
    },

    openTask(taskId) {
      dispatch({ type: "openTask", taskId });
      const solo = getState().solo;
      if (taskId === TASK_REVIEW_ID || taskId === TASK_TODAY_ID || taskId === INBOX_ID) {
        // A page, not a task: nothing to remember or put in Recent.
      } else if (taskId) {
        rememberLastTask(solo, taskId);
        touchTask(taskId);
      } else {
        forgetLastTask(solo);
      }
    },

    async threadTail(threadId, limit = 150) {
      return client.request("thread.get", { threadId, machineId: routeFor(threadId), limit });
    },

    async answerThreadQuestion(threadId, requestId, answers) {
      const machineId = routeFor(threadId);
      const taskId = findThread(getState(), threadId)?.origin?.taskId;
      if (taskId) touchTask(taskId);
      await client.request("question.respond", {
        threadId,
        requestId,
        answers,
        ...(machineId ? { machineId } : {}),
      });
      // Mirror the feed when this thread is also the one on screen.
      if (getState().activeThreadId === threadId) dispatch({ type: "questionAnswer", requestId, answers });
    },

    async bosunWebhookUrl(bosunId, lookoutId) {
      const { url } = await client.request("bosun.webhook.url", { bosunId, lookoutId });
      return url;
    },

    async archiveThread(threadId: string, projectId: string) {
      const machineId = routeFor(threadId);
      await client
        .request("thread.archive", { threadId, ...(machineId ? { machineId } : {}) })
        .catch(() => undefined);
      const solo = getState().solo;
      if (loadLastThread(solo)?.threadId === threadId) forgetLastThread(solo);
      dispatch({ type: "threadDeleted", threadId, projectId });
      // The archive now lives on the thread's owning machine — refresh that
      // machine's list (machineId is already the routed owner, or undefined).
      void refreshArchives(machineId);
    },

    refreshArchives,

    async restoreArchive(archiveId: string, machineId?: string) {
      const routed = remoteMachineId(getState(), machineId);
      const { thread } = await client.request(
        "archive.restore",
        routed ? { archiveId, machineId: routed } : { archiveId },
      );
      // Refresh the sidebar lists so the restored thread shows up in place.
      // refreshProjects covers local projects; the explicit refreshThreads
      // (routed) covers a remote project the fleet view doesn't hold locally.
      await refreshProjects();
      await refreshThreads(thread.projectId, routed);
      void refreshArchives(machineId);
      // Navigate with the known route, not routeFor: the refreshed thread list
      // above may not be committed to React state yet, and a remote restore's
      // thread.get must go to the owning machine or navigation fails.
      await selectThreadRouted(thread.id, routed);
    },

    async deleteArchive(archiveId: string, machineId?: string) {
      const routed = remoteMachineId(getState(), machineId);
      // Let the delete reject so the row can surface offline/permission errors.
      await client.request(
        "archive.delete",
        routed ? { archiveId, machineId: routed } : { archiveId },
      );
      // A refresh hiccup must not mask a delete that already succeeded.
      await refreshArchives(machineId).catch(() => undefined);
    },

    async getArchiveDir() {
      const { archiveDir } = await client.request("settings.get", {});
      return archiveDir;
    },

    async setArchiveDir(path: string) {
      const { archiveDir } = await client.request("settings.set", { archiveDir: path });
      return archiveDir;
    },

    refreshUpdate,

    async checkForUpdate() {
      // Returns immediately; the server fetches in the background and
      // broadcasts the `updates` scope when it has an answer. A synchronous
      // fetch can outlast the client's request timeout.
      await client.request("git.selfUpdateCheck", {}).catch(() => undefined);
    },

    async updateStatusFor(machineId?: string) {
      return client.request(
        "git.selfUpdateStatus",
        machineId ? { machineId } : {},
      );
    },

    /** `chain` hands the machine the whole job: pull, rebuild, restart. It then
     *  resolves when the run is claimed rather than when it ends, exactly like
     *  rebuildUpdate below, since the build inside it takes minutes. `force`
     *  carries the same consent the restart button asks for, since the restart
     *  at the end of the chain is the one that interrupts live threads. */
    async pullUpdate(machineId?: string, chain?: boolean, force?: boolean) {
      await client.request("git.selfUpdatePull", {
        ...(machineId ? { machineId } : {}),
        ...(chain ? { chain } : {}),
        ...(chain && force ? { force } : {}),
      });
      if (!machineId) void refreshUpdate().catch(() => undefined);
    },

    async rebuildUpdate(machineId?: string) {
      // Resolves when the build is claimed, not when it finishes: a release
      // compile takes minutes and the request timeout is 30s. Progress and the
      // final verdict arrive on the `updates` broadcast.
      await client.request("git.selfUpdateRebuild", machineId ? { machineId } : {});
      if (!machineId) void refreshUpdate().catch(() => undefined);
    },

    async restartUpdate(machineId?: string, force?: boolean) {
      await client.request("git.selfUpdateRestart", {
        ...(machineId ? { machineId } : {}),
        ...(force ? { force } : {}),
      });
    },

    /** The release-channel counterpart of `pullUpdate`'s chain: download the
     *  published build, install it over this copy, relaunch. Resolves when the
     *  run is claimed, not when it lands — the download alone outlives the
     *  request timeout. `force` carries the same consent the restart button
     *  asks for, since this ends by stopping the app. */
    async installUpdate(machineId?: string, force?: boolean) {
      await client.request("git.selfUpdateInstall", {
        ...(machineId ? { machineId } : {}),
        ...(force ? { force } : {}),
      });
      if (!machineId) void refreshUpdate().catch(() => undefined);
    },

    async setUpdateChannel(channel: "release" | "source" | "auto", machineId?: string) {
      await client.request("git.selfUpdateSetChannel", {
        channel,
        ...(machineId ? { machineId } : {}),
      });
      if (!machineId) void refreshUpdate().catch(() => undefined);
    },

    async setUpdateRepoPath(path: string, machineId?: string) {
      await client.request("git.selfUpdateSetRepoPath", {
        path,
        ...(machineId ? { machineId } : {}),
      });
      if (!machineId) void refreshUpdate().catch(() => undefined);
    },
  };
}

/**
 * Coalesce repeated refreshes of the same key into one trailing call.
 *
 * A running turn nudges "threads changed" at every status transition — dozens
 * of times per turn, and more with several agents working at once. Each nudge
 * is cheap on its own, but firing them all keeps the socket busy competing
 * with the replay the user is waiting on. One refresh per burst says the same
 * thing.
 */
function coalesced(delayMs: number): (key: string, run: () => void) => void {
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  return (key, run) => {
    const existing = timers.get(key);
    if (existing) clearTimeout(existing);
    timers.set(
      key,
      setTimeout(() => {
        timers.delete(key);
        run();
      }, delayMs),
    );
  };
}

const FEED_ONLY_KEYS = new Set<keyof AppState>([
  "feed",
  "feedThreadId",
  "feedLoading",
  "feedEvents",
  "feedBefore",
  "feedOlderLoading",
  "lastSeq",
]);
const NON_FEED_KEYS = (Object.keys(initialState) as Array<keyof AppState>).filter(
  (key) => !FEED_ONLY_KEYS.has(key),
);

function sameNonFeedState(a: AppState, b: AppState): boolean {
  return NON_FEED_KEYS.every((key) => Object.is(a[key], b[key]));
}

/** Legacy copy for events received from a peer that predates server-composed
 * notification previews. */
function legacyNoticeBody(frame: EventFrame): string | null {
  if (frame.seq < 0) return null; // deltas / local-only errors
  switch (frame.event.kind) {
    case "turn_completed":
      return "Done";
    case "error":
      return "Failed";
    case "approval_request":
      return "Approval needed";
    case "question_request":
      return "Question waiting";
    default:
      return null;
  }
}

let noticeSeq = 1;

/**
 * Traycer-style suppression: viewing the thread with the window focused →
 * silence; every other state → system notification on top of the toast/chime.
 * A focused Threadknot window may be showing a different project or chat, which
 * still needs an OS-level alert rather than an easy-to-miss in-app toast.
 */
function maybeNotify(
  frame: EventFrame,
  state: AppState,
  dispatch: React.Dispatch<Action>,
  actions: ThreadknotActions,
) {
  const legacyBody = legacyNoticeBody(frame);
  if (!frame.notice && !legacyBody) return;
  const prefs = getNotifyPrefs();
  if (!prefs.enabled) return;
  const evThread = findThread(state, frame.threadId);
  if (evThread && !isAgentVisible(evThread.agent)) return;
  // Per-client workspace subscriptions: two people sharing one Threadknot each
  // narrow this to their own work, and neither hears the other's agents.
  if (!wantsWorkspace(prefs, workspaceIdForProject(state, evThread?.projectId))) return;
  // Solo window: only announce its own project. Fleet window: stay quiet
  // about projects that have a dedicated solo window watching them.
  if (state.solo && evThread?.projectId !== state.solo) return;
  if (!state.solo && evThread && hasSoloWindow(evThread.projectId)) return;
  const focused = isWindowFocused();
  const viewing = state.activeThreadId === frame.threadId;
  if (state.isTauri) {
    void import("@tauri-apps/api/core")
      .then(({ invoke }) =>
        invoke("debug_note", {
          msg: `maybeNotify focused=${focused} viewing=${viewing} hasFocus=${document.hasFocus()} hidden=${document.hidden}`,
        }),
      )
      .catch(() => undefined);
  }
  if (focused && viewing) return;

  const thread = findThread(state, frame.threadId);
  const detailed = prefs.previews ? frame.notice : undefined;
  const title =
    stripTitleMarks(detailed?.title) || displayTitle(thread) || "Threadknot";
  const body = detailed?.body || legacyBody || "Update available";
  // Inside the mobile shell the server pushes the same moment through Expo —
  // chime/vibrate/system-notify here would double up. Keep only the toast.
  const native = isNativeShell();
  if (prefs.sound && !native) chime();
  if (!native) vibrate();
  if (!native) {
    void showSystemNotification(title, body, {
      isTauri: state.isTauri,
      onClick: () => {
        revealThreadWorkspace();
        void actions.selectThread(frame.threadId);
      },
    });
  }
  const id = noticeSeq++;
  dispatch({ type: "noticeAdd", notice: { id, threadId: frame.threadId, title, body } });
  setTimeout(() => dispatch({ type: "noticeDismiss", id }), 8000);
}

/**
 * Keeps the toast stack below the header row. Header height varies by skin and
 * layout, so it is measured; a stacked workspace panel's head sits lower down
 * the window and doesn't count.
 */
function useToastStackTop(visible: boolean) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (!visible) return;
    const place = () => {
      const heads = document.querySelectorAll(".thread-head, .workspace-head");
      const bottom = Array.from(heads, (head) => head.getBoundingClientRect())
        .filter((r) => r.width > 0 && r.top < window.innerHeight / 3)
        .reduce((max, r) => Math.max(max, r.bottom), 0);
      ref.current?.style.setProperty("--toast-top", `${Math.round(bottom) + 8}px`);
    };
    place();
    window.addEventListener("resize", place);
    return () => window.removeEventListener("resize", place);
  }, [visible]);
  return ref;
}

export default function App() {
  const [state, baseDispatch] = useReducer(reducer, initialState);
  // Every commit in this app is caused by an action landing here, so the render
  // tracer names the cause by watching dispatch. Identity-stable, and the exact
  // same function when tracing is off.
  const dispatch = useMemo(() => traceDispatch(baseDispatch), [baseDispatch]);
  const toastStackRef = useToastStackTop(state.notices.length > 0);
  const [showNewWorkspace, setShowNewWorkspace] = useState(false);
  /** Non-null → the folder browser is open for a new workspace, on this
   *  machine (machineId undefined) or on a peer. */
  const [picker, setPicker] = useState<{ machineId?: string; label?: string } | null>(null);
  const [showSchedules, setShowSchedules] = useState(false);
  /** Null = closed; `startNew` opens straight onto the create form. */
  const [bosunPanel, setBosunPanel] = useState<{ startNew: boolean } | null>(null);
  /** This origin needs a credential this browser does not have. Not an error
   *  state, so it is kept out of `conn` — it is the first step of setup. */
  const [needsPairing, setNeedsPairing] = useState(false);

  const stateRef = useRef(state);
  stateRef.current = state;
  bindTraceStore({ dispatch, getState: () => stateRef.current });

  const client = useMemo(() => new ThreadknotClient(), []);
  const actions = useMemo(
    () => makeActions(client, dispatch, () => stateRef.current),
    [client],
  );
  const actionsRef = useRef(actions);
  actionsRef.current = actions;

  // Unread completion markers survive a refresh and stay synchronized between
  // Threadknot's fleet and solo windows. They remain local to this browser/device.
  useEffect(() => persistThreadAttention(state.attention), [state.attention]);

  // Queued follow-ups belong to their thread, not to the currently visible
  // composer. Once that thread settles, release exactly one as a normal turn.
  // The in-flight guard covers the small window before turn_started arrives.
  const queuedSendRef = useRef(new Set<string>());
  useEffect(() => {
    for (const [threadId, messages] of Object.entries(state.queuedMessages)) {
      const thread = findThread(state, threadId);
      if (!thread || messages.length === 0) continue;
      if (queuedSendRef.current.has(threadId)) {
        if (thread.status !== "idle") queuedSendRef.current.delete(threadId);
        continue;
      }
      if (thread.status !== "idle") continue;
      // A hand-back to Hermes armed for this thread runs at the same boundary
      // and has to land first: releasing the follow-up now would run it on the
      // agent the user just took it away from. The arm clears once the switch
      // is on the server, which brings this effect straight back.
      if (state.pendingHermes[threadId]) continue;

      const message = messages[0];
      queuedSendRef.current.add(threadId);
      dispatch({ type: "clearQueuedMessage", threadId });
      void actions.sendToThread(threadId, message.text, message.attachments).catch(() => {
        dispatch({
          type: "queueMessage",
          threadId,
          text: message.text,
          attachments: message.attachments,
          front: true,
        });
        queuedSendRef.current.delete(threadId);
      });
    }
  }, [actions, state.queuedMessages, state.threads, state.pendingHermes]);
  useEffect(() => {
    const onStorage = (event: StorageEvent) => {
      if (event.key === LS_THREAD_ATTENTION) {
        dispatch({ type: "attentionSync", attention: loadThreadAttention() });
      }
      // Notification prefs are cached for a stable React snapshot; another
      // window (a solo window, another tab) may have just rewritten them.
      if (event.key?.startsWith("threadknot.notify") || event.key === "threadknot.soundOff") {
        invalidateNotifyPrefs();
      }
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, []);

  useEffect(() => {
    let cancelled = false;
    let stopFocusTracking: (() => void) | undefined;
    const coalesce = coalesced(200);
    const pendingStreamEvents: AgentEventAction[] = [];
    let streamRaf: number | null = null;
    let streamScrollTimer: number | null = null;
    const flushStreamEvents = (force = false): void => {
      if (streamRaf !== null) window.cancelAnimationFrame(streamRaf);
      streamRaf = null;
      // Conversation scrolling gets the frame budget. Token deltas can wait a
      // fraction of a second without losing ordering; boundary events still
      // force an immediate flush below.
      if (!force && document.querySelector(".feed-scroll.is-user-scrolling")) {
        if (streamScrollTimer === null) {
          streamScrollTimer = window.setTimeout(() => {
            streamScrollTimer = null;
            flushStreamEvents();
          }, 50);
        }
        return;
      }
      if (streamScrollTimer !== null) {
        window.clearTimeout(streamScrollTimer);
        streamScrollTimer = null;
      }
      if (pendingStreamEvents.length === 0) return;
      const events = pendingStreamEvents.splice(0, pendingStreamEvents.length);
      dispatch({ type: "agentEvents", events });
    };
    const queueStreamEvent = (event: AgentEventAction) => {
      pendingStreamEvents.push(event);
      if (streamRaf === null && streamScrollTimer === null) {
        streamRaf = window.requestAnimationFrame(() => flushStreamEvents());
      }
    };

    // Read-aloud: the last assistant text of each thread's current turn,
    // spoken when that turn completes in the thread this window is showing.
    readAloud.attach((type, payload) => client.request(type, payload));
    const replyText = new Map<string, string>();
    const maybeReadAloud = (frame: EventFrame) => {
      const { threadId, event } = frame;
      if (event.kind === "turn_started") {
        replyText.set(threadId, "");
        return;
      }
      if (event.kind === "assistant_message") {
        replyText.set(threadId, event.text);
        return;
      }
      if (event.kind === "turn_aborted" || event.kind === "error") {
        replyText.delete(threadId);
        return;
      }
      if (event.kind !== "turn_completed" || frame.seq < 0) return;
      const text = replyText.get(threadId) ?? "";
      replyText.delete(threadId);
      const s = stateRef.current;
      if (!readAloud.enabled || !text.trim() || s.activeThreadId !== threadId) return;
      // A live Voice Parlay session already speaks this thread's replies.
      if (s.voice.frame?.sessionId) return;
      // Reconnect catch-up replays old completions; only a fresh one is news.
      if (frame.ts && Date.now() - Date.parse(frame.ts) > 120_000) return;
      void claimReply(`${threadId}:${frame.seq}`).then((mine) => {
        if (mine) void readAloud.speak(text, threadId);
      });
    };

    client.onStatus = (conn) => dispatch({ type: "conn", conn });
    client.onEvent = (frame) => {
      maybeNotify(frame, stateRef.current, dispatch, actionsRef.current);
      maybeReadAloud(frame);
      const event: AgentEventAction = {
        type: "agentEvent",
        threadId: frame.threadId,
        seq: frame.seq,
        timestamp: frame.ts ?? new Date().toISOString(),
        speaker: frame.speaker,
        event: frame.event,
      };
      // Text/output deltas can arrive much faster than a screen can paint.
      // Preserve their order, but reduce them once per frame. Boundary events
      // flush first so approvals, completion, and status changes stay ordered
      // relative to the visible stream.
      const highFrequency =
        frame.event.kind === "assistant_delta" ||
        frame.event.kind === "thinking_delta" ||
        frame.event.kind === "tool_output_delta";
      if (highFrequency) queueStreamEvent(event);
      else {
        flushStreamEvents(true);
        dispatch(event);
      }
      // An agent turn likely touched the tree — refresh the fleet view if the
      // project's Git tab is open (cheap: only fires at turn boundaries).
      if (frame.event.kind === "turn_completed" && frame.seq >= 0) {
        const t = findThread(stateRef.current, frame.threadId);
        if (t && stateRef.current.workspace[t.projectId] === "git") {
          void actionsRef.current.refreshGitRepos(t.projectId).catch(() => undefined);
        }
      }
    };
    client.onUsage = (frame) => dispatch({ type: "usage", usage: frame.usage });
    client.onVoice = (frame) => dispatch({ type: "voiceFrame", frame: frame.state });
    // Not store state: these arrive several times a second and only the one
    // composer that is recording cares, so they bypass the reducer entirely.
    client.onDictation = (message) => publishDictationFrame(message.frame);
    client.onHermesStatuses = (frame) =>
      dispatch({ type: "hermesStatuses", revision: frame.revision, statuses: frame.statuses });
    client.onStateChanged = (frame) => {
      if (frame.scope === "agents") {
        // Agent registry changed (Hermes add/remove) — re-pull the picker data.
        void client
          .request("hello", {})
          .then((hello) => dispatch({ type: "hello", data: hello }))
          .catch(() => undefined);
        void actionsRef.current.listHermesAgents().catch(() => undefined);
        return;
      }
      if (frame.scope === "schedules") void actionsRef.current.refreshSchedules();
      else if (frame.scope === "bosuns") {
        // Local only: a Bosun is machine-local, and a relayed frame describes
        // the peer's bosuns, which this connection does not list.
        if (frame.origin) return;
        void actionsRef.current.refreshBosuns().catch(() => undefined);
        void actionsRef.current.loadBosunLedger().catch(() => undefined);
        void actionsRef.current.refreshBosunTasks().catch(() => undefined);
      }
      else if (frame.scope === "bosunTasks") {
        if (frame.origin) return;
        void actionsRef.current.refreshBosunTasks().catch(() => undefined);
      }
      else if (frame.scope === "bosunPlan") {
        if (frame.origin) return;
        dispatch({ type: "bosunPlanChanged" });
      }
      else if (frame.scope === "inbox") {
        if (frame.origin) return;
        void actionsRef.current.refreshInbox().catch(() => undefined);
      }
      else if (frame.scope === "sharedLayout") {
        if (frame.origin) return;
        window.dispatchEvent(new Event(SHARED_LAYOUT_EVENT));
      }
      else if (frame.scope === "themes")
        void actionsRef.current.listThemes().catch(() => undefined);
      else if (frame.scope === "workspaces") {
        // Relayed from a server we are a guest on: refresh THAT catalog.
        if (frame.origin)
          void actionsRef.current.refreshServerCatalog(frame.origin).catch(() => undefined);
        else void actionsRef.current.refreshWorkspaces();
      }
      else if (frame.scope === "people")
        void actionsRef.current.refreshPeople().catch(() => undefined);
      else if (frame.scope === "servers")
        void actionsRef.current.refreshServers().catch(() => undefined);
      else if (frame.scope === "peers") {
        // A relayed `peers` frame describes the OTHER machine's own peer graph,
        // not a change to ours. Peers can flap on a short cadence, and treating
        // those frames as local used to reopen whichever remote chat happened
        // to be on screen every few seconds.
        if (frame.origin) return;
        void actionsRef.current.refreshPeers();
        // A peer just came or went — refill whatever that machine owns, and
        // refresh an open remote transcript in place. Never navigate to the
        // same chat again: that clears the feed and unmounts transient UI.
        coalesce("remoteThreads", () => {
          void actionsRef.current.refreshRemoteThreads().catch(() => undefined);
          const s = stateRef.current;
          const open = s.activeThreadId;
          const projectId = open ? findThread(s, open)?.projectId : undefined;
          if (open && projectId && remoteMachineId(s, projectOwner(s, projectId))) {
            void actionsRef.current
              .selectThread(open, { preserveFeed: true })
              .catch(() => undefined);
          }
        });
      }
      else if (frame.scope === "identity") {
        // A routed profile edit changed THIS machine's own device.json; re-pull
        // hello so the sidebar reflects the new avatar/name/color.
        void client
          .request("hello", {})
          .then((hello) => dispatch({ type: "hello", data: hello }))
          .catch(() => undefined);
      }
      else if (frame.scope === "connector") {
        // Remote-access relay status pulse: fires on every relay heartbeat
        // (~10s) just to move byte counters. Nothing outside the settings
        // panel renders it, and that panel polls connector.status itself
        // while open. Falling through to the projects fallback here made the
        // whole app refetch and visibly blink on every heartbeat.
      }
      else if (frame.scope === "updates")
        void actionsRef.current.refreshUpdate().catch(() => undefined);
      else if (frame.scope === "archives")
        // A relayed peer broadcast carries `origin` (the peer's machineId);
        // refresh THAT machine's list. A locally produced frame has no origin,
        // so this refreshes the local machine's archives.
        void actionsRef.current.refreshArchives(frame.origin);
      else if (frame.scope === "projects") {
        if (frame.origin)
          void actionsRef.current.refreshServerCatalog(frame.origin).catch(() => undefined);
        else void actionsRef.current.refreshProjects();
      }
      else if (frame.scope === "terminals" && frame.projectId)
        void actionsRef.current.refreshTerminals(frame.projectId);
      else if (frame.scope === "artifacts" && frame.projectId)
        void actionsRef.current.listArtifacts(frame.projectId);
      else if (frame.scope === "git" && frame.projectId)
        void actionsRef.current.refreshGitRepos(frame.projectId);
      else if (frame.projectId) {
        // Relayed frames from a peer carry ITS project ids — resolve the
        // owner from workspace membership so the refresh routes back to it.
        const projectId = frame.projectId;
        coalesce(`threads:${projectId}`, () => {
          const s = stateRef.current;
          const owner = isQuickHomeProjectId(projectId)
            ? remoteMachineId(s, frame.origin)
            : remoteMachineId(s, projectOwner(s, projectId));
          void actionsRef.current.refreshThreads(projectId, owner).catch(() => undefined);
        });
      } else {
        coalesce("projects", () => void actionsRef.current.refreshProjects());
      }
    };
    client.onOpen = (isReconnect) => {
      void (async () => {
        try {
          const hello = await client.request("hello", {});
          dispatch({ type: "hello", data: hello });
          postToNative({
            type: "ready",
            serverId: hello.serverId,
            serverName: hello.serverName,
          });
          void client
            .request("usage.get", {})
            .then(({ usage }) => dispatch({ type: "usage", usage }))
            .catch(() => undefined);
          await actionsRef.current.refreshProjects();
          void actionsRef.current.refreshSchedules().catch(() => undefined);
          // Older servers have no bosun.* methods; an empty list is right there.
          void actionsRef.current.refreshBosuns().catch(() => undefined);
          void actionsRef.current.loadBosunLedger().catch(() => undefined);
          // Servers older than docs/BOSUN.md §10 have no bosun.task.*: the
          // list stays null and the Bosun view keeps its thread timeline.
          void actionsRef.current.refreshBosunTasks().catch(() => undefined);
          void actionsRef.current.refreshInbox().catch(() => undefined);
          void actionsRef.current.refreshArchives().catch(() => undefined);
          void actionsRef.current.refreshUpdate().catch(() => undefined);
          void actionsRef.current.refreshPeers().catch(() => undefined);
          // Seed the roster before the sidebar paints, and restore whichever
          // person this browser was last looking at (the reducer drops the
          // choice if that record is gone).
          void actionsRef.current
            .refreshPeople()
            .then(() => {
              const saved = loadViewPerson();
              if (saved) actionsRef.current.setViewPerson(saved);
            })
            .catch(() => undefined);
          void actionsRef.current.refreshServers().catch(() => undefined);
          void actionsRef.current.listHermesAgents().catch(() => undefined);
          // Seed the machine's custom themes; the `themes` state-changed
          // broadcast keeps them fresh from here on.
          void actionsRef.current.listThemes().catch(() => undefined);
          // Seed live Hermes presence; the `hermes.statuses` broadcast keeps it
          // fresh from here on.
          void client
            .request("hermes.agent.statuses", {})
            .then(({ revision, statuses }) =>
              dispatch({ type: "hermesStatuses", revision, statuses }),
            )
            .catch(() => undefined);

          const openId = stateRef.current.activeThreadId;
          if (isReconnect && openId) {
            // Replay the full transcript without dispatching `openThread`: the
            // same chat is still selected, so blanking it would only flash the
            // pane and close mounted popovers while the socket catches up.
            await actionsRef.current.selectThread(openId, { preserveFeed: true });
          } else if (!isReconnect) {
            const solo = stateRef.current.solo;
            // Reopen the chat this client was last reading. A reload is not a
            // request to go somewhere else — and on a phone it is barely even
            // a choice: pull-to-refresh is the only way to unstick a wedged
            // page (see PullToRefresh), so losing your place is the cost of
            // every recovery.
            const last = loadLastThread(solo);
            const lastKnown = last ? findThread(stateRef.current, last.threadId) : null;
            // A solo window is dedicated to one project and must not reopen a
            // chat from another; if the remembered chat isn't in state yet
            // there is no way to tell, so it stays closed.
            const eligible =
              last && (!solo || (lastKnown && lastKnown.projectId === solo));
            // A push tap that landed during the connect already chose a
            // destination — that is a deliberate navigation, this is a default.
            const navigated = stateRef.current.activeThreadId != null;
            // The task page, when it was the last thing shown here (opened
            // after the remembered chat): come back to it, if it still exists.
            const lastTask = loadLastTask(solo);
            const lastThreadAt = last?.at ? Date.parse(last.at) : 0;
            if (!navigated && lastTask && Date.parse(lastTask.at) >= lastThreadAt) {
              const tasks = await actionsRef.current.refreshBosunTasks().catch(() => null);
              const task = tasks?.find((t) => t.id === lastTask.taskId);
              // A solo window only reopens a task of its own project.
              const inWindow =
                !solo ||
                (!!task?.workspaceId &&
                  !!allWorkspaces(stateRef.current)
                    .find((w) => w.id === task.workspaceId)
                    ?.members.some((m) => m.projectId === solo));
              if (task && inWindow && stateRef.current.activeThreadId == null) {
                dispatch({ type: "openTask", taskId: task.id });
                return;
              }
              if (tasks && !task) forgetLastTask(solo);
            }
            const reopened =
              !navigated && eligible && last
                ? await actionsRef.current
                    .restoreThread(last.threadId, last.machineId ?? lastKnown?.machineId)
                    .catch(() => false)
                : false;
            if (navigated || reopened) return;

            // Nothing to reopen: fall back to the last workspace, as a fresh
            // draft rather than someone else's conversation.
            let destination: { projectId: string; machineId?: string } | null = null;
            try {
              const stored = JSON.parse(
                localStorage.getItem(lastProjectKey(solo)) ?? "null",
              );
              if (stored && typeof stored.projectId === "string") {
                destination = {
                  projectId: stored.projectId,
                  ...(typeof stored.machineId === "string"
                    ? { machineId: stored.machineId }
                    : {}),
                };
              }
            } catch {
              // Fall through to the legacy location below.
            }
            if (solo) destination = { projectId: solo };
            const catalogLoaded =
              stateRef.current.projects.length > 0 ||
              stateRef.current.workspaces.length > 0;
            const destinationProjectId = destination?.projectId;
            const destinationExists = destinationProjectId
              ? stateRef.current.projects.some((p) => p.id === destinationProjectId) ||
                stateRef.current.workspaces.some((w) =>
                  w.members.some((m) => m.projectId === destinationProjectId),
                )
              : false;
            if (!solo && catalogLoaded && destination && !destinationExists) {
              localStorage.removeItem(lastProjectKey(solo));
              destination = null;
            }
            // The remembered chat couldn't be opened, but it still names the
            // workspace this client belongs in.
            if (!destination && lastKnown) {
              destination = {
                projectId: lastKnown.projectId,
                machineId: lastKnown.machineId,
              };
            }
            if (!destination && stateRef.current.projects[0]) {
              destination = { projectId: stateRef.current.projects[0].id };
            }
            if (destination) {
              actionsRef.current.openDraft(destination.projectId, destination.machineId);
            }
          }
        } catch {
          // server will broadcast state.changed when it settles
        } finally {
          // Release the sidebar's own "put something in the pane" fallback,
          // whichever way the restore went — including a connect that threw
          // before it ran, or it would never open anything again.
          dispatch({ type: "restored" });
        }
      })();
    };

    // Mobile shell: install the bridge entry point and honor push-tap
    // navigation (queued until this handler exists, so cold starts work).
    initNativeBridge();
    setNativeNavigationHandler((nav) => {
      revealThreadWorkspace();
      void actionsRef.current.selectThread(nav.threadId);
    });
    // A suspended mobile WebView may wake with a dead transport that never
    // delivered `close`. Renewing it runs the ordinary reconnect resync, which
    // refreshes the selected transcript without navigating away or blanking it.
    setNativeResumeHandler(() => client.reconnect());
    let stopMobileResumeTracking: (() => void) | undefined;
    if (isNativeShell()) {
      // This path comes from the server-served web bundle, so installed mobile
      // shells benefit after a page reload even before the next native build.
      const onPageResume = () => {
        if (!document.hidden) client.reconnect();
      };
      document.addEventListener("visibilitychange", onPageResume);
      window.addEventListener("pageshow", onPageResume);
      stopMobileResumeTracking = () => {
        document.removeEventListener("visibilitychange", onPageResume);
        window.removeEventListener("pageshow", onPageResume);
      };
    }

    let stopSoloAdvert: (() => void) | undefined;
    void (async () => {
      try {
        // Resolve solo mode BEFORE connecting so restore/notify logic sees it.
        const solo = await detectSoloProject().catch(() => null);
        if (cancelled) return;
        if (solo) {
          dispatch({ type: "solo", projectId: solo });
          stopSoloAdvert = advertiseSoloWindow(solo);
        }
        const target = await discoverServer();
        if (cancelled) return;
        if (target.needsPairing) {
          // Deliberately no `client.connect`: the socket could only be refused,
          // and retrying it for ever is exactly the dead end this replaces.
          setNeedsPairing(true);
          return;
        }
        dispatch({ type: "isTauri", value: target.isTauri });
        stopFocusTracking = startFocusTracking(target.isTauri);
        dispatch({
          type: "http",
          value: { base: target.httpBase, token: target.token, csrf: target.csrf },
        });
        client.connect(target.wsUrl);
      } catch {
        if (!cancelled) dispatch({ type: "conn", conn: "offline" });
      }
    })();

    return () => {
      cancelled = true;
      if (streamRaf !== null) window.cancelAnimationFrame(streamRaf);
      if (streamScrollTimer !== null) window.clearTimeout(streamScrollTimer);
      pendingStreamEvents.length = 0;
      setNativeNavigationHandler(null);
      setNativeResumeHandler(null);
      stopMobileResumeTracking?.();
      stopFocusTracking?.();
      stopSoloAdvert?.();
      readAloud.attach(null);
      readAloud.stop();
      client.dispose();
    };
  }, [client]);

  useEffect(() => {
    if (state.isTauri) return startDesktopActivity(client, () => stateRef.current);
  }, [client, state.isTauri]);

  // Ctrl/cmd + wheel zooms the pane under the cursor; ctrl/cmd + = / - / 0
  // step the last-clicked pane (terminals handle ctrl+wheel themselves for
  // their font size). Each pane keeps its own zoom; see hotwheel.ts.
  useEffect(() => initZoomHotkeys(), []);

  useEffect(() => installExternalLinkHandler(), []);

  // Keep the mobile shell informed of where we are and whether we're online.
  useEffect(() => {
    if (!isNativeShell()) return;
    const thread = state.activeThreadId ? findThread(state, state.activeThreadId) : undefined;
    postToNative({
      type: "routeChanged",
      projectId: thread?.projectId,
      threadId: state.activeThreadId ?? undefined,
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state.activeThreadId]);

  useEffect(() => {
    if (!isNativeShell()) return;
    postToNative({ type: "connectionChanged", conn: state.conn });
  }, [state.conn]);

  // Solo browser tabs name themselves after the project (Tauri windows get
  // their title from the Rust side at creation).
  useEffect(() => {
    if (!state.solo || state.isTauri) return;
    const p = state.projects.find((x) => x.id === state.solo);
    if (p) document.title = `${p.name} — Threadknot`;
  }, [state.solo, state.isTauri, state.projects]);

  // The Hermes enable toggle lives in module state (agentVisibility.ts) so
  // every render path can ask isAgentVisible() cheaply; flipping it re-lands
  // the current hello so each consumer (sidebar tile, agent pickers, schedule
  // rows) re-renders against the new answer without a reload.
  useEffect(() => {
    function onHermesToggle() {
      if (state.hello) dispatch({ type: "hello", data: state.hello });
    }
    window.addEventListener(HERMES_ENABLED_EVENT, onHermesToggle);
    return () => window.removeEventListener(HERMES_ENABLED_EVENT, onHermesToggle);
  }, [state.hello]);

  // Armed Hermes hand-backs land at the turn boundary. A message sent into a
  // dormant chat from the Hermes view while a turn was running was queued as a
  // follow-up; the switch it implied could not be made mid-turn, so it happens
  // the moment the thread reports idle — in time for the turn that follow-up
  // runs on. The guard keeps this free on the (overwhelmingly common) renders
  // where nothing is armed, since thread status changes land constantly.
  useEffect(() => {
    if (Object.keys(state.pendingHermes).length === 0) return;
    actions.applyArmedHermesSwaps();
  }, [state.pendingHermes, state.threads, actions]);

  const store = useMemo(() => ({ state, dispatch, actions }), [state, actions]);
  // Keep the shell on a stable snapshot while only the transcript is changing.
  // Boundary events replace this ref because they update thread status, titles,
  // attention, or another non-feed field that the shell actually displays.
  const nonFeedStateRef = useRef(state);
  if (!sameNonFeedState(nonFeedStateRef.current, state)) {
    nonFeedStateRef.current = state;
  }
  const nonFeedStore = useMemo(
    () => ({ state: nonFeedStateRef.current, dispatch, actions }),
    [nonFeedStateRef.current, actions],
  );

  const pickLocalDirectory = useCallback(async () => {
    try {
      const dir = await pickDirectoryNative();
      if (dir) await actions.addProject(dir);
    } catch (e) {
      console.error("add project failed", e);
    }
  }, [actions]);

  const onAddProject = useCallback(async () => {
    // With an online peer — or a server we are a guest on — WHICH machine gets
    // the new workspace is a real choice, so ask first; with neither, keep the
    // one-step local flow. A machine with only a server link used to skip the
    // chooser entirely and open a local folder dialog, so the server was
    // unreachable from this button no matter what.
    const remoteChoice =
      state.peers.some((p) => p.online) ||
      state.servers.some((s) => s.online && s.capabilities.includes("files"));
    if (remoteChoice) {
      setShowNewWorkspace(true);
    } else if (state.isTauri) {
      await pickLocalDirectory();
    } else {
      setPicker({});
    }
  }, [pickLocalDirectory, state.isTauri, state.peers, state.servers]);

  const onNewWorkspaceMachine = useCallback((mc: { machineId: string; label: string }) => {
    setShowNewWorkspace(false);
    const isLocal = mc.machineId === state.hello?.machineId;
    if (isLocal && state.isTauri) {
      void pickLocalDirectory();
    } else {
      setPicker({ machineId: isLocal ? undefined : mc.machineId, label: mc.label });
    }
  }, [pickLocalDirectory, state.hello?.machineId, state.isTauri]);

  const onOpenSchedules = useCallback(() => setShowSchedules(true), []);
  const onOpenBosun = useCallback(
    (startNew?: boolean) => setBosunPanel({ startNew: !!startNew }),
    [],
  );

  useEffect(() => {
    function onCreateWorkspace() {
      void onAddProject();
    }
    window.addEventListener("threadknot:create-workspace", onCreateWorkspace);
    return () => window.removeEventListener("threadknot:create-workspace", onCreateWorkspace);
  }, [onAddProject]);

  // Before the shell, not inside it: an unpaired browser has no session, so
  // every pane behind this would render empty and every request would 401. One
  // screen with the one instruction that helps.
  if (needsPairing) return <PairBrowser />;

  return (
    <StoreContext.Provider value={nonFeedStore}>
      <FeedStoreContext.Provider value={store}>
        <div className="app">
        {/* Custom themes live in server state, so boot-time apply has to wait
            for the records to arrive; this headless bridge re-applies the
            active one whenever the store's theme list or the choice changes. */}
        <ThemeSync />
        <Sidebar
          onAddProject={onAddProject}
          onOpenSchedules={onOpenSchedules}
          onOpenBosun={onOpenBosun}
        />
        {state.sidebarOpen && (
          <div
            className="sidebar-backdrop"
            onClick={() => dispatch({ type: "sidebar", open: false })}
          />
        )}
        <div className="work-pane">
          <MainSplit />
        </div>
        {/* "Where should this link open?" chooser for clicked http(s) links. */}
        <LinkOpenModal />
        {/* Voice Parlay overlay: mounted at the root so it survives thread
            navigation; visibility is store state fed by voice.state frames. */}
        {state.voice.open && <VoiceSession />}
        {state.conn !== "online" && (
          <div className={`conn-banner conn-${state.conn}`}>
            {state.conn === "connecting" ? "connecting to server…" : "offline — retrying…"}
          </div>
        )}
        {state.notices.length > 0 && (
          <div className="toast-stack" ref={toastStackRef}>
            {state.notices.map((n) => (
              <div key={n.id} className="toast">
                <button
                  type="button"
                  className="toast-main"
                  onClick={() => {
                    dispatch({ type: "noticeDismiss", id: n.id });
                    revealThreadWorkspace();
                    void actions.selectThread(n.threadId);
                  }}
                >
                  <span className="toast-title">{stripTitleMarks(n.title)}</span>
                  <span className="toast-body">{n.body}</span>
                </button>
                <button
                  type="button"
                  className="toast-close"
                  aria-label="Dismiss notification"
                  title="Dismiss"
                  onClick={() => dispatch({ type: "noticeDismiss", id: n.id })}
                >
                  <XIcon size={13} />
                </button>
              </div>
            ))}
          </div>
        )}
        {!state.solo && state.dragProject && (
          <div
            className="popout-zone"
            onDragOver={(e) => {
              e.preventDefault();
              e.dataTransfer.dropEffect = "copy";
            }}
            onDrop={(e) => {
              e.preventDefault();
              const p = state.dragProject;
              dispatch({ type: "dragProject", project: null });
              if (p) void openProjectWindow(p);
            }}
          >
            <div className="popout-zone-inner">
              <span className="popout-zone-title">{state.dragProject.name}</span>
              <span>drop to open in its own window</span>
            </div>
          </div>
        )}
        {showNewWorkspace && (
          <NewWorkspaceModal
            onClose={() => setShowNewWorkspace(false)}
            onChoose={onNewWorkspaceMachine}
          />
        )}
        {picker && (
          <DirPicker
            machineId={picker.machineId}
            {...(picker.label ? { title: `New workspace on ${picker.label}` } : {})}
            onClose={() => setPicker(null)}
          />
        )}
        {showSchedules && <SchedulesPanel onClose={() => setShowSchedules(false)} />}
        {bosunPanel && (
          <BosunPanel startNew={bosunPanel.startNew} onClose={() => setBosunPanel(null)} />
        )}
        <AvatarCropHost />
        {!state.isTauri && <PullToRefresh />}
        </div>
      </FeedStoreContext.Provider>
    </StoreContext.Provider>
  );
}
