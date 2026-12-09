import { isDeepStrictEqual } from "node:util";

import { BrowserWindow, shell } from "electron";

import {
  type AgentSessionRef,
  type AppAction,
  type AppEffect,
  type AppMutationSummary,
  type AppState,
  type LocatedPath,
  type StoredSessionLaunchConfig,
  type WorkspaceTarget,
  buildActiveWorkspaceActivityVm,
  buildActiveWorkspacePaneTreeVm,
  buildNotificationsVm,
  buildShellSettingsVm,
  buildShellWindowChromeVm,
  buildWorkspaceRowsVm,
  cloneState,
  createDefaultSettings,
  createInitialState,
  createWorkspaceGraphResetState,
  mergeSettings,
  migrateShortcutDefaultsForPlatform,
  sameLocatedPath,
  terminalSessionForSurface
} from "@kmux/core";
import type { MainFact } from "@kmux/core/main";
import { locatedPathForTarget } from "@kmux/core";
import type {
  ExternalAgentSessionRef,
  ExternalAgentSessionsSnapshot,
  Id,
  ResolvedTerminalTypographyVm,
  SessionLaunchConfig,
  ShellPatch,
  ShellIdentity,
  ShellStoreSnapshot,
  ShortcutDefaultsPlatform,
  TerminalTypographyProbeReport,
  TerminalTypographySettings,
  WorkspaceRowsPatch,
  WorkspaceRowVm
} from "@kmux/proto";
import { isoNow, makeId } from "@kmux/proto";
import type {
  SettingsFileStore,
  SnapshotFileStore,
  SnapshotLoadResult,
  WindowStateFileStore
} from "@kmux/persistence";
import type { ShellLaunchPolicy } from "../shared/ptyProtocol";
import type { ExternalSessionResumeSpec } from "@kmux/agents";

import type { AppStore } from "./store";
import type { PtyHostManager } from "./ptyHost";
import type { TerminalHistoryStore } from "./terminalHistory";
import { logDiagnostics } from "../shared/diagnostics";
import { TerminalTypographyController } from "./terminalTypography";
import { profileNowMs } from "../shared/nodeSmoothnessProfile";
import type { SmoothnessProfileRecorder } from "../shared/smoothnessProfile";
import {
  showNativeNotification,
  type NativeNotificationIdentity
} from "./nativeNotifications";
import { type LocalPathResolver } from "./targets/targetServiceRegistry";

export interface AppRuntimeOptions {
  paths: {
    socketPath: string;
    nodePath: string;
  };
  createShellLaunchPolicy: (launch: SessionLaunchConfig) => ShellLaunchPolicy;
  snapshotStore: SnapshotFileStore;
  terminalHistory?: TerminalHistoryStore;
  windowStateStore: WindowStateFileStore;
  settingsStore: SettingsFileStore;
  defaultShellPath: string;
  shortcutDefaultsPlatform?: ShortcutDefaultsPlatform;
  refreshMetadata: (surfaceId: Id, cwd?: LocatedPath, pid?: number) => void;
  persistWindowState: (window: BrowserWindow) => void;
  persistWindowStateAsync: (window: BrowserWindow) => Promise<void>;
  onDidDispatchAppAction?: (action: AppAction, state: AppState) => void;
  profileRecorder?: SmoothnessProfileRecorder;
  externalSessionIndexer?: ExternalSessionIndexerRuntime;
  resolveAgentResumeLaunch?: (
    agentSessionRef: AgentSessionRef
  ) => SessionLaunchConfig | undefined;
  nativeNotificationIdentity?: NativeNotificationIdentity;
  playBellSound?: () => void;
  resolveLocalPath: LocalPathResolver;
}

export interface ExternalSessionIndexerRuntime {
  listExternalAgentSessions: () =>
    | ExternalAgentSessionsSnapshot
    | Promise<ExternalAgentSessionsSnapshot>;
  resolveExternalAgentSession: (
    key: string
  ) => ExternalSessionResumeSpec | null;
}

export interface AppRuntime {
  setStore(store: AppStore): void;
  setPtyHost(ptyHost: PtyHostManager | null): void;
  setDocumentService(
    service: { closeSurface(surfaceId: Id): void } | null
  ): void;
  setMainWindow(window: BrowserWindow | null): void;
  getState(): AppState;
  getShellState(): ShellStoreSnapshot;
  dispatchAppAction(action: AppAction): void;
  dispatchMainFact(fact: MainFact): void;
  installDurableState(state: AppState): void;
  runEffects(effects: AppEffect[]): void;
  syncWindowTitles(): void;
  restoreInitialState(): InitialStateRestoreResult;
  capabilityList(): string[];
  identify(): ShellIdentity;
  previewTerminalTypography(
    settings: TerminalTypographySettings
  ): Promise<ResolvedTerminalTypographyVm>;
  reportTerminalTypographyProbe(report: TerminalTypographyProbeReport): void;
  getExternalAgentSessions(): Promise<ExternalAgentSessionsSnapshot>;
  respawnRestoredSessions(): void;
  flushPersistence(): Promise<void>;
  checkpointTerminalHistory(): Promise<void>;
  shutdown(options?: { preserveWorkspaceLayout?: boolean }): void;
  shutdownAsync(options?: { preserveWorkspaceLayout?: boolean }): Promise<void>;
}

export type InitialStateSnapshotSource =
  | {
      status: "ok";
      schemaVersion: 1 | 2 | 3 | 4;
      cleanShutdown: boolean;
      restoreOnLaunch: boolean;
    }
  | { status: "missing" }
  | { status: "incompatible"; reason: string };

export interface InitialStateRestoreResult {
  state: AppState;
  sourceSnapshot: InitialStateSnapshotSource;
}

export function createAppRuntime(options: AppRuntimeOptions): AppRuntime {
  let store: AppStore | null = null;
  let ptyHost: PtyHostManager | null = null;
  let documentService: { closeSurface(surfaceId: Id): void } | null = null;
  let mainWindow: BrowserWindow | null = null;
  let persistTimer: NodeJS.Timeout | null = null;
  let asyncPersistenceActive = false;
  let shutdownStarted = false;
  let shellState: ShellStoreSnapshot | null = null;
  let suppressTerminalTypographyPatch = 0;
  const resolveLocalPath = options.resolveLocalPath;
  const terminalTypographyController = new TerminalTypographyController({
    initialSettings: createRuntimeDefaultSettings().terminalTypography,
    onDidChange: () => {
      if (store && suppressTerminalTypographyPatch === 0) {
        emitShellPatch(new Set(["terminalTypography"]));
      }
    }
  });

  function getState(): AppState {
    if (!store) {
      throw new Error("Store not ready");
    }
    return store.getState();
  }

  function getShellState(): ShellStoreSnapshot {
    if (!shellState) {
      shellState = buildShellStateSnapshot(0);
    }
    return shellState;
  }

  function createRuntimeDefaultSettings(): ReturnType<
    typeof createDefaultSettings
  > {
    return createDefaultSettings("kmuxOnly", options.defaultShellPath, {
      shortcutDefaultsPlatform: options.shortcutDefaultsPlatform
    });
  }

  function migrateRuntimeShortcutDefaults(
    settings: ReturnType<typeof createDefaultSettings>
  ): ReturnType<typeof createDefaultSettings> {
    return migrateShortcutDefaultsForPlatform(
      settings,
      options.shortcutDefaultsPlatform ?? "darwin"
    );
  }

  function buildShellStateSnapshot(version: number): ShellStoreSnapshot {
    const state = getState();
    return {
      version,
      surfaceIds: Object.keys(state.surfaces),
      ...buildShellWindowChromeVm(state),
      workspaceRows: buildWorkspaceRowsVm(state),
      activeWorkspace: buildActiveWorkspaceActivityVm(state),
      activeWorkspacePaneTree: buildActiveWorkspacePaneTreeVm(state),
      notifications: buildNotificationsVm(state),
      settings: buildShellSettingsVm(state),
      terminalTypography: terminalTypographyController.getViewModel()
    };
  }

  function syncWindowTitles(): void {
    const title = getShellState().title;
    for (const window of BrowserWindow.getAllWindows()) {
      window.setTitle(title);
    }
  }

  function broadcastShellPatch(patch: ShellPatch): void {
    const nextTitle = getShellState().title;
    for (const window of BrowserWindow.getAllWindows()) {
      window.webContents.send("kmux:shell-patch", patch);
      if ("title" in patch) {
        window.setTitle(nextTitle);
      }
    }
  }

  function schedulePersist(): void {
    if (shutdownStarted) {
      return;
    }
    if (persistTimer) {
      clearTimeout(persistTimer);
    }
    persistTimer = setTimeout(() => {
      persistTimer = null;
      if (!asyncPersistenceActive) {
        persistCurrentState();
        return;
      }
      void persistCurrentStateAsync().catch((error) => {
        const message = error instanceof Error ? error.message : String(error);
        console.error("[main:persistence]", error);
        logDiagnostics("main.persistence.save-failed", { message });
      });
    }, 300);
  }

  function persistCurrentState(): void {
    if (store) {
      options.snapshotStore.save(store.getState(), {
        cleanShutdown: false
      });
      options.settingsStore.save(store.getState().settings);
    }
    if (mainWindow && !mainWindow.isDestroyed()) {
      options.persistWindowState(mainWindow);
    }
  }

  async function persistCurrentStateAsync(): Promise<void> {
    const tasks: PersistenceWriteTask[] = [];
    if (store) {
      const currentState = store.getState();
      tasks.push({
        name: "snapshot",
        save: () =>
          options.snapshotStore.saveAsync(currentState, {
            cleanShutdown: false
          })
      });
      tasks.push({
        name: "settings",
        save: () => options.settingsStore.saveAsync(currentState.settings)
      });
    }
    const currentWindow = mainWindow;
    if (currentWindow && !currentWindow.isDestroyed()) {
      tasks.push({
        name: "window-state",
        save: () => options.persistWindowStateAsync(currentWindow)
      });
    }
    await settlePersistenceWrites(tasks);
  }

  function emitShellPatch(
    groups: Set<ShellGroup>,
    profileContext: ShellPatchProfileContext = {},
    removedSurfaceIds: Id[] = []
  ): void {
    if (!store || (groups.size === 0 && removedSurfaceIds.length === 0)) {
      return;
    }

    const profileStartedAt = profileNowMs();
    const currentShellState = getShellState();
    const nextPatch: ShellPatch = {
      version: currentShellState.version,
      ...(removedSurfaceIds.length > 0 ? { removedSurfaceIds } : {})
    };
    const nextShellStatePatch: Partial<Omit<ShellStoreSnapshot, "version">> =
      {};
    let didChange = removedSurfaceIds.length > 0;

    const surfaceIds = Object.keys(getState().surfaces);
    if (!isDeepStrictEqual(currentShellState.surfaceIds, surfaceIds)) {
      nextPatch.surfaceIds = surfaceIds;
      nextShellStatePatch.surfaceIds = surfaceIds;
      didChange = true;
    }

    if (groups.has("window")) {
      const nextWindowChrome = buildShellWindowChromeVm(getState());
      if (
        !isDeepStrictEqual(
          currentShellState.windowId,
          nextWindowChrome.windowId
        )
      ) {
        nextPatch.windowId = nextWindowChrome.windowId;
        nextShellStatePatch.windowId = nextWindowChrome.windowId;
        didChange = true;
      }
      if (!isDeepStrictEqual(currentShellState.title, nextWindowChrome.title)) {
        nextPatch.title = nextWindowChrome.title;
        nextShellStatePatch.title = nextWindowChrome.title;
        didChange = true;
      }
      if (
        !isDeepStrictEqual(
          currentShellState.sidebarVisible,
          nextWindowChrome.sidebarVisible
        )
      ) {
        nextPatch.sidebarVisible = nextWindowChrome.sidebarVisible;
        nextShellStatePatch.sidebarVisible = nextWindowChrome.sidebarVisible;
        didChange = true;
      }
      if (
        !isDeepStrictEqual(
          currentShellState.sidebarWidth,
          nextWindowChrome.sidebarWidth
        )
      ) {
        nextPatch.sidebarWidth = nextWindowChrome.sidebarWidth;
        nextShellStatePatch.sidebarWidth = nextWindowChrome.sidebarWidth;
        didChange = true;
      }
      if (
        !isDeepStrictEqual(
          currentShellState.unreadNotifications,
          nextWindowChrome.unreadNotifications
        )
      ) {
        nextPatch.unreadNotifications = nextWindowChrome.unreadNotifications;
        nextShellStatePatch.unreadNotifications =
          nextWindowChrome.unreadNotifications;
        didChange = true;
      }
    }

    if (groups.has("workspaceRows")) {
      const workspaceRows = buildWorkspaceRowsVm(getState());
      if (!isDeepStrictEqual(currentShellState.workspaceRows, workspaceRows)) {
        const workspaceRowsPatch = buildWorkspaceRowsPatch(
          currentShellState.workspaceRows,
          workspaceRows
        );
        if (workspaceRowsPatch) {
          nextPatch.workspaceRowsPatch = workspaceRowsPatch;
        } else {
          nextPatch.workspaceRows = workspaceRows;
        }
        nextShellStatePatch.workspaceRows = workspaceRows;
        didChange = true;
      }
    }

    if (groups.has("activeWorkspace")) {
      const activeWorkspace = buildActiveWorkspaceActivityVm(getState());
      if (
        !isDeepStrictEqual(currentShellState.activeWorkspace, activeWorkspace)
      ) {
        nextPatch.activeWorkspace = activeWorkspace;
        nextShellStatePatch.activeWorkspace = activeWorkspace;
        didChange = true;
      }
    }

    if (groups.has("activeWorkspacePaneTree")) {
      const activeWorkspacePaneTree =
        buildActiveWorkspacePaneTreeVm(getState());
      if (
        !isDeepStrictEqual(
          currentShellState.activeWorkspacePaneTree,
          activeWorkspacePaneTree
        )
      ) {
        nextPatch.activeWorkspacePaneTree = activeWorkspacePaneTree;
        nextShellStatePatch.activeWorkspacePaneTree = activeWorkspacePaneTree;
        didChange = true;
      }
    }

    if (groups.has("notifications")) {
      const notifications = buildNotificationsVm(getState());
      if (!isDeepStrictEqual(currentShellState.notifications, notifications)) {
        nextPatch.notifications = notifications;
        nextShellStatePatch.notifications = notifications;
        didChange = true;
      }
    }

    if (groups.has("settings")) {
      const settings = buildShellSettingsVm(getState());
      if (!isDeepStrictEqual(currentShellState.settings, settings)) {
        nextPatch.settings = settings;
        nextShellStatePatch.settings = settings;
        didChange = true;
      }
    }

    if (groups.has("terminalTypography")) {
      const terminalTypography = terminalTypographyController.getViewModel();
      if (
        !isDeepStrictEqual(
          currentShellState.terminalTypography,
          terminalTypography
        )
      ) {
        nextPatch.terminalTypography = terminalTypography;
        nextShellStatePatch.terminalTypography = terminalTypography;
        didChange = true;
      }
    }

    if (!didChange) {
      return;
    }

    const version = currentShellState.version + 1;
    const outgoingPatch = {
      ...nextPatch,
      version
    };
    const updatedShellState = {
      ...currentShellState,
      ...nextShellStatePatch,
      version
    } satisfies ShellStoreSnapshot;
    shellState = updatedShellState;
    broadcastShellPatch(outgoingPatch);
    if (options.profileRecorder?.enabled) {
      const profileEndedAt = profileNowMs();
      options.profileRecorder.record({
        source: "main",
        name: "shell.patch.emit",
        at: profileEndedAt,
        details: {
          version,
          ...profileContext,
          requestedGroups: [...groups].sort(),
          changedKeys: Object.keys(outgoingPatch).filter(
            (key) => key !== "version"
          ),
          payloadBytes: Buffer.byteLength(
            JSON.stringify(outgoingPatch),
            "utf8"
          ),
          durationMs: profileEndedAt - profileStartedAt
        }
      });
    }
  }

  function runEffects(effects: AppEffect[], restoreOutput = false): void {
    if (effects.length === 0) {
      return;
    }

    for (const effect of effects) {
      switch (effect.type) {
        case "session.close":
          ptyHost?.send({ type: "close", sessionId: effect.sessionId });
          break;
        case "session.spawn": {
          if (effect.launch.cwd.kind !== "local") {
            throw new Error(
              "SSH session creation must enter RemoteOperationCoordinator"
            );
          }
          const launch: SessionLaunchConfig = {
            ...effect.launch,
            cwd: resolveLocalPath(effect.launch.cwd),
            args: effect.launch.args ? [...effect.launch.args] : undefined,
            env: effect.launch.env ? { ...effect.launch.env } : undefined
          };
          let history;
          if (restoreOutput) {
            try {
              history = options.terminalHistory?.load({
                surfaceId: effect.surfaceId,
                sessionId: effect.sessionId
              });
            } catch (error) {
              logDiagnostics("main.terminal-history.restore-failed", {
                surfaceId: effect.surfaceId,
                message: error instanceof Error ? error.message : String(error)
              });
            }
          }
          ptyHost?.send({
            type: "spawn",
            spec: {
              sessionId: effect.sessionId,
              surfaceId: effect.surfaceId,
              runtimeEpoch: makeId("epoch"),
              workspaceId: effect.workspaceId,
              launch,
              cols: effect.initialSize.cols,
              rows: effect.initialSize.rows,
              env: effect.sessionEnv,
              ...(restoreOutput && launch.env?.KMUX_ORCHESTRATION_COMMAND_ID
                ? {
                    historyOnly: {
                      exitCode: getState().sessions[effect.sessionId]?.exitCode
                    }
                  }
                : {}),
              ...(history
                ? {
                    restoredOutput: {
                      vt: history.vt,
                      cols: history.cols,
                      rows: history.rows
                    }
                  }
                : {})
            },
            shellLaunchPolicy: options.createShellLaunchPolicy(launch)
          });
          break;
        }
        case "surface.runtime.close":
          documentService?.closeSurface(effect.surfaceId);
          break;
        case "metadata.refresh":
          options.refreshMetadata(
            effect.surfaceId ?? "",
            effect.cwd,
            effect.pid
          );
          break;
        case "notify.desktop":
          logDiagnostics("main.effect.notify.desktop", {
            enabled: getState().settings.notificationDesktop,
            title: effect.notification.title,
            message: effect.notification.message
          });
          if (getState().settings.notificationDesktop) {
            showNativeNotification(
              {
                title: effect.notification.title,
                body: effect.notification.message
              },
              options.nativeNotificationIdentity,
              {
                diagnosticsScope: "main.effect.notify.desktop.failed",
                diagnosticsDetails: {
                  notificationId: effect.notification.id,
                  workspaceId: effect.notification.workspaceId,
                  paneId: effect.notification.paneId,
                  surfaceId: effect.notification.surfaceId,
                  source: effect.notification.source,
                  kind: effect.notification.kind,
                  agent: effect.notification.agent
                }
              }
            );
          }
          break;
        case "bell.sound":
          logDiagnostics("main.effect.bell.sound", {
            enabled: getState().settings.notificationSound
          });
          if (getState().settings.notificationSound) {
            playBellSound(options.playBellSound);
          }
          break;
        case "persist":
          schedulePersist();
          break;
        default: {
          const unhandledEffect: never = effect;
          throw new Error(
            `Unhandled AppEffect: ${JSON.stringify(unhandledEffect)}`
          );
        }
      }
    }
  }

  function dispatchAppAction(action: AppAction): void {
    const previousSurfaceIds =
      store && actionMayRemoveSurfaces(action)
        ? Object.keys(store.getState().surfaces)
        : [];
    const previousSettings = store?.getState().settings.terminalTypography;
    const result = store?.dispatch(action) ?? {
      effects: [],
      mutation: {}
    };
    const effects = result.effects;
    const shellGroups = shellGroupsFromMutation(result.mutation);
    if (
      action.type === "agent.event" ||
      action.type === "notification.create" ||
      action.type === "terminal.bell"
    ) {
      logDiagnostics("main.action.dispatched", {
        actionType: action.type,
        effectTypes: effects.map((effect) => effect.type),
        workspaceId: "workspaceId" in action ? action.workspaceId : undefined,
        paneId: "paneId" in action ? action.paneId : undefined,
        surfaceId: "surfaceId" in action ? action.surfaceId : undefined,
        sessionId: "sessionId" in action ? action.sessionId : undefined,
        agent: action.type === "agent.event" ? action.agent : undefined,
        event: action.type === "agent.event" ? action.event : undefined,
        source:
          action.type === "agent.event"
            ? action.details?.source
            : action.type === "notification.create"
              ? action.source
              : undefined,
        uiOnly:
          action.type === "agent.event"
            ? action.details?.uiOnly === true
            : undefined,
        visibleToUser:
          action.type === "agent.event"
            ? action.details?.visibleToUser === true
            : undefined,
        title:
          action.type === "notification.create" || action.type === "agent.event"
            ? action.title
            : undefined,
        message:
          action.type === "notification.create" || action.type === "agent.event"
            ? action.message
            : undefined
      });
    }
    const currentState = store?.getState();
    const removedSurfaceIds = currentState
      ? previousSurfaceIds.filter(
          (surfaceId) => !currentState.surfaces[surfaceId]
        )
      : [];
    if (currentState) {
      options.onDidDispatchAppAction?.(action, currentState);
    }
    const nextSettings = store?.getState().settings.terminalTypography;
    const terminalTypographySettingsChanged =
      Boolean(previousSettings && nextSettings) &&
      !areTerminalTypographySettingsEqual(previousSettings!, nextSettings!);
    if (previousSettings && nextSettings && terminalTypographySettingsChanged) {
      suppressTerminalTypographyPatch += 1;
      try {
        terminalTypographyController.setSettings(nextSettings);
      } finally {
        suppressTerminalTypographyPatch -= 1;
      }
      shellGroups.add("terminalTypography");
    }
    runEffects(effects);
    emitShellPatch(
      shellGroups,
      shellPatchProfileContextForAction(action, effects),
      removedSurfaceIds
    );
  }

  function dispatchMainFact(fact: MainFact): void {
    if (!store) {
      throw new Error("Store not ready");
    }
    const previousSurfaceIds = Object.keys(store.getState().surfaces);
    const result = store.dispatchMainFact(fact);
    const currentState = store.getState();
    const removedSurfaceIds = previousSurfaceIds.filter(
      (surfaceId) => !currentState.surfaces[surfaceId]
    );
    runEffects(result.effects);
    emitShellPatch(
      shellGroupsFromMutation(result.mutation),
      {},
      removedSurfaceIds
    );
  }

  function installDurableState(state: AppState): void {
    if (!store) {
      throw new Error("Store not ready");
    }
    const previousSurfaceIds = Object.keys(store.getState().surfaces);
    store.installDurableState(state);
    suppressTerminalTypographyPatch += 1;
    try {
      terminalTypographyController.setSettings(
        store.getState().settings.terminalTypography
      );
    } finally {
      suppressTerminalTypographyPatch -= 1;
    }
    const removedSurfaceIds = previousSurfaceIds.filter(
      (surfaceId) => !store!.getState().surfaces[surfaceId]
    );
    runEffects([{ type: "persist" }]);
    emitShellPatch(
      new Set<ShellGroup>([
        "window",
        "workspaceRows",
        "activeWorkspace",
        "activeWorkspacePaneTree",
        "notifications",
        "settings",
        "terminalTypography"
      ]),
      {},
      removedSurfaceIds
    );
  }

  function restoreInitialState(): InitialStateRestoreResult {
    const snapshotLoad = options.snapshotStore.loadRecord();
    const snapshotRecord =
      snapshotLoad.status === "ok" ? snapshotLoad.record : null;
    const snapshot = snapshotRecord?.snapshot ?? null;
    const savedWindowState = options.windowStateStore.load();
    const settings = migrateRuntimeShortcutDefaults(
      options.settingsStore.load() ?? createRuntimeDefaultSettings()
    );
    const shouldRestoreSnapshot =
      snapshot !== null &&
      (snapshotRecord?.cleanShutdown !== true ||
        snapshotRecord.restoreOnLaunch === true);
    const initial = shouldRestoreSnapshot
      ? cloneState(snapshot)
      : snapshot
        ? createWorkspaceGraphResetState(snapshot, options.defaultShellPath)
        : createInitialState(options.defaultShellPath);

    initial.settings = mergeSettings(
      { ...initial.settings, agents: undefined },
      settings ?? {}
    );

    if (shouldRestoreSnapshot) {
      resetRestoredSessions(initial);
      clearSnapshotNotifications(initial);
    }

    if (snapshotLoad.status === "incompatible") {
      const window = initial.windows[initial.activeWindowId];
      const workspace = window
        ? initial.workspaces[window.activeWorkspaceId]
        : undefined;
      if (workspace) {
        initial.notifications.push({
          id: makeId("notification"),
          workspaceId: workspace.id,
          title: "Saved workspace could not be restored",
          message:
            "The saved state is incompatible. kmux started a clean recovery session and will not overwrite the original state file.",
          source: "system",
          kind: "generic",
          createdAt: isoNow()
        });
      }
    }

    const droppedSurfaces = snapshotRecord?.droppedSurfaces ?? [];
    if (shouldRestoreSnapshot && droppedSurfaces.length > 0) {
      const window = initial.windows[initial.activeWindowId];
      const workspace = window
        ? initial.workspaces[window.activeWorkspaceId]
        : undefined;
      if (workspace) {
        const kinds = [
          ...new Set(droppedSurfaces.map((surface) => surface.kind))
        ]
          .join(", ")
          .slice(0, 128);
        initial.notifications.push({
          id: makeId("notification"),
          workspaceId: workspace.id,
          title: "Some panes were not restored",
          message: `Skipped ${droppedSurfaces.length} saved pane(s) this version of kmux does not support (${kinds}). They were likely created by a different kmux version.`,
          source: "system",
          kind: "generic",
          createdAt: isoNow()
        });
      }
    }

    const activeWindow = initial.windows[initial.activeWindowId];
    const persistedSidebarVisible = savedWindowState?.sidebarVisible;
    const persistedSidebarWidth = savedWindowState?.sidebarWidth;
    if (activeWindow && typeof persistedSidebarVisible === "boolean") {
      activeWindow.sidebarVisible = persistedSidebarVisible;
    }
    if (
      activeWindow &&
      typeof persistedSidebarWidth === "number" &&
      Number.isFinite(persistedSidebarWidth)
    ) {
      activeWindow.sidebarWidth = persistedSidebarWidth;
    }

    return {
      state: initial,
      sourceSnapshot: snapshotSource(snapshotLoad)
    };
  }

  function capabilityList(): string[] {
    return [
      "workspace.list",
      "workspace.create",
      "workspace.select",
      "workspace.current",
      "workspace.close",
      "surface.list",
      "surface.split",
      "surface.focus",
      "surface.send_text",
      "surface.send_key",
      "surface.capture",
      "notification.create",
      "notification.list",
      "notification.clear",
      "agent.event",
      "sidebar.set_status",
      "sidebar.clear_status",
      "sidebar.set_progress",
      "sidebar.clear_progress",
      "sidebar.log",
      "sidebar.clear_log",
      "sidebar.state",
      "sidebar_state",
      "system.ping",
      "system.capabilities",
      "system.identify"
    ];
  }

  function identify(): ShellIdentity {
    const state = getState();
    const workspaceId = state.windows[state.activeWindowId].activeWorkspaceId;
    const paneId = state.workspaces[workspaceId].activePaneId;
    const surfaceId = state.panes[paneId].activeSurfaceId;
    return {
      socketPath: options.paths.socketPath,
      socketMode: state.settings.socketMode,
      windowId: state.activeWindowId,
      activeWorkspaceId: workspaceId,
      activeSurfaceId: surfaceId,
      capabilities: capabilityList()
    };
  }

  function previewTerminalTypography(
    settings: TerminalTypographySettings
  ): Promise<ResolvedTerminalTypographyVm> {
    return terminalTypographyController.preview(settings);
  }

  function reportTerminalTypographyProbe(
    report: TerminalTypographyProbeReport
  ): void {
    terminalTypographyController.reportProbe(report);
  }

  async function getExternalAgentSessions(): Promise<ExternalAgentSessionsSnapshot> {
    return await (options.externalSessionIndexer?.listExternalAgentSessions() ?? {
      sessions: [],
      updatedAt: new Date().toISOString()
    });
  }

  function resolveRestoredAgentSession(
    agentSessionRef: AgentSessionRef | undefined
  ): ExternalSessionResumeSpec | null {
    if (!agentSessionRef?.externalKey) {
      return null;
    }
    const spec = options.externalSessionIndexer?.resolveExternalAgentSession(
      agentSessionRef.externalKey
    );
    if (
      !spec ||
      !externalAgentSessionRefsMatch(agentSessionRef, spec.agentSessionRef) ||
      !agentSessionTargetMatches(agentSessionRef, spec.target) ||
      (spec.cwd !== undefined &&
        !sameLocatedPath(
          agentSessionRef.cwd,
          locatedPathForTarget(spec.target, spec.cwd)
        ))
    ) {
      return null;
    }
    return spec;
  }

  function respawnRestoredSessions(): void {
    const state = getState();
    let restoredStateChanged = false;
    for (const session of Object.values(state.sessions)) {
      if (session.runtimeStatus.processState !== "exited") {
        const surface = state.surfaces[session.surfaceId];
        const pane = surface ? state.panes[surface.paneId] : undefined;
        const workspace = pane ? state.workspaces[pane.workspaceId] : undefined;
        if (workspace?.location.target.kind === "ssh") {
          // Remote keepers are reconciled from durable intent and authoritative
          // inventory. Desktop restore must never replacement-spawn them into
          // the local PTY host.
          continue;
        }
        const resumeSpec = resolveRestoredAgentSession(session.agentSessionRef);
        if (resumeSpec && surface && workspace) {
          session.launch = storedLaunchFromDto(
            resumeSpec.launch,
            workspace.location.target,
            session.runtimeMetadata.cwd
          );
          session.agentSessionRef = agentSessionRefFromExternal(
            resumeSpec.agentSessionRef,
            workspace.location.target,
            session.launch.cwd
          );
          restoredStateChanged = true;
        } else if (session.agentSessionRef) {
          const resumeTarget =
            surface &&
            workspace &&
            agentSessionTargetMatches(
              session.agentSessionRef,
              workspace.location.target
            ) &&
            sameLocatedPath(
              session.agentSessionRef.cwd,
              session.runtimeMetadata.cwd
            )
              ? workspace.location.target
              : undefined;
          const resumeLaunch = resumeTarget
            ? options.resolveAgentResumeLaunch?.(session.agentSessionRef)
            : undefined;
          if (resumeLaunch && resumeTarget) {
            session.launch = storedLaunchFromDto(
              {
                ...resumeLaunch,
                title: resumeLaunch.title ?? session.launch.title
              },
              resumeTarget,
              session.runtimeMetadata.cwd
            );
            restoredStateChanged = true;
          } else {
            // A persisted agent identity is data, not execution authority. When
            // the target runtime is gone, only a currently registered native
            // resume capability may replace it. Preserve the reference and
            // terminal Surface, but never replay a stale launch for an unknown or
            // unavailable integration.
            session.runtimeStatus = {
              processState: "exited",
              observationState: "observed",
              attachmentState: "detached"
            };
            session.shellInputReady = false;
            delete session.pid;
            delete session.exitCode;
            restoredStateChanged = true;
            continue;
          }
        }
        const workspaceId = pane?.workspaceId;
        if (!surface || !pane || !workspaceId) {
          continue;
        }
        // A restored session retains its ID but starts a new PTY generation.
        session.authToken = makeId("auth");
        restoredStateChanged = true;
        runEffects(
          [
            {
              type: "session.spawn",
              sessionId: session.id,
              surfaceId: session.surfaceId,
              workspaceId,
              launch: session.launch,
              initialSize: {
                cols: 120,
                rows: 30
              },
              sessionEnv: {
                KMUX_SOCKET_MODE: state.settings.socketMode,
                KMUX_WORKSPACE_ID: workspaceId,
                KMUX_SURFACE_ID: session.surfaceId,
                KMUX_SESSION_ID: session.id,
                KMUX_AUTH_TOKEN: session.authToken,
                TERM_PROGRAM: "kmux"
              }
            }
          ],
          true
        );
      }
    }
    if (restoredStateChanged) {
      options.snapshotStore.save(state, {
        cleanShutdown: false
      });
    }
  }

  async function checkpointTerminalHistory(): Promise<void> {
    const history = options.terminalHistory;
    if (!history) return;
    const state = getState();
    const sessions = state.settings.restoreWorkspacesAfterQuit
      ? Object.values(state.sessions).filter((session) =>
          ptyHost?.sessionRef(session.surfaceId, session.id)
        )
      : [];
    const identities = sessions.map((session) => ({
      surfaceId: session.surfaceId,
      sessionId: session.id
    }));
    try {
      history.retain(identities);
    } catch (error) {
      logDiagnostics("main.terminal-history.retention-failed", {
        message: String(error)
      });
    }
    await Promise.all(
      sessions.map(async (session) => {
        try {
          const snapshot = await ptyHost!.snapshot(
            session.id,
            session.surfaceId
          );
          if (!snapshot)
            throw new Error("Terminal did not supply a shutdown checkpoint");
          const { surfaceId, sessionId, cols, rows, vt } = snapshot;
          history.save({ surfaceId, sessionId, cols, rows, vt });
        } catch (error) {
          logDiagnostics("main.terminal-history.capture-failed", {
            surfaceId: session.surfaceId,
            message: error instanceof Error ? error.message : String(error)
          });
        }
      })
    );
  }

  function shutdown(
    shutdownOptions: { preserveWorkspaceLayout?: boolean } = {}
  ): void {
    shutdownStarted = true;
    if (persistTimer) {
      clearTimeout(persistTimer);
      persistTimer = null;
    }
    if (mainWindow) {
      options.persistWindowState(mainWindow);
    }
    if (store) {
      const currentState = store.getState();
      const restoreOnLaunch =
        currentState.settings.restoreWorkspacesAfterQuit ||
        shutdownOptions.preserveWorkspaceLayout === true;
      const shutdownSnapshot = restoreOnLaunch
        ? currentState
        : createWorkspaceGraphResetState(
            currentState,
            options.defaultShellPath
          );
      options.snapshotStore.save(shutdownSnapshot, {
        cleanShutdown: true,
        restoreOnLaunch
      });
      options.settingsStore.save(currentState.settings);
    }
  }

  async function shutdownAsync(
    shutdownOptions: { preserveWorkspaceLayout?: boolean } = {}
  ): Promise<void> {
    shutdownStarted = true;
    asyncPersistenceActive = true;
    if (persistTimer) {
      clearTimeout(persistTimer);
      persistTimer = null;
    }

    const tasks: PersistenceWriteTask[] = [];
    const currentWindow = mainWindow;
    if (currentWindow) {
      tasks.push({
        name: "window-state",
        save: () => options.persistWindowStateAsync(currentWindow)
      });
    }
    if (store) {
      const currentState = store.getState();
      const restoreOnLaunch =
        currentState.settings.restoreWorkspacesAfterQuit ||
        shutdownOptions.preserveWorkspaceLayout === true;
      const shutdownSnapshot = restoreOnLaunch
        ? currentState
        : createWorkspaceGraphResetState(
            currentState,
            options.defaultShellPath
          );
      tasks.push({
        name: "snapshot",
        save: () =>
          options.snapshotStore.saveAsync(shutdownSnapshot, {
            cleanShutdown: true,
            restoreOnLaunch
          })
      });
      tasks.push({
        name: "settings",
        save: () => options.settingsStore.saveAsync(currentState.settings)
      });
    }
    await settlePersistenceWrites(tasks);
  }

  async function flushPersistence(): Promise<void> {
    asyncPersistenceActive = true;
    if (persistTimer) {
      clearTimeout(persistTimer);
      persistTimer = null;
    }
    await persistCurrentStateAsync();
  }

  return {
    setStore(nextStore) {
      store = nextStore;
      suppressTerminalTypographyPatch += 1;
      try {
        terminalTypographyController.setSettings(
          nextStore.getState().settings.terminalTypography
        );
      } finally {
        suppressTerminalTypographyPatch -= 1;
      }
      shellState = buildShellStateSnapshot(0);
      options.snapshotStore.save(nextStore.getState(), {
        cleanShutdown: false
      });
    },
    setPtyHost(nextPtyHost) {
      ptyHost = nextPtyHost;
    },
    setDocumentService(nextDocumentService) {
      documentService = nextDocumentService;
    },
    setMainWindow(window) {
      mainWindow = window;
    },
    getState,
    getShellState,
    dispatchAppAction,
    dispatchMainFact,
    installDurableState,
    runEffects,
    syncWindowTitles,
    restoreInitialState,
    capabilityList,
    identify,
    previewTerminalTypography,
    reportTerminalTypographyProbe,
    getExternalAgentSessions,
    respawnRestoredSessions,
    flushPersistence,
    checkpointTerminalHistory,
    shutdown,
    shutdownAsync
  };
}

interface PersistenceWriteTask {
  name: string;
  save(): void | Promise<void>;
}

async function settlePersistenceWrites(
  tasks: PersistenceWriteTask[]
): Promise<void> {
  const results = await Promise.allSettled(
    tasks.map((task) => Promise.resolve().then(() => task.save()))
  );
  const failures = results.flatMap((result, index) =>
    result.status === "rejected"
      ? [
          {
            name: tasks[index]?.name ?? "unknown",
            error: result.reason
          }
        ]
      : []
  );
  if (failures.length === 0) {
    return;
  }
  const details = failures
    .map(({ name, error }) => {
      const message = error instanceof Error ? error.message : String(error);
      return `${name}: ${message}`;
    })
    .join("; ");
  throw new Error(`Persistence writes failed (${details})`);
}

function agentSessionTargetMatches(
  session: AgentSessionRef,
  target: WorkspaceTarget
): boolean {
  return (
    session.targetId === (target.kind === "local" ? "local" : target.targetId)
  );
}

export function shouldUseNativeShellBeep(
  platform: NodeJS.Platform = process.platform
): boolean {
  return platform !== "linux";
}

function playBellSound(playBellSoundOverride?: () => void): void {
  if (playBellSoundOverride) {
    playBellSoundOverride();
    return;
  }
  if (!shouldUseNativeShellBeep()) {
    logDiagnostics("main.effect.bell.sound.skipped", {
      reason: "native-shell-beep-disabled-on-linux"
    });
    return;
  }
  shell.beep();
}

function storedLaunchFromDto(
  launch: SessionLaunchConfig,
  target: WorkspaceTarget,
  fallbackCwd: LocatedPath
): StoredSessionLaunchConfig {
  return {
    ...launch,
    cwd:
      launch.cwd === undefined
        ? fallbackCwd
        : locatedPathForTarget(target, launch.cwd),
    args: launch.args ? [...launch.args] : undefined,
    env: launch.env ? { ...launch.env } : undefined
  };
}

function agentSessionRefFromExternal(
  ref: ExternalAgentSessionRef,
  target: WorkspaceTarget,
  cwd: LocatedPath
): AgentSessionRef {
  return {
    vendor: ref.vendor,
    id: ref.sessionId,
    targetId: target.kind === "ssh" ? target.targetId : "local",
    cwd,
    externalKey: ref.externalKey
  };
}

function clearSnapshotNotifications(state: AppState): void {
  state.notifications = [];
  for (const surface of Object.values(state.surfaces)) {
    surface.unreadCount = 0;
    surface.attention = false;
  }
}

function resetRestoredSessions(state: AppState): void {
  for (const session of Object.values(state.sessions)) {
    const surface = state.surfaces[session.surfaceId];
    if (
      terminalSessionForSurface(state, session.surfaceId)?.id !== session.id
    ) {
      continue;
    }
    const pane = state.panes[surface.paneId];
    const workspace = pane ? state.workspaces[pane.workspaceId] : undefined;
    if (workspace?.location.target.kind === "ssh") {
      session.runtimeStatus = {
        ...session.runtimeStatus,
        observationState: "unknown",
        attachmentState: "detached"
      };
      session.shellInputReady = false;
      delete session.pid;
      continue;
    }
    // An exited runtime is meaningful only within the process that observed
    // it. A persisted surface starts a fresh runtime epoch on the next launch.
    session.runtimeStatus = {
      processState: "pending",
      observationState: "unknown",
      attachmentState: "detached"
    };
    session.shellInputReady = false;
    delete session.pid;
    if (!session.launch.env?.KMUX_ORCHESTRATION_COMMAND_ID)
      delete session.exitCode;
  }
}

function externalAgentSessionRefsMatch(
  left: AgentSessionRef | undefined,
  right: ExternalAgentSessionRef | undefined
): boolean {
  return Boolean(
    left &&
    right &&
    left.vendor === right.vendor &&
    left.externalKey === right.externalKey &&
    left.id === right.sessionId
  );
}

function snapshotSource(
  result: SnapshotLoadResult
): InitialStateSnapshotSource {
  if (result.status !== "ok") return result;
  return {
    status: "ok",
    schemaVersion: result.record.schemaVersion,
    cleanShutdown: result.record.cleanShutdown,
    restoreOnLaunch: result.record.restoreOnLaunch
  };
}

type ShellGroup =
  | "window"
  | "workspaceRows"
  | "activeWorkspace"
  | "activeWorkspacePaneTree"
  | "notifications"
  | "settings"
  | "terminalTypography";

interface ShellPatchProfileContext {
  actionType?: AppAction["type"];
  actionWorkspaceId?: Id;
  actionPaneId?: Id;
  actionSurfaceId?: Id;
  actionSessionId?: Id;
  effectTypes?: AppEffect["type"][];
  surfaceMetadataFields?: string[];
}

function actionMayRemoveSurfaces(action: AppAction): boolean {
  return (
    action.type === "workspace.close" ||
    action.type === "workspace.closeOthers" ||
    action.type === "pane.close" ||
    action.type === "surface.close" ||
    action.type === "surface.closeOthers" ||
    action.type === "state.restore"
  );
}

function buildWorkspaceRowsPatch(
  currentRows: WorkspaceRowVm[],
  nextRows: WorkspaceRowVm[]
): WorkspaceRowsPatch | null {
  const currentById = new Map(
    currentRows.map((row) => [row.workspaceId, row] as const)
  );
  const nextById = new Map(
    nextRows.map((row) => [row.workspaceId, row] as const)
  );
  const remove = currentRows
    .map((row) => row.workspaceId)
    .filter((workspaceId) => !nextById.has(workspaceId));
  const upsert = nextRows.filter((row) => {
    const current = currentById.get(row.workspaceId);
    return !current || !isDeepStrictEqual(current, row);
  });
  const currentOrder = currentRows.map((row) => row.workspaceId);
  const nextOrder = nextRows.map((row) => row.workspaceId);
  const order = isDeepStrictEqual(currentOrder, nextOrder)
    ? undefined
    : nextOrder;

  if (remove.length === 0 && upsert.length === 0 && !order) {
    return null;
  }

  return {
    ...(upsert.length > 0 ? { upsert } : {}),
    ...(remove.length > 0 ? { remove } : {}),
    ...(order ? { order } : {})
  };
}

function shellGroupsFromMutation(
  mutation: AppMutationSummary
): Set<ShellGroup> {
  const groups = new Set<ShellGroup>();
  if (mutation.window) {
    groups.add("window");
  }
  if (mutation.workspaceRows) {
    groups.add("workspaceRows");
  }
  if (mutation.activeWorkspaceActivity) {
    groups.add("activeWorkspace");
  }
  if (mutation.activeWorkspacePaneTree) {
    groups.add("activeWorkspacePaneTree");
  }
  if (mutation.notifications) {
    groups.add("notifications");
  }
  if (mutation.settings) {
    groups.add("settings");
  }
  if (mutation.terminalTypography) {
    groups.add("terminalTypography");
  }
  return groups;
}

function shellPatchProfileContextForAction(
  action: AppAction,
  effects: AppEffect[]
): ShellPatchProfileContext {
  return {
    actionType: action.type,
    ...("workspaceId" in action
      ? { actionWorkspaceId: action.workspaceId }
      : {}),
    ...("paneId" in action ? { actionPaneId: action.paneId } : {}),
    ...("surfaceId" in action ? { actionSurfaceId: action.surfaceId } : {}),
    ...("sessionId" in action ? { actionSessionId: action.sessionId } : {}),
    effectTypes: effects.map((effect) => effect.type),
    ...(action.type === "surface.metadata"
      ? { surfaceMetadataFields: surfaceMetadataFieldsFromAction(action) }
      : {})
  };
}

function surfaceMetadataFieldsFromAction(
  action: Extract<AppAction, { type: "surface.metadata" }>
): string[] {
  const fields: string[] = [];
  if (action.cwd !== undefined) {
    fields.push("cwd");
  }
  if (action.title !== undefined) {
    fields.push("title");
  }
  if ("branch" in action) {
    fields.push("branch");
  }
  if ("gitRepository" in action) {
    fields.push("gitRepository");
  }
  if (action.ports !== undefined) {
    fields.push("ports");
  }
  if (action.attention !== undefined) {
    fields.push("attention");
  }
  if (action.unreadDelta !== undefined) {
    fields.push("unreadDelta");
  }
  return fields;
}

function areTerminalTypographySettingsEqual(
  left: TerminalTypographySettings,
  right: TerminalTypographySettings
): boolean {
  return (
    left.preferredTextFontFamily === right.preferredTextFontFamily &&
    left.fontSize === right.fontSize &&
    left.lineHeight === right.lineHeight &&
    left.preferredSymbolFallbackFamilies.length ===
      right.preferredSymbolFallbackFamilies.length &&
    left.preferredSymbolFallbackFamilies.every(
      (fontFamily, index) =>
        fontFamily === right.preferredSymbolFallbackFamilies[index]
    )
  );
}
