import { expect, it, vi } from "vitest";
import { createAttachmentCollectionsSendUp, finishedTransfer } from "./collectionMove";
import type { DatasetTransferStatus } from "./localDatasetTransfer";

const ready = () =>
  ({ state: "ready", targetOrigin: "https://sync.example.test" }) as DatasetTransferStatus;

function moveSession(relayUrl: string) {
  return {
    credentials: {
      serverUrl: "https://account.example.test",
      relayUrl,
      token: "t",
      userId: "u",
      email: "u@example.test",
    },
    credentialGeneration: 1,
  };
}

function readMovingCollection({
  local,
  server,
}: Pick<Parameters<typeof finishedTransfer>[0], "local" | "server">) {
  return finishedTransfer({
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
}

it("keeps refusing a move to a server this workspace no longer uses, and names that server", async () => {
  const local = {
    transferStatus: ready,
    transferInFlight: () => null,
    transferToShared: vi.fn(async () => {
      throw Error("Unexpected transfer");
    }),
  };
  await expect(
    readMovingCollection({ local, server: async () => moveSession("https://other.example.test") }),
  ).rejects.toThrow(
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
    transferStatus: ready,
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
  const read = () =>
    readMovingCollection({
      local,
      server: async () => {
        await answered;
        return moveSession("https://sync.example.test");
      },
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
