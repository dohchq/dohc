import { expect, it, vi } from "vitest";
import {
  collectionPlace,
  createAttachmentCollectionsSendUp,
  finishedTransfer,
  movedTransfer,
  type FinishedTransfer,
} from "./collectionMove";
import type { DatasetTransferStatus } from "./localDatasetTransfer";

const transfer = <State extends DatasetTransferStatus["state"]>(state: State) =>
  ({ state, targetOrigin: "https://sync.example.test" }) as DatasetTransferStatus & {
    state: State;
  };

it("says a Collection is on the server its finished move reached, and otherwise here", () => {
  expect(collectionPlace(transfer("imported"))).toEqual({
    kind: "server",
    host: "sync.example.test",
  });
  expect(collectionPlace(null)).toEqual({ kind: "here" });
});

function moving(
  before: DatasetTransferStatus | null,
  options: {
    after?: FinishedTransfer;
    inFlight?: Promise<DatasetTransferStatus>;
    relayUrl?: string;
    noSession?: Error;
  } = {},
) {
  let current = before;
  const local = {
    transferStatus: vi.fn(() => current),
    transferInFlight: vi.fn(
      () =>
        options.inFlight?.then((value) => {
          current = options.after ?? null;
          return value;
        }) ?? null,
    ),
    transferToShared: vi.fn(async (input: { targetOrigin: string }) => {
      current = options.after ?? null;
      return { ...options.after!, targetOrigin: input.targetOrigin };
    }),
  };
  const server = vi.fn(async () => {
    if (options.noSession) throw options.noSession;
    return {
      credentials: {
        serverUrl: "https://account.example.test",
        relayUrl: options.relayUrl ?? "https://sync.example.test",
        token: "t",
        userId: "u",
        email: "u@example.test",
      },
      credentialGeneration: 1,
    };
  });
  const read = (signal: AbortSignal) => ({
    local,
    workspaceId: "w",
    datasetId: "d",
    server,
    currentCredentialGeneration: () => 1,
    relayStream: async () => {
      throw Error("Nothing streams in this test.");
    },
    signal,
  });
  const finish = (signal = new AbortController().signal) => finishedTransfer(read(signal));
  const moved = () => movedTransfer(read(new AbortController().signal));
  return { local, server, finish, moved };
}

it("waits for the move this app is running instead of refusing the read", async () => {
  let end!: (value: DatasetTransferStatus) => void;
  const { local, server, finish } = moving(transfer("ready"), {
    after: transfer("imported"),
    inFlight: new Promise((resolve) => {
      end = resolve;
    }),
  });
  const read = finish();
  let settled = false;
  void read.then(() => {
    settled = true;
  });
  await Promise.resolve();
  expect(settled).toBe(false);
  end(transfer("imported"));
  await expect(read).resolves.toMatchObject({ state: "imported" });
  expect(server).not.toHaveBeenCalled();
  expect(local.transferToShared).not.toHaveBeenCalled();
});

it("resumes a move that stopped partway to the same server", async () => {
  const { local, finish } = moving(transfer("ready"), { after: transfer("imported") });
  await expect(finish()).resolves.toMatchObject({ state: "imported" });
  expect(local.transferToShared).toHaveBeenCalledWith(
    expect.objectContaining({ datasetId: "d", targetOrigin: "https://sync.example.test" }),
  );
});

it("keeps refusing a move to a server this workspace no longer uses, and names that server", async () => {
  const { local, finish } = moving(transfer("ready"), {
    after: transfer("imported"),
    relayUrl: "https://other.example.test",
  });
  await expect(finish()).rejects.toThrow(
    "This Collection is moving to sync.example.test. Sign in to sync.example.test to finish the move.",
  );
  expect(local.transferToShared).not.toHaveBeenCalled();
});

it("waits for the move another read resumed while this one asked for the session, instead of resuming it again", async () => {
  let inFlight: Promise<DatasetTransferStatus> | null = null,
    stop!: (error: Error) => void,
    session!: () => void;
  const answered = new Promise<void>((resolve) => {
    session = resolve;
  });
  const local = {
    transferStatus: () => transfer("ready"),
    transferInFlight: () => inFlight,
    transferToShared: vi.fn(() => {
      const task = new Promise<DatasetTransferStatus>((_resolve, reject) => {
        stop = reject;
      });
      inFlight = task;
      return task.finally(() => {
        inFlight = null;
      });
    }),
  };
  const server = async () => {
    await answered;
    return {
      credentials: {
        serverUrl: "https://account.example.test",
        relayUrl: "https://sync.example.test",
        token: "t",
        userId: "u",
        email: "u@example.test",
      },
      credentialGeneration: 1,
    };
  };
  const read = () =>
    finishedTransfer({
      local,
      workspaceId: "w",
      datasetId: "d",
      server,
      currentCredentialGeneration: () => 1,
      relayStream: async () => {
        throw Error("Nothing streams in this test.");
      },
      signal: new AbortController().signal,
    });
  const first = read(),
    second = read();
  session();
  await vi.waitFor(() => expect(local.transferToShared).toHaveBeenCalled());
  expect(local.transferToShared).toHaveBeenCalledTimes(1);
  const stopped = Error("The server stopped answering.");
  stop(stopped);
  await expect(first).rejects.toMatchObject({
    name: "CollectionMoveUnfinishedError",
    code: undefined,
    cause: stopped,
  });
  await expect(second).rejects.toMatchObject({
    name: "CollectionMoveUnfinishedError",
    code: "waited",
    cause: stopped,
  });
  expect(local.transferToShared).toHaveBeenCalledTimes(1);
});

it("stops an attachment's send when the workspace closes, and never sends the reopened workspace's Collections", async () => {
  const attachmentId = Symbol("first opening");
  let opened = { rootPath: "/first" };
  let current = attachmentId;
  const retirement = new AbortController();
  const asked: string[] = [];
  let refuse!: (error: Error) => void;
  const store = {
    keptDatasetIds: () => ["a", "b"],
    transferStatus: () => null,
    transferInFlight: () => null,
    transferToShared() {},
  } as never;
  const reported = vi.fn();
  const sendUp = createAttachmentCollectionsSendUp(
    { workspaceId: "workspace-a", attachmentId },
    {
      findWorkspace: () => opened,
      retirementSignal: (_workspaceId, id) => {
        if (id !== current) throw new Error("This workspace was closed. Open it again.");
        return retirement.signal;
      },
      storeExists: async () => true,
      localHost: async (_workspace, signal) => {
        signal.throwIfAborted();
        return store;
      },
      transferSession: (workspace, signal) =>
        ({ workspaceId: "workspace-a", rootPath: workspace.rootPath, signal }) as never,
      server: (workspace) => {
        asked.push(workspace.rootPath);
        // Only the first question waits; the test answers it once the workspace has opened again.
        if (asked.length > 1) return Promise.reject(Error("The server refused."));
        return new Promise<never>((_resolve, reject) => (refuse = reject));
      },
      reported,
    },
  );
  const done = sendUp.start();
  await vi.waitFor(() => expect(asked).toEqual(["/first"]));
  // The workspace closes and opens again while the server hasn't answered for "a".
  retirement.abort();
  current = Symbol("second opening");
  opened = { rootPath: "/second" };
  refuse(Error("The server didn't answer."));
  const outcome = await done.then(
    () => "finished",
    () => "stopped",
  );
  expect(asked).toEqual(["/first"]);
  expect(outcome).toBe("stopped");
  expect(reported).not.toHaveBeenCalled();
});
