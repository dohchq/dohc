import type { ServerProblemKind } from "@dohc/interface-words/account";
import {
  isInQuietHours,
  nextQuietHoursChangeMs,
  type PushNotificationPreferences,
  type PushNotificationPreferencesPatch,
} from "@dohc/workspace-contracts/push-subscriptions";
import { isFields, listWorkspaces, type AccountWorkspace } from "../server/api";
import type { SignIn } from "../server/account";
import { requestGenerations, ServerError, shownProblem } from "../server/client";
import type { KeptStore } from "../server/keptStore";
import type { WorkspaceListStore } from "../server/workspaceList";
import {
  patchPushPreferences,
  readPushPreferences,
  type PhoneStatus,
  type PushDevices,
} from "../server/pushDevices";
import { readRegistration, saveRegistration } from "../server/pushRegistration";

export type Permission = "granted" | "denied" | "undetermined";

export interface NativeAlerts {
  /** Android can block alerts with sound and without it apart. `sound` is null until the choice is known. */
  permission(sound: boolean | null): Promise<Permission>;
  ask(sound: boolean | null): Promise<Permission>;
  /** What the server alerts this phone by. Android makes it for one sign-in and server key, and `reuse` keeps the last. */
  token(request: TokenRequest): Promise<string>;
  onToken(listener: (token: string) => void): () => void;
  /** Ends what alerts this phone could still take, before the server knows: those turned off, or not allowed. */
  release?(): void;
}

export interface TokenRequest {
  readonly owner: string;
  readonly serverKey: string | undefined;
  readonly reuse: boolean;
  readonly live: () => boolean;
}

/** Google's push service didn't register this phone. The server and the phone's own storage are fine. */
export class NotRegisteredError extends Error {}

export type AlertsState =
  | { readonly status: "loading" }
  | { readonly status: "unavailable"; readonly needsPlayServices?: true }
  | {
      readonly status: "ready";
      readonly on: boolean;
      readonly confirmed: boolean;
      readonly denied: boolean;
      readonly busy: boolean;
      readonly problem: ServerProblemKind | "kept" | "not-registered" | null;
      readonly preferences: PushNotificationPreferences | null;
      readonly clockOffsetMs: number;
      readonly preferencesBusy: ReadonlySet<string>;
      readonly preferencesProblem: ServerProblemKind | null;
    };

export type AlertsSummaryKind =
  | "on"
  | "off"
  | "paused"
  | "quiet-hours"
  | "muted"
  | "blocked"
  | "needs-attention"
  | "unavailable";

export interface Alerts {
  state(): AlertsState;
  subscribe(listener: () => void): () => void;
  generation(): number | null;
  /** The generation kept on this phone, before the server has answered, as when a reply to an alert starts the app. */
  savedGeneration(): Promise<number | null>;
  sync(): Promise<void>;
  retry(): void;
  turnOn(): void;
  turnOff(): void;
  updatePreferences(key: string, patch: PushNotificationPreferencesPatch): void;
  retryPreferences(): void;
  stop(): void;
}

const EMPTY_BUSY: ReadonlySet<string> = new Set();
const READY: Extract<AlertsState, { status: "ready" }> = {
  status: "ready",
  on: false,
  confirmed: false,
  denied: false,
  busy: false,
  problem: null,
  preferences: null,
  clockOffsetMs: 0,
  preferencesBusy: EMPTY_BUSY,
  preferencesProblem: null,
};

export function alertsSummary(
  state: AlertsState,
  ownedShownWorkspaceIds: readonly string[],
  nowMs: number,
): AlertsSummaryKind | null {
  if (state.status === "loading") return null;
  if (state.status === "unavailable") return "unavailable";
  if (state.denied) return "blocked";
  if (state.problem !== null || !state.confirmed || state.preferencesProblem !== null)
    return "needs-attention";
  if (!state.on) return "off";
  const prefs = state.preferences;
  if (prefs) {
    const relayNow = nowMs + state.clockOffsetMs;
    if (prefs.pausedUntilMs !== null && prefs.pausedUntilMs > relayNow) return "paused";
    if (isInQuietHours(prefs.quietHours, relayNow)) return "quiet-hours";
    const { categories, mutedWorkspaceIds } = prefs;
    if (!categories.mention && !categories.dm && !categories.reply && !categories.agent)
      return "muted";
    if (
      ownedShownWorkspaceIds.length > 0 &&
      ownedShownWorkspaceIds.every((id) => mutedWorkspaceIds.includes(id))
    )
      return "muted";
  }
  return "on";
}

export function nextAlertsBoundaryMs(state: AlertsState, nowMs: number): number | null {
  if (state.status !== "ready" || !state.preferences) return null;
  const relayNow = nowMs + state.clockOffsetMs;
  const { pausedUntilMs, quietHours } = state.preferences;
  const pauseEnd = pausedUntilMs !== null && pausedUntilMs > relayNow ? pausedUntilMs : null;
  const quietChange = nextQuietHoursChangeMs(quietHours, relayNow);
  const boundary =
    pauseEnd === null
      ? quietChange
      : quietChange === null
        ? pauseEnd
        : Math.min(pauseEnd, quietChange);
  return boundary === null ? null : boundary - state.clockOffsetMs;
}

export function createAlerts(options: {
  readonly signIn: SignIn;
  readonly store: KeptStore;
  readonly native: NativeAlerts;
  readonly devices: PushDevices;
  readonly onWorkspaceMissing?: () => void;
}): Alerts {
  const { signIn, store, native, devices } = options;
  const owner = { origin: signIn.origin, userId: signIn.userId };
  const controller = new AbortController();
  const listeners = new Set<() => void>();
  const prefReads = requestGenerations();
  const pendingPrefs = new Set<string>();
  const retryPatches = new Map<string, PushNotificationPreferencesPatch>();
  let state: AlertsState = { status: "loading" };
  let preferences: PushNotificationPreferences | null = null;
  let clockOffsetMs = 0;
  let preferencesProblem: ServerProblemKind | null = null;
  let wanted: boolean | null = null;
  let requested: boolean | null = null;
  let generation: number | null = null;
  let lastPermission: Permission | null = null;
  let latest: string | null = null;
  let pushed: string | null = null;
  /** The token this sign-in last bound, while the server keeps that binding. */
  let bound: string | null = null;
  let fetching = false;
  let running = false;
  let again = false;
  let choosing = false;
  /** Whether this sync has registered again for a changed server key, which it does once. */
  let keyChanged = false;
  let prefWriteQueue: Promise<void> = Promise.resolve();
  const live = () => !controller.signal.aborted && signIn.isCurrent();
  const sound = () => preferences?.sound ?? null;

  /** Ends what this phone could still take, at once and also offline. An address from before it is no use any more. */
  function release() {
    native.release?.();
    pushed = null;
  }

  function set(next: AlertsState) {
    if (!live()) return;
    state = next;
    for (const listener of listeners) listener();
  }

  const ready = (change: Partial<Extract<AlertsState, { status: "ready" }>>) =>
    set({
      ...(state.status === "ready"
        ? state
        : { ...READY, preferences, clockOffsetMs, preferencesProblem }),
      ...change,
    });

  async function save(alerts: boolean, next: number | null) {
    if (alerts === wanted && next === generation) return;
    await saveRegistration(store, owner, alerts, next, live);
    if (!live()) return;
    wanted = alerts;
    generation = next;
  }

  async function loadPreferences(): Promise<boolean> {
    if (!live() || pendingPrefs.size > 0 || retryPatches.size > 0) return true;
    const req = prefReads.next();
    try {
      const answer = await readPushPreferences(signIn.client, controller.signal);
      if (!live() || !prefReads.isLatest(req) || pendingPrefs.size > 0 || retryPatches.size > 0)
        return true;
      if (!answer.available) {
        set({ status: "unavailable" });
        return false;
      }
      preferences = answer.preferences;
      clockOffsetMs = answer.serverNowMs - Date.now();
      preferencesProblem = null;
      if (state.status === "ready") ready({ preferences, clockOffsetMs, preferencesProblem });
    } catch (error) {
      if (!live() || !prefReads.isLatest(req) || pendingPrefs.size > 0 || retryPatches.size > 0)
        return true;
      if (error instanceof ServerError && error.problem === "not-found") return true;
      const problem = shownProblem(error);
      if (problem !== null) {
        preferencesProblem = problem;
        if (state.status === "ready") ready({ preferencesProblem });
      }
    }
    return true;
  }

  async function reconcile(): Promise<void> {
    if (wanted === null) {
      const row = await readRegistration(store, owner);
      if (!live() || row?.signingOut) return;
      wanted = row?.alerts ?? false;
      generation = row?.generation ?? null;
    }
    let permission = await native.permission(sound());
    if (!live()) return;
    lastPermission = permission;
    if (!wanted || permission !== "granted") release();
    let status: PhoneStatus = await devices.read(signIn.client, controller.signal);
    if (!live()) return;
    if (!status.available)
      return set({
        status: "unavailable",
        ...(status.needsPlayServices ? { needsPlayServices: true } : {}),
      });
    if (!(await loadPreferences()) || !live()) return;
    // Read again, now that the sound choice is known.
    permission = await native.permission(sound());
    if (!live()) return;
    lastPermission = permission;
    const want = wanted && permission === "granted";
    // Turned off, or no longer allowed, since this sync began. The choice syncs again after it.
    const stillWanted = () => wanted === true && live();
    if (!want) release();
    if (want) {
      // Google may have announced one made with a server key that has changed since.
      if (pushed !== null && status.serverKey && !devices.valid(pushed, status.serverKey))
        pushed = null;
      fetching = pushed === null;
      // A binding the server no longer holds may have ended because its token no longer works.
      const { serverKey } = status;
      const request: TokenRequest = {
        owner: `${owner.origin} ${owner.userId}`,
        serverKey,
        reuse: status.enabled && status.generation === generation,
        live: stillWanted,
      };
      const token = pushed ?? (await native.token(request).finally(() => (fetching = false)));
      pushed = null;
      if (!stillWanted()) return;
      latest = token;
      if (!devices.valid(token, serverKey)) throw new ServerError("invalid");
      // A return to the front sends nothing when the server still holds the token bound last, at the saved generation.
      if (token !== bound || !status.enabled || status.generation !== generation) {
        bound = null;
        try {
          status = await devices.bind(signIn.client, token, controller.signal);
        } catch (error) {
          // The server took a new key since this sync read it, so the address made with the old one is refused.
          if (
            error instanceof ServerError &&
            error.code === "conflict" &&
            serverKey &&
            !keyChanged
          ) {
            const now = await devices.read(signIn.client, controller.signal);
            if (now.available && now.serverKey !== serverKey) {
              keyChanged = again = true;
              return;
            }
          }
          throw error;
        }
        if (status.available && status.enabled) bound = token;
      }
    } else if (status.enabled && status.generation !== null) {
      bound = null;
      status = await devices.remove(signIn.client, status.generation, controller.signal);
    }
    if (!live() || choosing) return;
    await save(wanted, status.available && status.enabled ? status.generation : null);
    ready({
      on: want,
      confirmed: true,
      denied: wanted && permission === "denied",
      problem: null,
    });
  }

  async function sync(): Promise<void> {
    if (running) {
      again = true;
      return;
    }
    running = true;
    keyChanged = false;
    try {
      do {
        again = false;
        try {
          await reconcile();
        } catch (error) {
          const problem =
            error instanceof ServerError
              ? shownProblem(error)
              : error instanceof NotRegisteredError
                ? "not-registered"
                : "kept";
          if (problem !== null) {
            const on =
              lastPermission !== null
                ? wanted === true && lastPermission === "granted"
                : state.status === "ready"
                  ? state.on
                  : false;
            ready({
              on,
              problem,
              confirmed: false,
              denied: wanted === true && lastPermission === "denied",
            });
          }
        }
      } while (again && live());
    } finally {
      running = false;
      if (state.status === "ready") ready({ busy: false });
    }
  }

  async function change(alerts: boolean | null) {
    if (!live() || state.status !== "ready" || state.busy) return;
    if (alerts !== null) requested = alerts;
    ready({ busy: true });
    try {
      if (requested !== null) {
        if (requested) await native.ask(sound()).catch(() => undefined);
        if (!live()) return;
        choosing = true;
        await save(requested, generation).finally(() => (choosing = false));
        if (!live()) return;
        // A sync already under way could hold up the one that would do this.
        if (!requested) release();
        requested = null;
      }
    } catch {
      return ready({ busy: false, problem: "kept" });
    }
    await sync();
  }

  function queuePreferencePatch(key: string, patch: PushNotificationPreferencesPatch): void {
    pendingPrefs.add(key);
    prefReads.next();
    const run = async () => {
      let missing = false;
      try {
        const answer = await patchPushPreferences(signIn.client, patch, controller.signal);
        if (!live()) return;
        if (!answer.available) return set({ status: "unavailable" });
        retryPatches.delete(key);
        preferences = answer.preferences;
        clockOffsetMs = answer.serverNowMs - Date.now();
        if (retryPatches.size === 0) preferencesProblem = null;
        ready({ preferences, clockOffsetMs, preferencesProblem });
        // Alerts with sound and without it can be blocked apart.
        if (patch.sound !== undefined && native.release) void sync();
      } catch (error) {
        if (!live()) return;
        if (error instanceof ServerError && error.problem === "not-found") {
          retryPatches.delete(key);
          if (retryPatches.size === 0) preferencesProblem = null;
          missing = true;
          return;
        }
        const problem = shownProblem(error);
        if (problem !== null) {
          if (problem === "offline" || problem === "server-busy") retryPatches.set(key, patch);
          else retryPatches.delete(key);
          preferencesProblem = problem;
          if (state.status === "ready") ready({ preferencesProblem });
        }
      } finally {
        pendingPrefs.delete(key);
        if (live() && state.status === "ready")
          ready({ preferencesBusy: new Set(pendingPrefs), preferencesProblem });
        if (missing && live()) {
          options.onWorkspaceMissing?.();
          if (pendingPrefs.size === 0) void loadPreferences();
        }
      }
    };
    prefWriteQueue = prefWriteQueue.then(run, run);
  }

  function updatePreferences(key: string, patch: PushNotificationPreferencesPatch): void {
    if (!live() || state.status !== "ready" || pendingPrefs.has(key)) return;
    retryPatches.delete(key);
    if (retryPatches.size === 0) preferencesProblem = null;
    queuePreferencePatch(key, patch);
    ready({ preferencesBusy: new Set(pendingPrefs), preferencesProblem });
  }

  function retryPreferences(): void {
    if (!live() || state.status !== "ready") return;
    if (retryPatches.size === 0) {
      void loadPreferences();
      return;
    }
    for (const [key, patch] of [...retryPatches.entries()]) {
      if (!pendingPrefs.has(key)) queuePreferencePatch(key, patch);
    }
    ready({ preferencesBusy: new Set(pendingPrefs) });
  }

  const stopToken = native.onToken((token) => {
    if (fetching || token === latest) return;
    latest = pushed = token;
    void sync();
  });
  return {
    state: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    generation: () => generation,
    async savedGeneration() {
      if (generation !== null) return generation;
      const row = await readRegistration(store, owner);
      return row && !row.signingOut ? row.generation : null;
    },
    sync,
    retry: () => void change(null),
    turnOn: () => void change(true),
    turnOff: () => void change(false),
    updatePreferences,
    retryPreferences,
    stop() {
      controller.abort();
      stopToken();
    },
  };
}

export function tapData(request: { content: { data?: unknown }; trigger: unknown }): unknown {
  const { content, trigger } = request;
  if (isFields(content.data)) return content.data;
  return isFields(trigger) && trigger.type === "push" ? trigger.payload : content.data;
}

const id = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= 256;

export type AlertOpenTarget = {
  readonly workspaceId: string;
  readonly threadId: string;
  readonly messageId: string;
};

export function alertTarget(
  data: unknown,
  generation: number | null,
  workspaces: readonly AccountWorkspace[],
): AlertOpenTarget | null {
  if (!isFields(data) || generation === null || data.generation !== generation) return null;
  const { workspaceId, threadId, messageId } = data;
  if (!id(workspaceId) || !id(threadId) || !id(messageId)) return null;
  const entry = workspaces.find((item) => item.workspaceId === workspaceId);
  return entry?.showOnPhone && entry.canOpen ? { workspaceId, threadId, messageId } : null;
}

export async function openTap(
  signIn: SignIn,
  data: unknown,
  generation: () => number | null,
  list: Pick<WorkspaceListStore, "fresh"> | null,
) {
  // A push that names no workspace chat, such as an old direct message's, opens Home without reading the list.
  if (!isFields(data) || !id(data.workspaceId) || !id(data.threadId) || !id(data.messageId))
    return signIn.isCurrent() ? "home" : null;
  try {
    const workspaces = await (list ? list.fresh() : listWorkspaces(signIn.client));
    if (!signIn.isCurrent()) return null;
    return alertTarget(data, generation(), workspaces) ?? "home";
  } catch (error) {
    const problem = shownProblem(error);
    if (!signIn.isCurrent() || problem === null) return null;
    return problem === "offline" || problem === "server-busy" ? problem : "home";
  }
}
