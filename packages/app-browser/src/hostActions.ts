/** ready: an agent can take a message. setup: dohc opened Agents in Settings. busy: wait and press again. */
export type AppAskAgent = "ready" | "sent" | "setup" | "busy" | "unavailable";

/** The owner's finished work since `after`, as the owner allowed in the app's review card. */
export type AppWorkSummary =
  | { on: false }
  | {
      on: true;
      arrivals: Array<{ id: number; kind: "page" | "app"; by: "person" | "agent"; first: boolean }>;
    };

/** A share-link visitor signed in to the link's apps. */
export interface AppUser {
  appUserId: string;
  email: string;
}

export interface AppOpenCollectionRequest {
  table: string;
  dataset?: string;
  history: boolean;
  record?: string | number;
}

/** What each host action's handler receives (the app's request, checked) and what the app receives. */
interface HostActions {
  notice: [{ message: string; detail?: string }, { recorded: boolean }];
  /** The app's frame shows nothing after an uncaught error. `message` is that error, as the app threw it. */
  crashed: [{ message: string }, { recorded: boolean }];
  openCollection: [AppOpenCollectionRequest, boolean];
  workSummary: [{ after: number }, AppWorkSummary];
  openAccess: [Record<string, never>, boolean];
  askAgent: [{ text?: string }, AppAskAgent];
  openFile: [{ path: string }, boolean];
  /** null: this host has no app sign-in. Owners and members run as their own account. */
  appUser: [Record<string, never>, { user: AppUser | null } | null];
  signIn: [Record<string, never>, boolean];
  signOut: [Record<string, never>, boolean];
}

export type HostActionName = keyof HostActions;

/** `activated`: the app's press reached this host. The host's own press check still applies. */
export interface HostActionCall {
  activated: boolean;
  signal: AbortSignal;
}

/** A host grants an action by giving its handler, and only those. */
export type HostActionHandlers = {
  [N in HostActionName]?: (
    input: HostActions[N][0],
    call: HostActionCall,
  ) => HostActions[N][1] | Promise<HostActions[N][1]>;
};

export interface HostActionRejection {
  status: 400 | 413;
  error?: { code: string; message: string };
}

export interface HostActionGate {
  /** null: `body.op` names no host action. Synchronous; the `id` and `op` keys are not checked. */
  accept(
    body: unknown,
  ): null | { reject: HostActionRejection } | { run(call: HostActionCall): Promise<unknown> };
}

/**
 * Every host action's rules in one table: its body check, press, lane and cooldown, and its answer when refused or
 * busy. The page broker runs a gate in the bootstrap page; desktop main's own checks stay the guard.
 * `run` never rejects. An action with no handler, a lane in flight, a missing press, or a cooldown answers without the
 * handler; a handler that throws is refused. Self-contained: bootstraps inject this function's source text.
 * `openCooldownMs`: main waits 5 s; the page broker 1 s, the phone's only open wait.
 */
export function hostActionGate(
  handlers: HostActionHandlers = {},
  openCooldownMs = 5000,
): HostActionGate {
  type Body = Record<string, unknown>;
  type Checked = Body | { reject: HostActionRejection } | undefined;
  interface Action {
    check(body: Body, keys: string): Checked;
    answer(value: unknown): unknown;
    press?: true;
    lane?: { busy: boolean; nextAt: number; ms: number };
    busy?: unknown;
    coolsAtStart?: true;
    coolsAfter?(answer: unknown): boolean;
    /** Whether the cooldown applies to this input. */
    waits?(input: Body): boolean;
  }
  const line = (v: unknown, max: number): v is string =>
    typeof v === "string" && v.trim() !== "" && v.length <= max && !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(v);
  const datasetKey = (v: unknown) =>
    typeof v === "string" &&
    /^[a-z][a-z0-9_-]{0,63}$/.test(v) &&
    v !== "prototype" &&
    v !== "constructor";
  const bool = (v: unknown) => v === true;
  const refuse = (status: 400 | 413, code: string, message: string): Checked => ({
    reject: { status, error: { code, message } },
  });
  const lanes = {
    notice: { busy: false, nextAt: 0, ms: 5000 },
    crashed: { busy: false, nextAt: 0, ms: 5000 },
    open: { busy: false, nextAt: 0, ms: openCooldownMs },
    ask: { busy: false, nextAt: 0, ms: 10_000 },
  };
  const opens = { answer: bool, press: true, lane: lanes.open, busy: false } as const;
  const actions: Record<HostActionName, Action> = {
    notice: {
      check: (b, keys) =>
        (keys === "message" || keys === "detail,message") &&
        line(b.message, 200) &&
        (!Object.hasOwn(b, "detail") || line(b.detail, 500))
          ? { message: b.message, ...(typeof b.detail === "string" ? { detail: b.detail } : {}) }
          : undefined,
      answer: (v) => ({ recorded: (v as { recorded?: unknown } | undefined)?.recorded === true }),
      lane: lanes.notice,
      busy: { recorded: false },
      coolsAfter: (v) => (v as { recorded: boolean }).recorded,
    },
    crashed: {
      check: (b, keys) =>
        keys === "message" && line(b.message, 500) ? { message: b.message } : undefined,
      answer: (v) => ({ recorded: (v as { recorded?: unknown } | undefined)?.recorded === true }),
      lane: lanes.crashed,
      busy: { recorded: false },
      coolsAfter: (v) => (v as { recorded: boolean }).recorded,
    },
    openCollection: {
      ...opens,
      check: (b) =>
        Object.keys(b).every((key) =>
          ["id", "op", "table", "dataset", "history", "record"].includes(key),
        ) &&
        typeof b.table === "string" &&
        /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(b.table) &&
        (!Object.hasOwn(b, "dataset") || datasetKey(b.dataset)) &&
        (!Object.hasOwn(b, "history") || typeof b.history === "boolean") &&
        (b.record === undefined ||
          (b.history !== true &&
            (typeof b.record === "string"
              ? b.record !== "" && b.record.length <= 1024
              : Number.isSafeInteger(b.record))))
          ? {
              table: b.table,
              history: b.history === true,
              ...(typeof b.dataset === "string" ? { dataset: b.dataset } : {}),
              ...(b.record === undefined ? {} : { record: b.record }),
            }
          : undefined,
      coolsAtStart: true,
    },
    workSummary: {
      check: (b, keys) =>
        keys === "after" && Number.isSafeInteger(b.after) && (b.after as number) >= 0
          ? { after: b.after }
          : undefined,
      answer: (v) => {
        const summary = v as { on?: unknown; arrivals?: unknown } | undefined;
        return summary?.on === true && Array.isArray(summary.arrivals)
          ? { on: true, arrivals: summary.arrivals }
          : { on: false };
      },
    },
    openAccess: {
      ...opens,
      check: (_b, keys) => (keys === "" ? {} : undefined),
      coolsAtStart: true,
    },
    askAgent: {
      check: ({ text }, keys) =>
        (keys !== "" && keys !== "text") || (text !== undefined && typeof text !== "string")
          ? undefined
          : typeof text !== "string"
            ? {}
            : text.trim() === "" || /[^\P{Cc}\n]/u.test(text)
              ? refuse(
                  400,
                  "invalid_text",
                  "An agent message needs text, and no control characters other than line breaks.",
                )
              : text.length > 2000
                ? refuse(
                    413,
                    "payload_too_large",
                    `An agent message exceeded its limit of 2000 characters (used ${text.length} characters).`,
                  )
                : { text },
      answer: (v) =>
        v === "ready" || v === "sent" || v === "setup" || v === "busy" ? v : "unavailable",
      press: true,
      // Every ask holds the lane; only a message waits, and only after one was sent.
      lane: lanes.ask,
      busy: "busy",
      coolsAfter: (v) => v === "sent",
      waits: (input) => input.text !== undefined,
    },
    openFile: {
      ...opens,
      check: (b, keys) =>
        keys === "path" && typeof b.path === "string" && b.path.length <= 1024
          ? { path: b.path }
          : undefined,
      // A path that opens nothing doesn't keep the next press waiting.
      coolsAfter: bool,
    },
    appUser: {
      check: (_b, keys) => (keys === "" ? {} : undefined),
      answer: (v) => {
        if (!v || typeof v !== "object" || !("user" in v)) return null;
        const user = v.user as Record<string, unknown> | null;
        if (user === null) return { user: null };
        return typeof user?.appUserId === "string" && typeof user.email === "string"
          ? { user: { appUserId: user.appUserId, email: user.email } }
          : null;
      },
    },
    signIn: { ...opens, check: (_b, keys) => (keys === "" ? {} : undefined), coolsAtStart: true },
    signOut: { ...opens, check: (_b, keys) => (keys === "" ? {} : undefined), coolsAtStart: true },
  };
  return {
    accept(body) {
      if (!body || typeof body !== "object" || Array.isArray(body)) return null;
      const b = body as Body;
      const name = typeof b.op === "string" && b.op.startsWith("host.") ? b.op.slice(5) : "";
      if (!Object.hasOwn(actions, name)) return null;
      const action = actions[name as HostActionName];
      const rest = Object.keys(b).filter((key) => key !== "id" && key !== "op");
      // A lone "" key would join to "", the same as no keys.
      if (rest.includes("")) return { reject: { status: 400 } };
      const keys = rest.sort().join();
      const input = action.check(b, keys);
      if (!input) return { reject: { status: 400 } };
      if ("reject" in input) return input as { reject: HostActionRejection };
      return {
        async run(call) {
          const handler = Object.hasOwn(handlers, name)
            ? (handlers as Record<string, unknown>)[name]
            : undefined;
          const refused = action.answer(undefined),
            lane = action.lane;
          if (typeof handler !== "function") return refused;
          if (lane?.busy) return action.busy;
          if (action.press && !call.activated) return refused;
          const waits = !action.waits || action.waits(input);
          if (lane && waits && Date.now() < lane.nextAt) return action.busy;
          if (lane) {
            lane.busy = true;
            if (action.coolsAtStart) lane.nextAt = Date.now() + lane.ms;
          }
          let answer = refused;
          try {
            answer = action.answer(await handler(input, call));
          } catch {
          } finally {
            if (lane) lane.busy = false;
          }
          if (lane && waits && action.coolsAfter?.(answer)) lane.nextAt = Date.now() + lane.ms;
          return answer;
        },
      };
    },
  };
}
