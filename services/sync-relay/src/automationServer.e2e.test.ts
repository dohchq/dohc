import { createAccountFeedWaits, currentAccountFeedCursor, readAccountFeed } from "./accountFeed";
import { DiscussionActivityHub } from "./discussionActivity";
import { randomBytes } from "node:crypto";
import { mkdir, rename, rm } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { serveFetchHandler, TokenBucketLimiter } from "@dohc/service-http";
import { UnauthorizedError, type ResolveActor } from "@dohc/workspace-auth/session";
import { VersionedLiveAdapter, type JsonValue } from "@dohc/workspace-engine-client";
import { createEngineClient } from "@dohc/workspace-engine-client/daemon";
import { requireEngineBinaryOrSkip } from "../../../apps/desktop/src/testing/engineBinary";
import {
  AUTOMATION_REPLICA_BEARER_PREFIX,
  authorizeAutomationReplication,
  deriveAutomationReplicaBearer,
} from "./automationReplicaCredential";
import type { AutomationReplica, startAutomationReplicas } from "./automationReplicas";
import { startAutomationServer } from "./automationServer";
import { createSyncRelayHandler } from "./server";
import { streamsRequestBody } from "./relayRoutes";
import { createServiceHostReplication } from "./serviceHostReplication";
import {
  ServiceOrdinaryReplication,
  type ServiceOrdinaryReplicationConfig,
} from "./serviceOrdinaryReplication";
import { closeTestStorages, jsonBody, tempRoot, testStorage } from "./testing";

// A schedule runs on the server while no computer of the owner's runs:
// the real engine in the server's copy of the workspace, the real executor
// and scheduler on a clock the test sets, the relay route, and a join as the
// owner. The owner's computer then receives the record the schedule added.
// The replica supervisor is stubbed; this does not exercise the self-host bundle.

const engine = requireEngineBinaryOrSkip();
const WORKSPACE = "workspace-trip";
const DEADLINE_MS = 30_000;
const HOUR = 3_600_000;

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
  await closeTestStorages();
});

const testActor: ResolveActor = (request, workspaceId) => {
  const match = /^Bearer test:([A-Za-z0-9_.:-]+)$/u.exec(
    request.headers.get("authorization") ?? "",
  );
  if (!match) throw new UnauthorizedError();
  return { userId: match[1]!, workspaceId };
};

async function computer(input: {
  root: string;
  relayUrl: string;
  bearerToken: string;
  identity: ServiceOrdinaryReplicationConfig["identity"];
}) {
  await mkdir(input.root, { recursive: true });
  const client = await createEngineClient({
    command: engine.require(),
    authToken: randomBytes(32).toString("base64url"),
    protocolVersion: 2,
    capabilities: ["blobs"],
    connectTimeoutMs: DEADLINE_MS,
  });
  let requestId = 0;
  const nextRequestId = () => ++requestId;
  const request = async (
    method: string,
    params: { [key: string]: JsonValue },
    workspace?: string,
  ) =>
    (
      await client.sendRequest({
        id: nextRequestId(),
        method,
        params,
        ...(workspace ? { workspace } : {}),
        deadlineMs: DEADLINE_MS,
      })
    ).result as { [key: string]: JsonValue };
  const opened = await request("workspace.open", {
    rootDir: input.root,
    workspaceId: WORKSPACE,
    captureMode: "none",
    reconcileCollections: true,
    relay: {
      baseUrl: input.relayUrl,
      bearerToken: input.bearerToken,
      allowInsecureLoopbackForTests: true,
    },
  });
  const workspace = opened.workspace as string;
  // Pulled moments land in the main version, as the server's replica makes it at open.
  await request("versions.ensureMain", { workspaceId: WORKSPACE }, workspace);
  const lifetime = new AbortController();
  const replication = new ServiceOrdinaryReplication(
    {
      client,
      workspace,
      workspaceId: WORKSPACE,
      nextRequestId,
      deadlineMs: DEADLINE_MS,
      signal: lifetime.signal,
      assertCurrent: () => undefined,
    },
    {
      relay: { baseUrl: "https://relay.example.test", bearerToken: input.bearerToken },
      identity: input.identity,
      maxPagesPerPull: 8,
    },
  );
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    lifetime.abort();
    await request("workspace.close", {}, workspace).catch(() => undefined);
    client.close();
    await client.waitForExit();
  };
  cleanup.push(close);
  return {
    close,
    client,
    workspace,
    lifetime: lifetime.signal,
    request,
    nextRequestId,
    async sync(): Promise<string[]> {
      const pulled: string[] = [];
      for (let more = true; more;) more = (await replication.push()).hasMore;
      for (let more = true; more;) {
        const result = await replication.pull();
        for (const page of result.pages) pulled.push(...page.changedPaths);
        more = result.hasMore;
      }
      return pulled;
    },
  };
}

it.skipIf(engine.missing)(
  "the server runs a schedule with the owner daemon stopped, then syncs its record when the owner returns",
  async () => {
    const root = await tempRoot("automation-server-e2e");
    const storage = await testStorage();
    const key = new Uint8Array(32).fill(7),
      namespace = "automation-server-e2e";
    const server = { label: "My dohc server" };
    const relay = createSyncRelayHandler({
      storage,
      resolveActor: testActor,
      automationServer: server,
    });
    const replicas = createServiceHostReplication({
      activity: new DiscussionActivityHub(),
      storage,
      prefix: AUTOMATION_REPLICA_BEARER_PREFIX,
      authorize: (credential) =>
        authorizeAutomationReplication(storage, { key, namespace, ...credential }),
    });
    const http = serveFetchHandler({
      handler: (request) =>
        request.headers
          .get("authorization")
          ?.startsWith(`Bearer ${AUTOMATION_REPLICA_BEARER_PREFIX}`)
          ? replicas(request)
          : relay(request),
      streamBody: streamsRequestBody,
      maxBodyBytes: () => 21 * 1024 * 1024,
      oversized: () => new Response(null, { status: 413 }),
      failure: () => new Response(null, { status: 500 }),
    });
    await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
    cleanup.push(async () => {
      http.closeAllConnections();
      await new Promise<void>((resolve) => http.close(() => resolve()));
    });
    const relayUrl = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;

    const owner = await computer({
      root: join(root, "owner"),
      relayUrl,
      bearerToken: "test:owner",
      identity: { kind: "claim" },
    });
    const main = await owner.request("versions.ensureMain", {}, owner.workspace);
    for (const [path, text] of [
      ["Tasks/collection.yaml", "name: Tasks\nfields:\n  Status:\n    type: text\n"],
      [
        "Tasks/automations.yaml",
        "version: 1\nautomations:\n  - id: sweep\n    name: Sweep\n    when: {schedule: hour, timezone: UTC}\n    do: [{add-record: {Status: Swept}}]\n",
      ],
    ] as const) {
      await owner.request(
        "versionedText.write",
        { versionId: main.id, path, text, origin: "api", publish: true, createOnly: true },
        owner.workspace,
      );
    }
    await owner.sync();
    const checkIn = await relay(
      new Request(`${relayUrl}/sync/${WORKSPACE}/automation-host/check-in`, {
        ...jsonBody({ installId: "laptop", label: "Laptop", claim: true }),
        headers: { authorization: "Bearer test:owner", "content-type": "application/json" },
      }),
    );
    expect(((await checkIn.json()) as { host: { installId: string } }).host.installId).toBe(
      "server",
    );

    await owner.close();

    const row = storage.joinAutomationWorkspace({
      workspaceId: WORKSPACE,
      nowMs: Date.now(),
      reasons: ["automation"],
    });
    if (row === null) throw new Error("The relay did not let the server join the workspace.");
    const copy = await computer({
      root: join(root, "server", "workspace"),
      relayUrl,
      bearerToken: deriveAutomationReplicaBearer(row, { key, namespace }),
      identity: {
        kind: "join",
        replicationEpoch: row.replicationEpoch,
        streamIdentity: row.streamIdentity,
      },
    });
    await copy.sync();
    const metadataDir = join(root, "server", "metadata");
    await mkdir(metadataDir, { recursive: true });

    // Start two hours before this hour, so the 90-minute step reaches one due time.
    // That due time is in the real engine's past too.
    let clock = Math.floor(Date.now() / HOUR) * HOUR - 2 * HOUR;
    const timers: Array<() => void> = [];
    let hooks: Parameters<typeof startAutomationReplicas>[0] | undefined;
    const errors: string[] = [];
    const replica: AutomationReplica = {
      pulledHead: 0,
      workspaceId: WORKSPACE,
      ownerUserId: "owner",
      incarnation: row.incarnation,
      reasons: row.reasons,
      startedAtMs: row.startedAtMs,
      root: join(root, "server", "workspace"),
      metadataDir,
      client: copy.client,
      workspace: copy.workspace,
      signal: copy.lifetime,
      nextRequestId: copy.nextRequestId,
      withRecordWork: (work) => work(),
      holdsWork: false,
      busy: () => false,
      step: async () => true,
      sync: async () => {
        hooks?.onPulled?.(WORKSPACE, await copy.sync());
      },
    };
    const running = await startAutomationServer({
      storage,
      server,
      replicas: {
        root: join(root, "server"),
        engineExecutable: engine.require(),
        relayOrigin: "https://relay.example.test",
        key,
        namespace,
      },
      readOwnerShares: (ownerUserId, path) => relay.readOwnerShares(ownerUserId, path),
      lookupUserDisplayName: () => "Owner",
      noticeLimiter: new TokenBucketLimiter(10, 1, 100),
      onError: (context, error) => errors.push(`${context}: ${String(error)}`),
      nowMs: () => clock,
      clock: {
        now: () => clock,
        monotonic: () => clock,
        setTimer: (wake) => {
          timers.push(wake);
          return wake;
        },
        clearTimer: () => undefined,
      },
      startReplicas: async (options) => {
        hooks = options;
        const stop = copy.client.onEvent((event) => options.onEngineEvent?.(event));
        return {
          unavailable: false,
          replica: () => replica,
          reconcile: () => undefined,
          deleteWorkspaces: async () => undefined,
          failedSyncs: () => new Map(),
          filling: () => false,
          settled: async () => undefined,
          close: async () => stop(),
        };
      },
    });
    cleanup.push(() => running.close());
    hooks!.onChanged?.(WORKSPACE);
    await vi.waitFor(() => expect(timers.length).toBeGreaterThan(0), { timeout: DEADLINE_MS });

    clock += 90 * 60_000;
    timers.splice(0).forEach((wake) => wake());
    const serverAdapter = new VersionedLiveAdapter(copy.client, copy.workspace, {
      workspaceId: WORKSPACE,
    });
    await vi.waitFor(
      async () => {
        const files = await serverAdapter.listTextFileMetadata({
          workspaceId: WORKSPACE,
          versionId: main.id as string,
        });
        const added = files.filter(
          (file) =>
            file.path.startsWith("Tasks/") &&
            !["Tasks/collection.yaml", "Tasks/automations.yaml"].includes(file.path),
        );
        expect(added).toHaveLength(1);
        const read = await serverAdapter.readTextFile({
          workspaceId: WORKSPACE,
          versionId: main.id as string,
          path: added[0]!.path,
        });
        expect(read?.text).toContain("Status: Swept");
      },
      { timeout: DEADLINE_MS, interval: 200 },
    );

    // No owner daemon existed while the schedule ran. Reopen it only after the server wrote the record.
    const returned = await computer({
      root: join(root, "owner"),
      relayUrl,
      bearerToken: "test:owner",
      identity: { kind: "claim" },
    });
    const adapter = new VersionedLiveAdapter(returned.client, returned.workspace, {
      workspaceId: WORKSPACE,
    });
    await vi.waitFor(
      async () => {
        await returned.sync();
        const files = await adapter.listTextFileMetadata({
          workspaceId: WORKSPACE,
          versionId: main.id as string,
        });
        const added = files.filter(
          (file) =>
            file.path.startsWith("Tasks/") &&
            !["Tasks/collection.yaml", "Tasks/automations.yaml"].includes(file.path),
        );
        expect(added).toHaveLength(1);
        const read = await adapter.readTextFile({
          workspaceId: WORKSPACE,
          versionId: main.id as string,
          path: added[0]!.path,
        });
        expect(read?.text).toContain("Status: Swept");
      },
      { timeout: DEADLINE_MS, interval: 200 },
    );
    expect(errors).toEqual([]);
  },
  120_000,
);

it.skipIf(engine.missing)(
  "the phone's change feed tells an engine's saves of content from the ones that change the file list",
  async () => {
    const root = await tempRoot("account-feed-e2e");
    const storage = await testStorage();
    const http = serveFetchHandler({
      handler: createSyncRelayHandler({ storage, resolveActor: testActor }),
      streamBody: streamsRequestBody,
      maxBodyBytes: () => 21 * 1024 * 1024,
      oversized: () => new Response(null, { status: 413 }),
      failure: () => new Response(null, { status: 500 }),
    });
    await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
    cleanup.push(async () => {
      http.closeAllConnections();
      await new Promise<void>((resolve) => http.close(() => resolve()));
    });
    const owner = await computer({
      root: join(root, "owner"),
      relayUrl: `http://127.0.0.1:${(http.address() as AddressInfo).port}`,
      bearerToken: "test:owner",
      identity: { kind: "claim" },
    });
    const main = await owner.request("versions.ensureMain", {}, owner.workspace);
    const waits = createAccountFeedWaits(storage, new DiscussionActivityHub());
    const adapter = new VersionedLiveAdapter(owner.client, owner.workspace, {
      workspaceId: WORKSPACE,
    });
    await owner.sync();
    const after = async (method: string, params: { [key: string]: JsonValue }) => {
      const since = currentAccountFeedCursor(storage, WORKSPACE);
      await owner.request(
        `versionedText.${method}`,
        {
          versionId: main.id,
          origin: "api",
          ...(method === "write" ? { publish: true } : {}),
          ...params,
        },
        owner.workspace,
      );
      await owner.sync();
      const answer = await readAccountFeed(storage, waits, {
        workspaceId: WORKSPACE,
        userId: "owner",
        caller: "phone",
        since,
        holdMs: 0,
        signal: AbortSignal.timeout(DEADLINE_MS),
        authorize: async () => {},
      });
      if ("replace" in answer) throw new Error("The feed answered replace.");
      expect(answer.changed.files, method).toHaveLength(1);
      // The log puts every file where the engine lists it.
      const listed = await adapter.listTextFileMetadata({
        workspaceId: WORKSPACE,
        versionId: main.id as string,
      });
      expect(
        storage.accountFeedFilePaths(WORKSPACE).sort((a, b) => (a.path < b.path ? -1 : 1)),
      ).toEqual(listed.map(({ objectId, path }) => ({ objectId, path })));
      return answer.changed.fileListUnchanged ?? false;
    };

    expect(await after("write", { path: "note.md", text: "one", createOnly: true })).toBe(false);
    expect(await after("write", { path: "other.txt", text: "x", createOnly: true })).toBe(false);
    expect(await after("write", { path: "note.md", text: "two" })).toBe(true);
    expect(await after("write", { path: "other.txt", text: "y" })).toBe(true);
    // Whoever renames or deletes a file does it on disk too.
    const onDisk = (path: string) => join(root, "owner", path);
    await mkdir(onDisk("Plans"));
    await rename(onDisk("note.md"), onDisk("Plans/note.md"));
    expect(await after("rename", { fromPath: "note.md", toPath: "Plans/note.md" })).toBe(false);
    expect(await after("write", { path: "Plans/note.md", text: "three" })).toBe(true);
    await rm(onDisk("Plans/note.md"));
    expect(await after("delete", { path: "Plans/note.md" })).toBe(false);
    expect(await after("write", { path: "Plans/note.md", text: "four", createOnly: true })).toBe(
      false,
    );
    expect(await after("write", { path: "Plans/note.md", text: "five" })).toBe(true);
  },
  120_000,
);
