import { LIVE_FRAME_DECLARED_SUBMIT_MAX_BYTES } from "@dohc/live-session-contract/live-frame";
import type { LiveObjectBinding } from "@dohc/workspace-engine-client";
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
 * `retryQuarantine`, each given the outbox's client and session handle. A
 * note's applied saves are kept by object, for the journal catch-up.
 */
export function fakeOwnerEngine() {
  let generation = 1,
    available = true;
  const ended = () => new Error("This live editing session ended.");
  const positions = new Map<string, { revision: number; acceptedCursor: number }>();
  const position = (objectId: string) =>
    positions.get(objectId) ?? { revision: 1, acceptedCursor: 0 };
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
    ownerYDocReadState: vi.fn<OwnerEngineCalls["ownerYDocReadState"]>(async (_request, target) => ({
      ...position(target.binding.objectId),
      nativeHeadSequence: 0,
      stateVector: Buffer.alloc(0),
    })),
    ownerYDocApplyAcceptedFrame: vi.fn<OwnerEngineCalls["ownerYDocApplyAcceptedFrame"]>(
      async (_request, input) => {
        const at = position(input.binding.objectId);
        if (
          input.expectedRevision !== at.revision ||
          input.previousAcceptedCursor !== at.acceptedCursor
        )
          throw new Error("The note changed.");
        const next = { revision: at.revision + 1, acceptedCursor: input.journalCursor };
        positions.set(input.binding.objectId, next);
        return { ...next, nativeHeadSequence: 0 };
      },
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
    /** The workspace of each run, read and attach, in order. */
    workspaces: [] as string[],
    /** The session handle runs get now. */
    handle: () => (generation === 1 ? "workspace-handle" : `workspace-handle-${generation}`),
    /** The note's last applied save, from the journal catch-up. */
    acceptedCursor: (objectId: string) => position(objectId).acceptedCursor,
    /** The engine restarted: every outbox handed out before now is retired. */
    restart() {
      generation += 1;
    },
    /** Without an engine, runs reject, reads skip and nothing attaches. */
    setAvailable(value: boolean) {
      available = value;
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
  const unavailable = () =>
    new Error("dohc could not change live editing. Restart dohc and try again.");
  engine.port = {
    async run(workspace, work) {
      engine.workspaces.push(workspace.workspaceId);
      if (!available) throw unavailable();
      return work(outbox(false));
    },
    async runIfReady(workspace, work) {
      engine.workspaces.push(workspace.workspaceId);
      return available ? work(outbox(false)) : undefined;
    },
    async attach(workspace) {
      engine.workspaces.push(workspace.workspaceId);
      return available ? outbox(true) : null;
    },
  };
  return engine;
}

/** A server profile whose frames and budgets pass the owner pass's checks. */
export const fakeServerOwnerConfig = {
  nativeConfigPath: "native-config",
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
  attemptTimeoutMs: 30_000,
  retryDelayMs: 10_000,
};

/**
 * The server port for workspace "owner", in memory. Every connect answers the
 * same `session`, which a test may change. A retired note's saves are read
 * from `journal`; each error in `journal.failures` fails one read.
 */
export function fakeServerOwnerDelivery(session: Partial<Session> = {}) {
  const credentials = new AbortController();
  const journal = {
    saves: new Map<string, { acceptedCursor: number; updates: Uint8Array[] }>(),
    failures: [] as Error[],
    /** The server retired the note with these saves, one per journal cursor from 1. */
    retire(binding: LiveObjectBinding, updates: Uint8Array[]) {
      journal.saves.set(binding.objectId, { acceptedCursor: updates.length, updates });
    },
  };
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
    journal: async (binding, after) => {
      const failure = journal.failures.shift();
      if (failure) throw failure;
      const saved = journal.saves.get(binding.objectId);
      if (!saved) return "not-retired";
      return {
        ok: true,
        acceptedCursor: saved.acceptedCursor,
        rows: saved.updates.flatMap((update, index) =>
          index + 1 > after
            ? [{ journalCursor: index + 1, update: Buffer.from(update).toString("base64") }]
            : [],
        ),
        nextAfter: null,
      };
    },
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
  return { delivery, session: served, credentials, journal };
}
