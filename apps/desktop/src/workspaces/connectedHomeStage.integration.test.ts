import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { expect, it } from "vitest";
import { fixture, limits } from "../../../../services/sync-relay/src/datasetTestFixture";
import { createSyncRelayHandler } from "../../../../services/sync-relay/src/server";
import { createRemoteDatasetData } from "./remoteDataset";
import { createRelayShareJson } from "./relayShareJson";
import { createRelayShareResponses } from "./relayShareResponses";
import { createLocalOwnerAppPublicationHandler } from "../ipc/localOwnerAppPublication";
import { compileClosedApp } from "./closedAppCompiler";
import { sourceCaptureAdapter } from "../testing/sourceCaptureAdapter";
import { openedLocalState } from "../testing/preparedLocalState";

const EXAMPLE = resolve(import.meta.dirname, "../../../../examples/personal-control-tower");

// A connected home keeps its Collections on the relay. Staging an app whose
// Collections are new asks the relay for each one's approved rules; the relay
// has none yet, and the stage goes on to review creating them.
it("stages an app whose Collections are new in a connected home", async () => {
  const f = fixture(),
    directory = await mkdtemp(join(tmpdir(), "desktop-connected-stage-"));
  const host = await f.storage.createDatasetHost({
    publicEditRelease: undefined,
    directory,
    blobDirectory: join(directory, "blobs"),
    limits,
    onShutdownError(error) {
      throw error;
    },
  });
  const controller = new AbortController();
  try {
    const relay = createSyncRelayHandler({
      storage: f.storage,
      datasetHost: host,
      appPublicationLimits: limits,
      resolveActor(request, workspaceId) {
        if (request.headers.get("authorization") !== "Bearer token")
          throw Error("Wrong credentials");
        return { workspaceId, userId: "owner" };
      },
    });
    const relayJson = createRelayShareJson(
      createRelayShareResponses({
        fetch: async (input, init) => relay(new Request(input, init)),
        unauthorized: async () => true,
        sessionEnded: () => false,
      }),
    );
    const data = createRemoteDatasetData({
      workspaceId: "w",
      credentials: {
        serverUrl: "https://account",
        relayUrl: "https://relay",
        token: "token",
        userId: "owner",
        email: "owner@example.test",
      },
      credentialGeneration: 1,
      currentCredentialGeneration: () => 1,
      signal: controller.signal,
      assertCurrent() {},
      relayJson: (credentials, path, init) => relayJson(credentials, path, init),
    });

    const files = new Map<string, string>();
    for (const rel of [
      "app.publish.json",
      "index.tsx",
      "expenses/dataset.json",
      "expenses/schema.sql",
      "expenses/operations.js",
      "workouts/dataset.json",
      "workouts/schema.sql",
      "workouts/operations.js",
    ])
      files.set(`personal-control-tower/${rel}`, await readFile(join(EXAMPLE, rel), "utf8"));
    const rootPath = await mkdtemp(join(tmpdir(), "desktop-connected-stage-root-"));
    await openedLocalState({ workspaceId: "w", rootPath });
    const unused = async (): Promise<never> => {
      throw new Error("Not used while staging.");
    };
    const handler = createLocalOwnerAppPublicationHandler({
      // A connected home's Collection host: its apps and Collections are on the server.
      datasetForWorkspace: async () => ({
        apps: {
          activate: unused,
          approval: () => ({ revision: 0, active: null }),
          checkApproval: () => {},
          has: () => false,
          list: () => [],
          withdraw: unused,
        },
        appHostKind: () => "server" as const,
        keptDatasetIds: () => [],
        preflightCreate: async () => {},
      }),
      approvedArtifacts: (_workspace, datasetId) => data.approvedArtifacts(datasetId),
      migrationAuthority: async () => ({
        approvedArtifacts: (datasetId) => data.approvedArtifacts(datasetId),
        prepareMigrationCandidate: (input) => data.prepareMigrationCandidate!(input),
        approveMigrationCandidate: (input) => data.approveMigrationCandidate!(input),
        discardMigrationCandidate: (input) => data.discardMigrationCandidate!(input),
      }),
      flushCapture: async () => ({ deferredWrites: [] }),
      withAdapter: async (_workspace, work) => work(sourceCaptureAdapter(files)),
      compile: compileClosedApp,
    });
    try {
      const result = await handler(
        { action: "stage", workspaceId: "w", appRoot: "personal-control-tower" },
        "caller",
        {
          workspace: { workspaceId: "w", rootPath },
          signal: controller.signal,
          scope: "session-1",
          assertCurrent() {},
        },
        null,
        true,
      );
      expect(result).toMatchObject({ kind: "staged" });
      if (result?.kind !== "staged") throw new Error("Expected a staged review.");
      expect(result.stage.collections.map((c) => c.action)).toEqual(["create", "create"]);
    } finally {
      await rm(rootPath, { recursive: true, force: true, maxRetries: 8, retryDelay: 25 });
    }
  } finally {
    controller.abort();
    await host.close();
    await rm(directory, { recursive: true, force: true, maxRetries: 8, retryDelay: 25 });
  }
});
