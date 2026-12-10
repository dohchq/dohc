import {
  EngineClient,
  type EngineDaemonLifecycle,
  type EngineWorkspace,
  type EngineWorkspaceBinding,
  type EngineWorkspaceSessions,
} from "@dohc/workspace-engine-client/daemon";
import type {
  NativeOwnerDeliveryPassOptions,
  runNativeOwnerDeliveryPass,
} from "./nativeOwnerDelivery";
import {
  readOwnerLiveQuarantines,
  readOwnerLiveQueue,
  retryOwnerLiveQuarantine,
  type OwnerLiveQuarantineRecord,
} from "./ownerLiveQuarantine";
import type { OwnerKnownRefusals } from "./ownerYDocOutbox";

/** The engine's owner calls on one workspace's session. */
export type OwnerEngineCalls = Pick<
  EngineClient,
  | "ownerYDocStopList"
  | "ownerYDocStopRequest"
  | "ownerYDocStopRetired"
  | "ownerYDocStopClear"
  | "ownerYDocRelease"
  | "ownerYDocListDrafts"
  | "ownerYDocPause"
  | "ownerYDocPausedCopy"
  | "ownerYDocPausedCopyWritten"
  | "ownerYDocReadState"
  | "ownerYDocApplyAcceptedFrame"
>;

/** A delivery pass, less what the outbox supplies: the client, the session, the known refusals and the hold. */
type OwnerDeliveryPass = Omit<
  NativeOwnerDeliveryPassOptions,
  "client" | "workspaceHandle" | "refusals" | "hold"
>;
type OwnerDrainResult = Awaited<ReturnType<typeof runNativeOwnerDeliveryPass>>;
type QueueRow = OwnerLiveQuarantineRecord & { outboxId: string };
type NativeDelivery = Pick<
  typeof import("./nativeOwnerDelivery"),
  "runNativeOwnerDeliveryPass" | "OwnerKnownRefusals"
>;

/** One workspace's owner engine calls, on the session a run or attach holds. */
export interface OwnerOutbox {
  readonly client: OwnerEngineCalls;
  readonly handle: string;
  /** Throws once this workspace's binding retired or the engine's client changed. */
  assertCurrent(): void;
  /** One delivery of a document's queue to the relay. Only an `observedOnly` pass can answer "unbound". */
  deliver(pass: OwnerDeliveryPass & { observedOnly: true }): Promise<OwnerDrainResult | "unbound">;
  deliver(pass: OwnerDeliveryPass & { observedOnly?: false }): Promise<OwnerDrainResult>;
  readQuarantines(
    options?: Parameters<typeof readOwnerLiveQuarantines>[2],
  ): Promise<OwnerLiveQuarantineRecord[]>;
  readQueue(row: QueueRow): ReturnType<typeof readOwnerLiveQueue>;
  retryQuarantine(row: QueueRow): Promise<void>;
}

export interface OwnerLiveEngine {
  /** Holds the workspace's session, opening it if needed, while `work` runs. Rejects without an engine. */
  run<R>(workspace: EngineWorkspace, work: (outbox: OwnerOutbox) => Promise<R>): Promise<R>;
  /** As `run`, but resolves undefined without an engine, for reads that may skip a turn. */
  runIfReady<R>(
    workspace: EngineWorkspace,
    work: (outbox: OwnerOutbox) => Promise<R>,
  ): Promise<R | undefined>;
  /**
   * The open session's outbox, or null when it isn't open. Never opens it. Each call takes the
   * session for that call only, so closing the workspace never waits for a room.
   */
  attach(
    workspace: EngineWorkspace,
  ): Promise<Pick<OwnerOutbox, "assertCurrent" | "deliver" | "readQuarantines"> | null>;
}

const unavailable = () =>
  new Error("dohc could not change live editing. Restart dohc and try again.");
const ended = () => new Error("This live editing session ended.");

/** The engine port's production adapter: the daemon's current client on the workspace's session. */
export function createEngineOwnerOutbox(engine: {
  daemon(): EngineDaemonLifecycle | null;
  sessions(): EngineWorkspaceSessions | null;
  /** The native delivery pass. Tests pass their own. */
  native?(): Promise<NativeDelivery>;
}): OwnerLiveEngine {
  // Outlives every owner delivery pass, connection and engine restart.
  let refusals: OwnerKnownRefusals | undefined;
  let native: NativeDelivery | undefined;
  const outbox = (
    daemon: EngineDaemonLifecycle,
    sessions: EngineWorkspaceSessions,
    workspace: EngineWorkspace,
    binding: EngineWorkspaceBinding,
    client: EngineClient,
    hold: <T>(work: () => Promise<T>) => Promise<T> = (work) => work(),
  ): OwnerOutbox => ({
    client,
    handle: binding.workspace,
    assertCurrent() {
      sessions.assertCurrentBinding(workspace, binding);
      if (daemon.currentClient() !== client) throw ended();
    },
    deliver: (async (pass: OwnerDeliveryPass) => {
      native ??= await (engine.native?.() ?? import("./nativeOwnerDelivery"));
      // The pass's own overloads already say which passes can answer "unbound".
      const deliver = native.runNativeOwnerDeliveryPass as (
        options: NativeOwnerDeliveryPassOptions,
      ) => Promise<OwnerDrainResult | "unbound">;
      return deliver({
        ...pass,
        client,
        workspaceHandle: binding.workspace,
        refusals: (refusals ??= new native.OwnerKnownRefusals()),
        hold,
      });
    }) as OwnerOutbox["deliver"],
    readQuarantines: (options) =>
      hold(() => readOwnerLiveQuarantines(client, binding.workspace, options)),
    readQueue: (row) => hold(() => readOwnerLiveQueue(client, binding.workspace, row)),
    retryQuarantine: (row) => hold(() => retryOwnerLiveQuarantine(client, binding.workspace, row)),
  });
  async function runIfReady<R>(
    workspace: EngineWorkspace,
    work: (outbox: OwnerOutbox) => Promise<R>,
  ): Promise<{ ran: true; result: R } | undefined> {
    const daemon = engine.daemon(),
      sessions = engine.sessions();
    if (!daemon || !sessions) return undefined;
    return sessions.run(workspace, async (binding) => {
      const client = daemon.currentClient();
      if (!(client instanceof EngineClient)) return undefined;
      return {
        ran: true,
        result: await work(outbox(daemon, sessions, workspace, binding, client)),
      };
    });
  }
  return {
    async run(workspace, work) {
      const ran = await runIfReady(workspace, work);
      if (!ran) throw unavailable();
      return ran.result;
    },
    async runIfReady(workspace, work) {
      return (await runIfReady(workspace, work))?.result;
    },
    async attach(workspace) {
      const daemon = engine.daemon(),
        sessions = engine.sessions();
      if (!daemon || !sessions) return null;
      const opened = await sessions.runIfOpen(workspace, async (binding) => ({
        binding,
        client: daemon.currentClient(),
      }));
      if (!opened || !(opened.client instanceof EngineClient)) return null;
      const { binding } = opened;
      const hold = async <T>(work: () => Promise<T>): Promise<T> => {
        let ran = false;
        const result = await sessions.runIfOpen(workspace, (current) => {
          if (current !== binding) throw ended();
          ran = true;
          return work();
        });
        if (!ran) throw ended();
        return result as T;
      };
      return outbox(daemon, sessions, workspace, binding, opened.client, hold);
    },
  };
}
