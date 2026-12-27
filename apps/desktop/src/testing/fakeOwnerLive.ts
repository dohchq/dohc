import { LIVE_FRAME_DECLARED_SUBMIT_MAX_BYTES } from "@dohc/live-session-contract/live-frame";
import { vi } from "vitest";
import type {
  NativeOwnerDeliveryPassOptions,
  runNativeOwnerDeliveryPass,
} from "../workspaces/nativeOwnerDelivery";
import type { ServerOwnerDelivery } from "../workspaces/ownerLiveDelivery";
import type { OwnerEngineCalls, OwnerLiveEngine, OwnerOutbox } from "../workspaces/ownerLiveEngine";
import type {
  OwnerLiveQuarantineRecord,
  readOwnerLiveQueue,
} from "../workspaces/ownerLiveQuarantine";

type Calls = { [Name in keyof OwnerEngineCalls]: ReturnType<typeof vi.fn<OwnerEngineCalls[Name]>> };
type QueueRow = OwnerLiveQuarantineRecord & { outboxId: string };
type Session = NonNullable<Awaited<ReturnType<ServerOwnerDelivery["connect"]>>>;
/** A delivery pass as the fake engine runs it, on the outbox's client, session and hold. */
export type FakeOwnerPass = Omit<NativeOwnerDeliveryPassOptions, "client" | "refusals"> & {
  client: OwnerEngineCalls;
  hold<T>(work: () => Promise<T>): Promise<T>;
};

const unexpected = (what: string) => async (): Promise<never> => {
  throw new Error(`Unexpected ${what}.`);
};

/**
 * The engine port, in memory. Each restart retires the outboxes it handed out.
 * The owner's queues are its `deliver`, `readQuarantines`, `readQueue` and
 * `retryQuarantine`, each given the outbox's client and session handle.
 */
export function fakeOwnerEngine() {
  let generation = 1;
  const ended = () => new Error("This live editing session ended.");
  const client: Calls = {
    ownerYDocStopList: vi.fn<OwnerEngineCalls["ownerYDocStopList"]>(async () => []),
    ownerYDocStopRequest: vi.fn<OwnerEngineCalls["ownerYDocStopRequest"]>(
      unexpected("Stop request"),
    ),
    ownerYDocStopRetired: vi.fn<OwnerEngineCalls["ownerYDocStopRetired"]>(async () => {}),
    ownerYDocStopClear: vi.fn<OwnerEngineCalls["ownerYDocStopClear"]>(unexpected("Resume")),
    ownerYDocRelease: vi.fn<OwnerEngineCalls["ownerYDocRelease"]>(unexpected("release")),
    ownerYDocListDrafts: vi.fn<OwnerEngineCalls["ownerYDocListDrafts"]>(async () => ({
      drafts: [],
      next: null,
    })),
    ownerYDocPause: vi.fn<OwnerEngineCalls["ownerYDocPause"]>(unexpected("pause")),
    ownerYDocPausedCopy: vi.fn<OwnerEngineCalls["ownerYDocPausedCopy"]>(async () => null),
    ownerYDocPausedCopyWritten: vi.fn<OwnerEngineCalls["ownerYDocPausedCopyWritten"]>(
      unexpected("paused copy"),
    ),
    ownerYDocReadState: vi.fn<OwnerEngineCalls["ownerYDocReadState"]>(async () => ({
      revision: 1,
      acceptedCursor: 0,
      nativeHeadSequence: 0,
      stateVector: Buffer.alloc(0),
    })),
    ownerYDocApplyAcceptedFrame: vi.fn<OwnerEngineCalls["ownerYDocApplyAcceptedFrame"]>(
      unexpected("accepted save"),
    ),
  };
  const engine = {
    client,
    deliver: vi.fn<
      (
        pass: FakeOwnerPass,
      ) => Promise<Awaited<ReturnType<typeof runNativeOwnerDeliveryPass>> | "unbound">
    >(async () => "empty"),
    readQuarantines: vi.fn<
      (
        client: OwnerEngineCalls,
        handle: string,
        options?: Parameters<OwnerOutbox["readQuarantines"]>[0],
      ) => Promise<OwnerLiveQuarantineRecord[]>
    >(async () => []),
    readQueue: vi.fn<
      (
        client: OwnerEngineCalls,
        handle: string,
        row: QueueRow,
      ) => ReturnType<typeof readOwnerLiveQueue>
    >(unexpected("queue read")),
    retryQuarantine: vi.fn<
      (client: OwnerEngineCalls, handle: string, row: QueueRow) => Promise<void>
    >(async () => {}),
    /** The session handle runs get now. */
    handle: () => (generation === 1 ? "workspace-handle" : `workspace-handle-${generation}`),
    /** The engine restarted: every outbox handed out before now is retired. */
    restart() {
      generation += 1;
    },
    /** The client calls, in the order they were made. */
    methods(): string[] {
      return Object.entries(client)
        .flatMap(([name, call]) => call.mock.invocationCallOrder.map((order) => ({ name, order })))
        .sort((a, b) => a.order - b.order)
        .map(({ name }) => name);
    },
    port: undefined as unknown as OwnerLiveEngine,
  };
  const outbox = (attached: boolean): OwnerOutbox => {
    const at = generation,
      handle = engine.handle();
    const assertCurrent = () => {
      if (at !== generation) throw ended();
    };
    // An attached outbox takes the session one call at a time, and never after it retired.
    const hold = async <T>(work: () => Promise<T>): Promise<T> => {
      if (attached) assertCurrent();
      return work();
    };
    return {
      client,
      handle,
      assertCurrent,
      deliver: ((pass: Omit<FakeOwnerPass, "client" | "workspaceHandle" | "hold">) =>
        engine.deliver({
          ...pass,
          client,
          workspaceHandle: handle,
          hold,
        })) as OwnerOutbox["deliver"],
      readQuarantines: (options) => hold(() => engine.readQuarantines(client, handle, options)),
      readQueue: (row) => hold(() => engine.readQueue(client, handle, row)),
      retryQuarantine: (row) => hold(() => engine.retryQuarantine(client, handle, row)),
    };
  };
  engine.port = {
    async run(_workspace, work) {
      return work(outbox(false));
    },
    async runIfReady(_workspace, work) {
      return work(outbox(false));
    },
    async attach() {
      return outbox(true);
    },
  };
  return engine;
}

function ownerDeliveryBudgets() {
  return {
    nativeClient: { aggregateBytes: 100_000_000, maxUploads: 2 },
    frames: {
      receive: {
        maxFrameBytes: LIVE_FRAME_DECLARED_SUBMIT_MAX_BYTES,
        maxStateVectorBytes: 1024,
        maxUpdateBytes: 4096,
        maxSyncBytes: 4096,
      },
      maxQueuedBytes: 4096,
      maxQueuedFrames: 32,
      maxControlBytes: 4096,
      maxControlFrames: 8,
      maxAssemblyBytes: 4096,
    },
  };
}

export function fakeDesktopOwnerConfig(
  nativeConfigPath: string,
  { attemptTimeoutMs = 5000, retryDelayMs = 1000 } = {},
) {
  const binding = {
    workspaceId: "workspace",
    mainVersionId: "main",
    objectId: "object",
    lineageClaimId: "a".repeat(64),
    currentPath: "a.md",
    selectorPaths: ["a.md"],
    restoreFenceGeneration: 1,
  };
  return {
    version: 1,
    nativeConfigPath,
    ...ownerDeliveryBudgets(),
    relayUrl: "https://relay.example.test",
    attemptTimeoutMs,
    retryDelayMs,
    documents: [{ binding, relayDatabaseNamespace: "namespace" }],
  };
}

/** A server profile whose frames and budgets pass the owner pass's checks. */
export const fakeServerOwnerConfig = {
  nativeConfigPath: "native-config",
  ...ownerDeliveryBudgets(),
  attemptTimeoutMs: 30_000,
  retryDelayMs: 10_000,
};

/**
 * The server port for workspace "owner", in memory. Every connect answers the
 * same `session`, which a test may change.
 */
export function fakeServerOwnerDelivery(session: Partial<Session> = {}) {
  const credentials = new AbortController();
  const served: Session = {
    bearer: "token",
    accountId: "owner-account",
    relayUrl: "https://relay.test",
    signal: credentials.signal,
    assertCurrent() {},
    refusals: async () => {},
    noRefusals() {},
    documents: async () => ({ ok: true, documents: [] }),
    retire: async () => 0,
    journal: async () => "not-retired",
    keptEdits: unexpected("kept edits request"),
    keptEditsPage: unexpected("kept edits request"),
    open: unexpected("owner open"),
    livePauses: async () => [],
    livePauseCopy: unexpected("paused note copy request"),
    livePauseCopyWritten: async () => {},
    resumeLivePause: async () => {},
    ...session,
  };
  const delivery = {
    prepare: vi.fn<ServerOwnerDelivery["prepare"]>(async () => fakeServerOwnerConfig),
    workspaceIds: () => ["owner"],
    hasRefusals: () => undefined,
    connect: vi.fn<ServerOwnerDelivery["connect"]>(async () => served),
  } satisfies ServerOwnerDelivery;
  return { delivery, session: served, credentials };
}
