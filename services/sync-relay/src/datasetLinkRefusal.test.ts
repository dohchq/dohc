import { expect, it, vi } from "vitest";
import { createDatasetAppRoutes } from "./datasetRoutes";
import type { RelayDatasetHost } from "./datasetHost";
import { notFound } from "./errors";
import type { SyncRelayStorage } from "./storage";

const auth = { kind: "link" as const, capabilityHash: "cap", profileTokenHash: "profile" };

function fixture() {
  const invoke = vi.fn(async () => ({ result: null, revision: 1, replayed: false }));
  const readFile = vi.fn(async () => {
    throw notFound();
  });
  const capability = {
    datasetId: "dataset",
    operations: [
      { operationId: "list", name: "list", readOnly: true },
      { operationId: "save", name: "save", readOnly: false },
      { operationId: "ended", name: "ended", readOnly: true },
    ],
  };
  const host = {
    servedPublication: () => ({
      workspaceId: "w",
      datasetId: "dataset",
      authorityRevision: 1,
      authority: { principalKey: "profile", caller: { kind: "link", grantId: "grant" } },
      capability,
      capabilities: [capability],
    }),
    authorize(_auth: unknown, { operationId }: { operationId: string }) {
      if (operationId === "ended") throw notFound();
    },
    invoke,
    readFile,
  } as unknown as RelayDatasetHost;
  const storage = { unavailable: new AbortController().signal } as SyncRelayStorage;
  const route = createDatasetAppRoutes(host, storage, {
    nowMs: () => 1000,
    publications: true,
    limits: {
      participant: { capacity: 1, refillPerSecond: 1 },
      participantFile: { capacity: 1, refillPerSecond: 1 },
    },
  });
  const ask = (action: "invoke" | "file" | "attempt" | "activate", body: object) =>
    route(
      new Request("https://relay.test/sync/link/app-publications/app/backend/" + action, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          authorityRevision: 1,
          input: null,
          ...(action === "file"
            ? { fileId: "file-0123456789abcdef" }
            : { idempotencyKey: "attempt" }),
          ...body,
        }),
      }),
      { route: "app-backend", publicationId: "app", action },
      auth,
    );
  return { ask, invoke, readFile };
}

it("keeps admission limits opaque before a link's operation or file is authorized", async () => {
  const { ask, invoke, readFile } = fixture();
  for (const action of ["invoke", "invoke", "file", "file"] as const)
    await expect(ask(action, { operation: "outside" })).rejects.toMatchObject({
      statusCode: 404,
      code: "not_found",
    });
  expect(invoke).not.toHaveBeenCalled();
  expect(readFile).toHaveBeenCalledTimes(1);
});

it("tells a link it called too fast only for a call it may make now", async () => {
  const { ask, invoke } = fixture();
  await ask("invoke", { operation: "list", readOnly: true });
  await expect(ask("file", { operation: "list" })).rejects.toMatchObject({ statusCode: 404 });
  const answers = async (
    calls: Array<[action: Parameters<typeof ask>[0], body: object]>,
    statusCode: number,
  ) => {
    for (const [action, body] of calls)
      await expect(ask(action, body), JSON.stringify([action, body])).rejects.toMatchObject({
        statusCode,
      });
  };
  await answers(
    [
      ["invoke", { operation: "list", readOnly: true }],
      ["invoke", { operation: "save" }],
      ["attempt", { operation: "save" }],
      // The same whether or not the file exists.
      ["file", { operation: "list" }],
    ],
    429,
  );
  await answers(
    [
      ["invoke", { operation: "outside" }],
      ["invoke", { operation: "ended", readOnly: true }],
      ["invoke", { operation: "save", readOnly: true }],
      ["invoke", { operation: "list", authorityRevision: 2 }],
      ["attempt", { operation: "list" }],
      ["file", { operation: "save" }],
      ["file", { operation: "outside" }],
      ["activate", { operation: "save" }],
    ],
    404,
  );
  expect(invoke).toHaveBeenCalledTimes(1);
});
