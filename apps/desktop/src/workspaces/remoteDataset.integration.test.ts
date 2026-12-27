import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { expect, it } from "vitest";
import {
  definition,
  fixture,
  id,
  limits,
  operationSource,
  owner,
  revision,
  schemaSql,
} from "../../../../services/sync-relay/src/datasetTestFixture";
import { createSyncRelayHandler } from "../../../../services/sync-relay/src/server";
import { describeDatasetRevision } from "@dohc/security-contract/dataset-artifacts";
import { createRemoteDatasetData } from "./remoteDataset";
import { readDatasetResponse } from "../ipc/readDatasetResponse";

it("manages the authoritative relay Collection through the desktop owner adapter", async () => {
  const f = fixture(),
    directory = await mkdtemp(join(tmpdir(), "desktop-remote-dataset-"));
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
    await host.activate(owner, { workspaceId: "w", revision, schemaSql, operationSource });
    const handler = createSyncRelayHandler({
      storage: f.storage,
      datasetHost: host,
      appPublicationLimits: limits,
      resolveActor(request, workspaceId) {
        if (request.headers.get("authorization") !== "Bearer token")
          throw Error("Wrong credentials");
        return { workspaceId, userId: "owner" };
      },
    });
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
      async relayJson(credentials, path, init) {
        const response = await handler(
          new Request(`https://relay${path}`, {
            ...init,
            headers: {
              ...Object.fromEntries(new Headers(init.headers)),
              authorization: `Bearer ${credentials.token}`,
            },
          }),
        );
        const action = path.split("/").at(-1)!;
        const value = await readDatasetResponse(
          response,
          action === "datasets" ? "list" : action,
          controller.signal,
        );
        if (!response.ok) throw Error(`Relay ${response.status}`);
        return value;
      },
    });
    expect((await data.list({})).datasets.map((row) => row.name)).toEqual(["Requests"]);
    expect((await data.describe(id(1))).datasetId).toBe(id(1));
    const remoteArtifacts = await data.approvedArtifacts(id(1));
    expect(remoteArtifacts.revision).toEqual(revision);
    expect(remoteArtifacts.checkpointSha256).toMatch(/^[a-f0-9]{64}$/);
    f.grantUser("helper-grant", "helper");
    await data.setGrant!({
      action: "setGrant",
      workspaceId: "w",
      datasetId: id(1),
      grantId: "helper-grant",
      grant: {
        revision: 1,
        revisionSha256: revision.revisionSha256,
        operationIds: [id(5)],
        discover: true,
      },
    });
    const access = await data.permissions!({
      action: "permissions",
      workspaceId: "w",
      datasetId: id(1),
    });
    expect(access.permissions).toHaveLength(1);
    expect(access.permissions[0]).toMatchObject({
      kind: "data",
      current: true,
      metadata: { operationIds: [id(5)] },
    });
    await data.setGrant!({
      action: "removeGrant",
      workspaceId: "w",
      datasetId: id(1),
      principalKey: access.permissions[0]!.principal,
    });
    expect(
      (await data.permissions!({ action: "permissions", workspaceId: "w", datasetId: id(1) }))
        .permissions,
    ).toHaveLength(0);
    const pinned = {
      workspaceId: "w",
      datasetId: id(1),
      revision: 1,
      revisionSha256: revision.revisionSha256,
    };
    const bytes = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0]);
    const upload = {
      ...pinned,
      action: "upload" as const,
      fieldId: id(7),
      name: "receipt.png",
      contentType: "image/png",
      bytes,
      idempotencyKey: "receipt",
    };
    const { file } = await data.upload(upload);
    expect(await data.upload(upload)).toMatchObject({ file, replayed: true });
    const submit = {
      ...pinned,
      operationId: id(5),
      input: { name: "Mom", fileId: file.fileId },
      idempotencyKey: "register",
    };
    expect(await data.invoke(submit)).toMatchObject({ result: { accepted: true }, revision: 1 });
    expect(await data.invoke(submit)).toMatchObject({ replayed: true, revision: 1 });
    expect(
      await data.invoke({ ...pinned, operationId: id(6), input: {}, idempotencyKey: "read" }),
    ).toMatchObject({ result: [{ name: "Mom", receipt: file.fileId }] });
    const read = await data.file({ ...pinned, action: "file", fileId: file.fileId });
    expect(read.file).toEqual(file);
    expect(Buffer.from(read.bytes)).toEqual(bytes);
    await expect(
      data.invoke({ ...submit, input: {}, idempotencyKey: "missing" }),
    ).rejects.toMatchObject({ refusal: { code: "missing_name", message: "A name is required." } });
    const previous = await data.approvedArtifacts(id(1));
    const renamed = describeDatasetRevision({
      definition: { ...definition, name: "Guests" },
      revision: 2,
      schemaSql,
      operationSource,
    });
    const candidate = await data.prepareMigrationCandidate!({
      workspaceId: "w",
      revision: renamed,
      schemaSql,
      operationSource,
      migrationSql: "SELECT 1;",
      expected: previous.cursor,
    });
    expect(candidate.preview.firstPage.changes).toEqual([]);
    expect((await data.describe(id(1))).revision).toBe(1);
    expect(
      await data.migrationPreviewPage!({
        workspaceId: "w",
        datasetId: id(1),
        candidateId: candidate.candidateId,
      }),
    ).toEqual(candidate.preview.firstPage);
    const migrated = await data.approveMigrationCandidate!({
      workspaceId: "w",
      datasetId: id(1),
      candidateId: candidate.candidateId,
      checkpointSha256: candidate.checkpointSha256,
    });
    expect(migrated.revision).toEqual(renamed);
    expect((await data.describe(id(1))).name).toBe("Guests");
    await expect(
      data.prepareMigrationCandidate!({
        workspaceId: "w",
        revision: renamed,
        schemaSql,
        operationSource,
        migrationSql: "SELECT 1;",
        expected: previous.cursor,
      }),
    ).rejects.toThrow();
  } finally {
    controller.abort();
    await host.close();
    await rm(directory, { recursive: true, force: true, maxRetries: 8, retryDelay: 25 });
  }
});
