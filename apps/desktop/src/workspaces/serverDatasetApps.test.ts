import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { openedLocalState } from "../testing/preparedLocalState";
import { sourceCaptureAdapter } from "../testing/sourceCaptureAdapter";
import { createDatasetFixtureCompiler } from "../testing/datasetFixtureCompiler";
import { unguardedCollections } from "../testing/collectionsHolder";
import { AppBackendRuntimeError } from "@dohc/app-backend-runtime";
import { AppBackendLimitError } from "@dohc/security-contract/app-backend";
import { describeDatasetRevision } from "@dohc/security-contract/dataset-artifacts";
import { datasetResponseAction, readDatasetResponse } from "../ipc/readDatasetResponse";
import { markDatasetServerNotFound } from "../ipc/errorWords";
import { compileClosedApp } from "./closedAppCompiler";
import { generateDatasetFormSources } from "./datasetFormGenerator";
import { createLocalDatasetHost } from "./localDatasetHost";
import {
  createLocalAppLaunchHost,
  LocalAppConflictError,
  LocalAppUnavailableError,
} from "./localAppLaunch";
import { prepareLocalAppPublication } from "./ownerAppPublication";
import { sendCollectionsUp } from "./collectionMove";
import { createServerCollectionsTransport, type ServerOwnerDatasetCopy } from "./serverDatasetApps";
import {
  sealWorkspaceSecret,
  workspaceSecretKeyring,
} from "../../../../services/sync-relay/src/workspaceSecretCrypto";
import {
  definition,
  id,
  operationSource,
  revision,
  schemaSql,
  startTestRelay,
} from "./serverCollectionsTestRelay";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function computerWithApp(latencyMs = 0) {
  const relay = await startTestRelay();
  cleanups.push(() => relay.close());
  await relay.activate();
  const workspaceRoot = await mkdtemp(join(tmpdir(), "dohc-server-app-"));
  cleanups.push(() => rm(workspaceRoot, { recursive: true, force: true }));
  await openedLocalState({ workspaceId: "w", rootPath: workspaceRoot });
  const trips: string[] = [];
  // Requests the server has answered, and a wait a test can put before a request reaches it. A request held in
  // `before` has not left this computer: once its caller stops waiting, it is never sent. A request held in `late`
  // has left: its caller can stop waiting, and the server still takes it. `deliveries` settles with each request
  // once the server has answered it or it can no longer reach the server. A request held in `lookup` waits, as
  // main's does for this computer's server session, for a step its signal does not stop.
  const answered: string[] = [];
  const gate: {
    lookup?: (trip: string) => Promise<void>;
    before?: (trip: string) => Promise<void>;
    late?: (trip: string) => Promise<void>;
  } = {};
  const deliveries: Array<Promise<unknown>> = [];
  const server = createServerCollectionsTransport(
    "w",
    async (path, body, signal, bytes) => {
      const trip = path.replace(/^\/sync\/w\/[^/]+\/[^/]+\//, "");
      trips.push(trip);
      const lookup = gate.lookup?.(trip);
      if (lookup) {
        deliveries.push(lookup);
        await lookup;
      }
      if (latencyMs) await new Promise((resolve) => setTimeout(resolve, latencyMs));
      // As main's transport sends it: an upload's bytes as the body, after their metadata.
      const send = (signal?: AbortSignal) =>
        fetch(`${relay.origin}${path}`, {
          method: "POST",
          headers: {
            authorization: "Bearer owner",
            ...(bytes
              ? {
                  "content-type": "application/octet-stream",
                  "x-dohc-app-meta": encodeURIComponent(JSON.stringify(body)),
                }
              : { "content-type": "application/json" }),
          },
          body: bytes ? new Uint8Array(bytes) : JSON.stringify(body),
          ...(signal ? { signal } : {}),
        });
      const delivery = (async () => {
        await gate.before?.(trip);
        const late = gate.late;
        if (!late) return send(signal);
        await late(trip);
        return send();
      })();
      deliveries.push(delivery.catch(() => undefined));
      const response = await new Promise<Response>((resolve, reject) => {
        signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
        delivery.then(resolve, reject);
      });
      answered.push(trip);
      // Read as main's transport reads the server's answer.
      const value = (await readDatasetResponse(
        response,
        datasetResponseAction(path) ?? "describe",
        new AbortController().signal,
      )) as { code?: string } | null;
      if (!response.ok)
        throw markDatasetServerNotFound(
          new Error(`${response.status} ${value?.code ?? ""}`),
          response.status,
          value,
        );
      return value;
    },
    async (path, signal) => {
      trips.push(path.replace(/^\/sync\/w\/[^/]+\/[^/]+/, "describe"));
      const response = await fetch(`${relay.origin}${path}`, {
        headers: { authorization: "Bearer owner" },
        ...(signal ? { signal } : {}),
      });
      const value = await readDatasetResponse(response, "describe", new AbortController().signal);
      if (!response.ok) throw new Error(String(response.status));
      return value;
    },
  );
  const open = async () => {
    const host = await createLocalDatasetHost({
      holder: unguardedCollections,
      localPersonId: () => "person-local",
      workspaceId: "w",
      workspaceRoot,
      compile: createDatasetFixtureCompiler(),
      collectionsServer: () => server,
      datasetPath: async () => "data/dataset.json",
      external: {
        unavailable: () => null,
        call: () => Promise.reject(new Error("Sent from this computer.")),
      },
    });
    cleanups.push(() => host.close());
    return host;
  };
  const host = await open();
  const files = new Map<string, string>([["data/dataset.json", JSON.stringify(definition)]]);
  const generated = generateDatasetFormSources({
    datasetPath: "data/dataset.json",
    approvedRevision: revision,
    tableId: id(2),
    createOperationId: id(5),
    appRoot: "app",
    fieldIds: [id(4)],
  });
  for (const [path, source] of Object.entries(generated.files)) files.set(`app/${path}`, source);
  const prepareApp = (versionId = "main") =>
    prepareLocalAppPublication(
      { workspaceId: "w", appRoot: "app", versionId },
      {
        deferredWrites: [],
        adapter: sourceCaptureAdapter(files),
        compile: compileClosedApp,
        signal: new AbortController().signal,
        assertCurrent() {},
        resolveDatasetRevision: async () => revision,
      },
    );
  const app = await prepareApp();
  const published = await host.apps.activate(app, new AbortController().signal);
  const submit = (name: string, authorityRevision = published.authorityRevision) => ({
    authorityRevision,
    operation: "add",
    idempotencyKey: `submit-${name}`,
    input: { values: { [id(4)]: name } },
  });
  const names = async () =>
    ((await (await relay.computer()).read()).result as Array<{ name: string }>).map(
      (row) => row.name,
    );
  // A change sent to the server directly, as the app at the server's latest approval of it.
  const serverChange = () =>
    server.request(
      published.publicationId,
      "invoke",
      submit("Drew", relay.appRevision(published.publicationId)),
    );
  // What the server answers that change: "ran", or the refusal's status.
  const serverRuns = () =>
    serverChange().then(
      () => "ran",
      (error: Error) => error.message.slice(0, 3),
    );
  // Holds the next request of this kind before it leaves this computer, until `release`.
  const hold = (kind: "lookup" | "before" | "late", trip: string) => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      gate[kind] = async (sent) => {
        if (sent !== trip) return;
        gate[kind] = undefined;
        resolve();
        await new Promise<void>((go) => (release = go));
      };
    });
    return { held, release: () => release() };
  };
  return {
    relay,
    server,
    host,
    open,
    app,
    files,
    prepareApp,
    published,
    submit,
    names,
    trips,
    answered,
    gate,
    deliveries,
    serverChange,
    serverRuns,
    hold,
  };
}

it("approves an app on this computer over a Collection on the workspace's server, and the server runs its changes as that app", async () => {
  const f = await computerWithApp();
  expect(
    await f.host.apps.request(f.published.publicationId, "invoke", f.submit("Alex")),
  ).toMatchObject({ replayed: false });
  expect(await f.names()).toEqual(["Alex"]);

  // Use the server's current approval. It lets the app submit but not read the owner's list.
  const submission = f.submit("Blake", f.relay.appRevision(f.published.publicationId));
  await expect(
    f.server.request(f.published.publicationId, "invoke", submission),
  ).resolves.toMatchObject({ replayed: false });
  await expect(
    f.server.request(f.published.publicationId, "invoke", {
      authorityRevision: submission.authorityRevision,
      idempotencyKey: "read-one",
      operation: "read",
      input: {},
    }),
  ).rejects.toThrow(/^40[04]/);
  await expect(
    f.server.request(f.published.publicationId, "invoke", {
      ...f.submit("Rename", submission.authorityRevision),
      operation: "rename",
      input: { id: 1, name: "Blake" },
    }),
  ).rejects.toThrow(/^40[04]/);
  expect(await f.names()).toEqual(["Alex", "Blake"]);
}, 60_000);

it("opens a table the app's operations use in the server's approved rules, and nothing once those rules differ from the app's", async () => {
  const f = await computerWithApp();
  const show = vi.fn(() => true);
  const life = new AbortController();
  const launcher = await createLocalAppLaunchHost({ backend: f.host.apps, lifetime: life.signal });
  cleanups.push(() => launcher.close());
  // As the app's bootstrap asks after a click: the answer is what the app sees.
  const open = async (table: string) => {
    const session = await launcher.launchSession(f.published.publicationId, life.signal, {
      keepAlive: true,
      beginOpenCollection: () => show,
    });
    try {
      const url = new URL(session.url);
      const post = (path: string, body: unknown, extra?: Record<string, string>) =>
        fetch(url.origin + path, {
          method: "POST",
          headers: { origin: url.origin, "content-type": "application/json", ...extra },
          body: JSON.stringify(body),
        });
      const { proof } = await (await post("/session", { handoff: url.hash.slice(1) })).json();
      const response = await post(
        "/host",
        { op: "host.openCollection", table, history: false },
        { "x-dohc-app-proof": proof, "x-dohc-app-activated": "1" },
      );
      expect(response.status).toBe(200);
      return await response.json();
    } finally {
      await session.stop();
    }
  };
  expect(await open(id(2))).toBe(true);
  expect(show).toHaveBeenCalledExactlyOnceWith({
    datasetPath: "data/dataset.json",
    datasetId: id(1),
    tableId: id(2),
    history: false,
  });
  expect(f.trips).toContain("describe");
  // A table no approved operation uses.
  expect(await open(id(3))).toBe(false);
  // The server's rules change while the Collection's path is looked up.
  const describe = f.server.describe;
  let described = 0;
  f.server.describe = async (...args) => {
    const rules = await describe(...args);
    return described++ ? { ...rules, revisionSha256: "0".repeat(64) } : rules;
  };
  expect(await open(id(2))).toBe(false);
  // The server approved other rules than the app was approved over.
  f.server.describe = async (...args) => ({
    ...(await describe(...args)),
    revisionSha256: "0".repeat(64),
  });
  expect(await open(id(2))).toBe(false);
  // A newer revision requires server-verified binding compatibility.
  f.server.describe = async (...args) => ({
    ...(await describe(...args)),
    revision: 2,
    revisionSha256: "1".repeat(64),
  });
  f.server.isBindingCompatible = async () => false;
  expect(await open(id(2))).toBe(false);
  f.server.isBindingCompatible = async () => true;
  expect(await open(id(2))).toBe(true);
  expect(show).toHaveBeenCalledTimes(2);
}, 60_000);

it("previews a non-Main version's app through the owner's reads, never approving it on the server", async () => {
  const f = await computerWithApp();
  await f.host.apps.request(f.published.publicationId, "invoke", f.submit("Alex"));
  const manifest = JSON.parse(f.files.get("app/app.publish.json")!);
  manifest.dataset.operationIds = [id(5), id(6)];
  f.files.set("app/app.publish.json", JSON.stringify(manifest));
  f.trips.length = 0;
  const preview = await f.host.apps.activate(
    await f.prepareApp("feature"),
    new AbortController().signal,
  );
  expect(f.host.apps.list("app", "feature")).toMatchObject([{ versionId: "feature" }]);
  expect(
    await f.host.apps.request(preview.publicationId, "invoke", {
      authorityRevision: preview.authorityRevision,
      operation: "read",
      idempotencyKey: "read-one",
      input: {},
    }),
  ).toMatchObject({ result: [{ name: "Alex" }] });
  for (const action of ["invoke", "attempt", "upload"] as const)
    await expect(
      f.host.apps.request(
        preview.publicationId,
        action,
        f.submit("Blake", preview.authorityRevision),
      ),
    ).rejects.toThrow(
      "Previews of non-Main versions are read-only. Merge into Main to save changes to this Collection.",
    );
  expect(f.trips).toEqual(["invoke"]);
  expect(await f.names()).toEqual(["Alex"]);
}, 60_000);

it("sends an app's upload to the server as its bytes, and refuses bytes that differ from its length", async () => {
  const f = await computerWithApp();
  const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3]);
  const upload = {
    authorityRevision: f.published.authorityRevision,
    idempotencyKey: "photo",
    name: "photo.png",
    contentType: "image/png",
    byteLength: png.byteLength,
    bytes: png,
  };
  expect(await f.host.apps.request(f.published.publicationId, "upload", upload)).toMatchObject({
    file: {
      name: "photo.png",
      byteLength: png.byteLength,
      sha256: createHash("sha256").update(png).digest("hex"),
    },
    replayed: false,
  });
  expect(f.trips.filter((trip) => trip.endsWith("upload"))).toEqual(["backend/upload"]);
  await expect(
    f.host.apps.request(f.published.publicationId, "upload", {
      ...upload,
      idempotencyKey: "short",
      byteLength: png.byteLength + 1,
    }),
  ).rejects.toThrow("Invalid app upload.");
  expect(f.trips.filter((trip) => trip.endsWith("upload"))).toEqual(["backend/upload"]);
}, 60_000);

it("tells an app on this computer why the server refused its change", async () => {
  const f = await computerWithApp();
  const refused = f.host.apps.request(f.published.publicationId, "invoke", f.submit("Full"));
  await expect(refused).rejects.toBeInstanceOf(AppBackendRuntimeError);
  await expect(refused).rejects.toMatchObject({
    refusal: { code: "full", message: "This list is full." },
  });
  expect(await f.names()).toEqual([]);
}, 60_000);

it("runs no change from an app withdrawn here while the change was on its way, and does not approve it again", async () => {
  const f = await computerWithApp();
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    f.gate.before = async (trip) => {
      if (trip !== "backend/invoke") return;
      f.gate.before = undefined;
      resolve();
      await new Promise<void>((go) => (release = go));
    };
  });
  const change = f.host.apps.request(f.published.publicationId, "invoke", f.submit("Alex"));
  change.catch(() => undefined);
  await held;
  f.answered.length = 0;
  await f.host.apps.withdraw(f.published.publicationId, f.published.authorityRevision);
  // The server takes the withdrawal before the change reaches it.
  await expect.poll(() => f.answered).toContain("binding");
  release();
  await expect(change).rejects.toThrow();
  expect(await f.names()).toEqual([]);
  // The server still refuses the app: nothing approved it again.
  await expect(f.serverChange()).rejects.toThrow(/^404/);
  expect(await f.names()).toEqual([]);
}, 60_000);

it("creates a Collection on the workspace's server from rules prepared here, and keeps none of it on this computer", async () => {
  const f = await computerWithApp();
  const prepared = await f.host.prepare({
    descriptorPath: "dataset.json",
    adapter: sourceCaptureAdapter(
      new Map([
        ["dataset.json", JSON.stringify({ ...definition, datasetId: id(9), name: "Second" })],
        [definition.schemaPath, schemaSql],
        [definition.operationsPath, operationSource],
      ]),
    ),
  });
  const approved = await f.host.approve({
    preparationId: prepared.preparationId,
    revisionSha256: prepared.revision.revisionSha256,
  });
  expect(approved.revisionSha256).toBe(prepared.revision.revisionSha256);
  const computer = await f.relay.computer();
  expect((await computer.data.list({})).datasets.map((dataset) => dataset.datasetId)).toEqual([
    id(1),
    id(9),
  ]);
  expect(f.host.keptDatasetIds()).toEqual([]);
}, 60_000);

it("replays, on the server, an app's change this computer made before the Collection went up", async () => {
  const relay = await startTestRelay();
  cleanups.push(() => relay.close());
  const workspaceRoot = await mkdtemp(join(tmpdir(), "dohc-server-app-sent-"));
  cleanups.push(() => rm(workspaceRoot, { recursive: true, force: true }));
  await openedLocalState({ workspaceId: "w", rootPath: workspaceRoot });
  const send = async (path: string, init: RequestInit) => {
    const response = await fetch(`${relay.origin}${path}`, {
      ...init,
      headers: { ...Object.fromEntries(new Headers(init.headers)), authorization: "Bearer owner" },
      ...(init.body instanceof ReadableStream ? { duplex: "half" as const } : {}),
    });
    // Read as main's transport reads the server's answer.
    const value = (await readDatasetResponse(
      response,
      datasetResponseAction(path) ?? "describe",
      new AbortController().signal,
    )) as { code?: string } | null;
    if (!response.ok)
      throw markDatasetServerNotFound(
        new Error(`${response.status} ${value?.code ?? ""}`),
        response.status,
        value,
      );
    return value;
  };
  const server = createServerCollectionsTransport(
    "w",
    (path, body, signal) =>
      send(path, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
        ...(signal ? { signal } : {}),
      }),
    (path, signal) => send(path, { method: "GET", ...(signal ? { signal } : {}) }),
  );
  let syncing = false;
  const host = await createLocalDatasetHost({
    holder: unguardedCollections,
    localPersonId: () => "person-local",
    workspaceId: "w",
    workspaceRoot,
    compile: createDatasetFixtureCompiler(),
    collectionsServer: () => (syncing ? server : null),
  });
  cleanups.push(() => host.close());
  const files = new Map<string, string>([
    ["data/dataset.json", JSON.stringify(definition)],
    [definition.schemaPath, schemaSql],
    [definition.operationsPath, operationSource],
  ]);
  const prepared = await host.prepare({
    descriptorPath: "data/dataset.json",
    adapter: sourceCaptureAdapter(files),
  });
  await host.approve({
    preparationId: prepared.preparationId,
    revisionSha256: prepared.revision.revisionSha256,
  });
  const generated = generateDatasetFormSources({
    datasetPath: "data/dataset.json",
    approvedRevision: revision,
    tableId: id(2),
    createOperationId: id(5),
    appRoot: "app",
    fieldIds: [id(4)],
  });
  for (const [path, source] of Object.entries(generated.files)) files.set(`app/${path}`, source);
  const app = await prepareLocalAppPublication(
    { workspaceId: "w", appRoot: "app", versionId: "main" },
    {
      deferredWrites: [],
      adapter: sourceCaptureAdapter(files),
      compile: compileClosedApp,
      signal: new AbortController().signal,
      assertCurrent() {},
      resolveDatasetRevision: async () => revision,
    },
  );
  const published = await host.apps.activate(app, new AbortController().signal);
  const submit = {
    authorityRevision: published.authorityRevision,
    operation: "add",
    idempotencyKey: "submit-before",
    input: { values: { [id(4)]: "Alex" } },
  };
  expect(await host.apps.request(published.publicationId, "invoke", submit)).toMatchObject({
    replayed: false,
  });

  const credentials = {
    serverUrl: relay.origin,
    relayUrl: relay.origin,
    email: "owner@example.test",
    userId: "owner",
    token: "owner",
  };
  const session = { credentials, credentialGeneration: 1 };
  expect(
    await sendCollectionsUp({
      local: host,
      workspaceId: "w",
      server: async () => session,
      currentCredentialGeneration: () => 1,
      relayStream: (_credentials, path, init) => send(path, init),
      signal: new AbortController().signal,
    }),
  ).toEqual(new Map());
  syncing = true;

  // A retry of the same change, as after a lost answer, finds the change the server now holds.
  expect(await host.apps.request(published.publicationId, "invoke", submit)).toMatchObject({
    replayed: true,
  });
  expect(
    ((await (await relay.computer()).read()).result as Array<{ name: string }>).map(
      (row) => row.name,
    ),
  ).toEqual(["Alex"]);
}, 60_000);

it("sends a synced workspace's outside call through its server, which adds the secret, and withdraws the app there too", async () => {
  const sent: unknown[] = [];
  const relay = await startTestRelay({
    appExternalTransport: {
      resolve: async (rawUrl) => {
        const url = new URL(rawUrl);
        return {
          href: url.href,
          url,
          canonicalHost: url.hostname,
          address: "93.184.216.34",
          family: 4,
        };
      },
      read: async (request) => {
        sent.push(request.headers.Authorization);
        return {
          status: 200,
          contentType: "application/json",
          contentEncoding: null,
          body: Buffer.from('{"events":3}'),
        };
      },
    },
  });
  cleanups.push(() => relay.close());
  const workspaceRoot = await mkdtemp(join(tmpdir(), "dohc-server-external-"));
  cleanups.push(() => rm(workspaceRoot, { recursive: true, force: true }));
  await openedLocalState({ workspaceId: "w", rootPath: workspaceRoot });
  const server = createServerCollectionsTransport(
    "w",
    async (path, body, signal) => {
      const response = await fetch(`${relay.origin}${path}`, {
        method: "POST",
        headers: { authorization: "Bearer owner", "content-type": "application/json" },
        body: JSON.stringify(body),
        ...(signal ? { signal } : {}),
      });
      const value = (await readDatasetResponse(
        response,
        datasetResponseAction(path) ?? "describe",
        new AbortController().signal,
      )) as { code?: string } | null;
      if (!response.ok)
        throw markDatasetServerNotFound(new Error(String(response.status)), response.status, value);
      return value;
    },
    async () => {
      throw new Error("This test reads no Collection description.");
    },
  );
  let paused: string | null = null;
  const host = await createLocalDatasetHost({
    holder: unguardedCollections,
    localPersonId: () => "person-local",
    workspaceId: "w",
    workspaceRoot,
    compile: createDatasetFixtureCompiler(),
    collectionsServer: () => server,
    external: {
      unavailable: () => paused,
      call: () => Promise.reject(new Error("Sent from this computer.")),
    },
  });
  cleanups.push(() => host.close());
  const files = new Map([
    [
      "stats/app.publish.json",
      JSON.stringify({
        entryPath: "main.ts",
        inputs: ["main.ts"],
        packageMap: {},
        external: {
          events: {
            method: "GET",
            url: "https://us.posthog.com/api/events/",
            secret: { name: "POSTHOG_KEY", header: "Authorization", prefix: "Bearer " },
          },
        },
      }),
    ],
    ["stats/main.ts", "export {};"],
  ]);
  const app = await prepareLocalAppPublication(
    { workspaceId: "w", appRoot: "stats", versionId: "main" },
    {
      deferredWrites: [],
      adapter: sourceCaptureAdapter(files),
      compile: compileClosedApp,
      signal: new AbortController().signal,
      assertCurrent() {},
      resolveDatasetRevision: async () => revision,
    },
  );
  const published = await host.apps.activate(app, new AbortController().signal);
  const call = (approved = published) =>
    host.apps.external!(
      approved.publicationId,
      { authorityRevision: approved.authorityRevision, operation: "events", input: {} },
      new AbortController().signal,
    );
  const onServer = (publicationId: string) =>
    expect.poll(
      () =>
        relay.storage.db
          .prepare(
            "SELECT candidate FROM sync_relay_local_dataset_apps WHERE workspace_id='w' AND app_id=?",
          )
          .get(publicationId)?.candidate,
    );
  await expect(call()).rejects.toMatchObject({
    refusal: {
      code: "external_unavailable",
      message: "Secret POSTHOG_KEY isn't in Settings > Secrets.",
    },
  });
  const keyring = workspaceSecretKeyring({ linkKey: "server-collections-test-key" })!;
  const secret = {
    workspaceId: "w",
    ownerUserId: "owner",
    name: "POSTHOG_KEY",
    usage: "http-header" as const,
    allowedHosts: ["us.posthog.com"],
  };
  relay.storage.upsertWorkspaceSecret({
    ...secret,
    mode: "create",
    keyId: keyring.activeId,
    seal: (generation) =>
      sealWorkspaceSecret({
        ...secret,
        keyring,
        keyId: keyring.activeId,
        generation,
        plaintext: "phx_synced",
      }),
    nowMs: 10,
  });
  expect(await call()).toEqual({ status: 200, data: { events: 3 } });
  expect(sent).toEqual(["Bearer phx_synced"]);
  paused = "Sync is paused for this workspace.";
  await expect(call()).rejects.toMatchObject({ refusal: { code: "external_unavailable" } });
  expect(sent).toHaveLength(1);
  paused = null;
  files.set("stats/main.ts", "export const version = 2;");
  const updated = await host.apps.activate(
    await prepareLocalAppPublication(
      { workspaceId: "w", appRoot: "stats", versionId: "main" },
      {
        deferredWrites: [],
        adapter: sourceCaptureAdapter(files),
        compile: compileClosedApp,
        signal: new AbortController().signal,
        assertCurrent() {},
        resolveDatasetRevision: async () => revision,
      },
    ),
    new AbortController().signal,
  );
  await onServer(published.publicationId).toBe("");
  expect(await call(updated)).toEqual({ status: 200, data: { events: 3 } });
  await host.apps.withdraw(updated.publicationId, updated.authorityRevision);
  await onServer(updated.publicationId).toBe("");
});

it("restores an archived local app on a synced workspace, rejects stale root revisions before server approval, and withdraws orphaned remote bindings on local commit conflict", async () => {
  const f = await computerWithApp();
  const signal = new AbortController().signal;
  const onServer = (publicationId: string) =>
    f.relay.storage.db
      .prepare(
        "SELECT candidate FROM sync_relay_local_dataset_apps WHERE workspace_id='w' AND app_id=?",
      )
      .get(publicationId)?.candidate;

  const v1 = await f.host.apps.activate(await f.prepareApp(), signal);
  f.files.set("app/frontend.js", `${f.files.get("app/frontend.js") ?? ""}\ndocument.title = "v2";`);
  await f.host.apps.activate(await f.prepareApp(), signal);
  await expect.poll(() => onServer(v1.publicationId)).toBe("");
  expect(f.host.apps.history("app", "main").map((h) => h.publicationId)).toEqual([
    v1.publicationId,
  ]);

  const staleStored = f.host.apps.readHistory(v1.publicationId)!;
  f.files.set("app/frontend.js", `${f.files.get("app/frontend.js") ?? ""}\ndocument.title = "v3";`);
  const v3 = await f.host.apps.activate(await f.prepareApp(), signal);
  const tripsBefore = f.trips.length;
  await expect(
    f.host.apps.activate(staleStored.prepared, signal, null, staleStored.rootRevision),
  ).rejects.toThrow("This app approval changed. Prepare the app again.");
  expect(f.trips.length).toBe(tripsBefore);
  expect(onServer(v1.publicationId)).toBe("");

  const racingStored = f.host.apps.readHistory(v1.publicationId)!;
  let releaseRace!: () => void;
  let raceArrived!: () => void;
  const raceWaiting = new Promise<void>((resolve) => {
    raceArrived = resolve;
  });
  let interceptFirstBinding = true;
  f.gate.before = async (trip) => {
    if (trip === "binding" && interceptFirstBinding) {
      interceptFirstBinding = false;
      raceArrived();
      await new Promise<void>((resolve) => {
        releaseRace = resolve;
      });
    }
  };
  const racingRestore = f.host.apps.activate(
    racingStored.prepared,
    signal,
    null,
    racingStored.rootRevision,
  );
  await raceWaiting;
  f.files.set("app/frontend.js", `${f.files.get("app/frontend.js") ?? ""}\ndocument.title = "v4";`);
  const v4 = await f.host.apps.activate(await f.prepareApp(), signal);
  f.gate.before = undefined;
  releaseRace();
  await expect(racingRestore).rejects.toThrow("This app approval changed. Prepare the app again.");
  await expect.poll(() => onServer(v1.publicationId)).toBe("");
  expect(v4.publicationId).not.toBe(v3.publicationId);

  const freshStored = f.host.apps.readHistory(v1.publicationId)!;
  const restored = await f.host.apps.activate(
    freshStored.prepared,
    signal,
    null,
    freshStored.rootRevision,
  );
  expect(restored.publicationId).toBe(v1.publicationId);
  expect(
    await f.host.apps.request(restored.publicationId, "invoke", {
      authorityRevision: restored.authorityRevision,
      operation: "add",
      idempotencyKey: "synced-restored-1",
      input: { values: { [id(4)]: "SyncedRestored" } },
    }),
  ).toMatchObject({ replayed: false });
});

it("serves single-Collection warm reads via ownerCopy, falls back on null/operational failure, rethrows deterministic errors, and fences writes synchronously", async () => {
  const f = await computerWithApp();
  const appFiles = new Map([
    ["data/dataset.json", JSON.stringify(definition)],
    [
      "app/app.publish.json",
      JSON.stringify({
        version: 1,
        entryPath: "main.ts",
        inputs: ["main.ts"],
        dataset: { kind: "dataset", datasetPath: "data/dataset.json", operations: ["add", "read"] },
      }),
    ],
    ["app/main.ts", "export {};"],
  ]);
  const readWriteApp = await prepareLocalAppPublication(
    { workspaceId: "w", appRoot: "app", versionId: "main" },
    {
      deferredWrites: [],
      adapter: sourceCaptureAdapter(appFiles),
      compile: compileClosedApp,
      signal: new AbortController().signal,
      assertCurrent() {},
      resolveDatasetRevision: async () => revision,
    },
  );
  const seenReads: Array<{ minRevision?: number; op: string }> = [];
  const notedWrites: Array<{ datasetId: string; revision?: number }> = [];
  let copyMode: "warm" | "cold" | "operational" | "runtime" | "limit" = "warm";
  let copyRevision = 0;
  const ownerCopy: ServerOwnerDatasetCopy = {
    async readIfReady(input) {
      seenReads.push({ minRevision: input.minRevision, op: input.operationId });
      if (copyMode === "cold") return null;
      if (copyMode === "operational") throw new Error("Replica pool temporarily busy.");
      if (copyMode === "runtime")
        throw new AppBackendRuntimeError({ code: "refused", message: "Bad query." });
      if (copyMode === "limit") throw new AppBackendLimitError("Input too large.");
      if (input.minRevision !== undefined && copyRevision < input.minRevision) return null;
      return { result: { source: "local-copy" }, revision: copyRevision, replayed: false };
    },
    isReady: async () => true,
    noteServerWrite(datasetId, rev) {
      notedWrites.push({ datasetId, revision: rev });
    },
  };
  const workspaceRoot = await mkdtemp(join(tmpdir(), "dohc-server-copy-fast-"));
  cleanups.push(() => rm(workspaceRoot, { recursive: true, force: true }));
  await openedLocalState({ workspaceId: "w", rootPath: workspaceRoot });
  const host = await createLocalDatasetHost({
    holder: unguardedCollections,
    localPersonId: () => "person-local",
    workspaceId: "w",
    workspaceRoot,
    compile: createDatasetFixtureCompiler(),
    collectionsServer: () => f.server,
    ownerCopy: () => ownerCopy,
    external: {
      unavailable: () => null,
      call: () => Promise.reject(new Error("Sent from this computer.")),
    },
  });
  cleanups.push(() => host.close());
  const published = await host.apps.activate(readWriteApp, new AbortController().signal);
  const readReq = {
    authorityRevision: published.authorityRevision,
    operation: "read",
    idempotencyKey: "r-1",
    input: {},
  };

  // Warm local read uses zero relay invoke trips.
  f.trips.length = 0;
  expect(await host.apps.request(published.publicationId, "query", readReq)).toEqual({
    result: { source: "local-copy" },
    revision: 0,
    replayed: false,
  });
  expect(f.trips).toEqual([]);

  // Cold (null) and operational errors fall back to the server.
  copyMode = "cold";
  expect(await host.apps.request(published.publicationId, "query", readReq)).toMatchObject({
    result: [],
  });
  expect(f.trips.some((t) => t.endsWith("invoke"))).toBe(true);

  f.trips.length = 0;
  copyMode = "operational";
  expect(await host.apps.request(published.publicationId, "query", readReq)).toMatchObject({
    result: [],
  });
  expect(f.trips.some((t) => t.endsWith("invoke"))).toBe(true);

  // Deterministic app/limit errors rethrow without falling back to the server.
  f.trips.length = 0;
  copyMode = "runtime";
  await expect(host.apps.request(published.publicationId, "query", readReq)).rejects.toThrow(
    "Bad query.",
  );
  copyMode = "limit";
  await expect(host.apps.request(published.publicationId, "query", readReq)).rejects.toBeInstanceOf(
    AppBackendLimitError,
  );
  expect(f.trips).toEqual([]);

  // Write commits notify ownerCopy and fence immediate reads until copyRevision catches up.
  copyMode = "warm";
  const written = (await host.apps.request(published.publicationId, "invoke", {
    ...f.submit("Ada"),
    authorityRevision: published.authorityRevision,
  })) as { revision: number };
  expect(notedWrites).toEqual([{ datasetId: id(1), revision: written.revision }]);

  f.trips.length = 0;
  const afterWrite = (await host.apps.request(published.publicationId, "query", readReq)) as {
    result: unknown[];
  };
  expect(seenReads.at(-1)?.minRevision).toBe(written.revision);
  expect(afterWrite.result).toHaveLength(1);
  expect(f.trips.some((t) => t.endsWith("invoke"))).toBe(true);

  // Once copy catches up, reads return to the local fast path with zero server trips.
  copyRevision = written.revision;
  f.trips.length = 0;
  expect(await host.apps.request(published.publicationId, "query", readReq)).toEqual({
    result: { source: "local-copy" },
    revision: written.revision,
    replayed: false,
  });
  expect(f.trips).toEqual([]);
});

it("serves each Collection of a multi-Collection app from its own warm copy, and a write fences only its own Collection", async () => {
  const f = await computerWithApp();
  // A second Collection like the first, with its own ids.
  const shift = (text: string) => text.replace(/8000-00000000000(\d)/g, "8000-00000000001$1");
  const otherDefinition = JSON.parse(shift(JSON.stringify(definition))) as typeof definition;
  const otherSource = shift(operationSource);
  const otherRevision = describeDatasetRevision({
    definition: otherDefinition,
    revision: 1,
    schemaSql,
    operationSource: otherSource,
  });
  await f.relay.activate({ revision: otherRevision, operationSource: otherSource });
  const appFiles = new Map([
    ["one/dataset.json", JSON.stringify(definition)],
    ["two/dataset.json", JSON.stringify(otherDefinition)],
    [
      "app/app.publish.json",
      JSON.stringify({
        version: 2,
        entryPath: "main.ts",
        inputs: ["main.ts"],
        datasets: {
          one: { kind: "dataset", datasetPath: "one/dataset.json", operations: ["add", "read"] },
          two: { kind: "dataset", datasetPath: "two/dataset.json", operations: ["read"] },
        },
      }),
    ],
    ["app/main.ts", "export {};"],
  ]);
  const app = await prepareLocalAppPublication(
    { workspaceId: "w", appRoot: "app", versionId: "main" },
    {
      deferredWrites: [],
      adapter: sourceCaptureAdapter(appFiles),
      compile: compileClosedApp,
      signal: new AbortController().signal,
      assertCurrent() {},
      resolveDatasetRevision: async ({ datasetId }) =>
        datasetId === id(1) ? revision : otherRevision,
    },
  );
  // Each Collection's copy has caught up to its own revision.
  const caughtUp = new Map<string, number>([
    [id(1), 0],
    [id(11), 0],
  ]);
  const seenReads: Array<{ datasetId: string; minRevision?: number }> = [];
  const noted: string[] = [];
  // A copy that is not ready, as when its Collection was archived or lost its file.
  const notReady = new Set<string>();
  const ownerCopy: ServerOwnerDatasetCopy = {
    async readIfReady(input) {
      seenReads.push({ datasetId: input.datasetId, minRevision: input.minRevision });
      const at = caughtUp.get(input.datasetId)!;
      if (input.minRevision !== undefined && at < input.minRevision) return null;
      return { result: { copy: input.datasetId }, revision: at, replayed: false };
    },
    isReady: async (input) => !notReady.has(input.datasetId),
    noteServerWrite: (datasetId) => noted.push(datasetId),
  };
  const workspaceRoot = await mkdtemp(join(tmpdir(), "dohc-server-copy-multi-"));
  cleanups.push(() => rm(workspaceRoot, { recursive: true, force: true }));
  await openedLocalState({ workspaceId: "w", rootPath: workspaceRoot });
  const host = await createLocalDatasetHost({
    holder: unguardedCollections,
    localPersonId: () => "person-local",
    workspaceId: "w",
    workspaceRoot,
    compile: createDatasetFixtureCompiler(),
    collectionsServer: () => f.server,
    ownerCopy: () => ownerCopy,
    external: {
      unavailable: () => null,
      call: () => Promise.reject(new Error("Sent from this computer.")),
    },
  });
  cleanups.push(() => host.close());
  const published = await host.apps.activate(app, new AbortController().signal);
  const read = (dataset: string) =>
    host.apps.request(published.publicationId, "query", {
      authorityRevision: published.authorityRevision,
      operation: "read",
      idempotencyKey: `read-${dataset}`,
      input: {},
      dataset,
    });

  f.trips.length = 0;
  expect(await read("one")).toMatchObject({ result: { copy: id(1) } });
  expect(await read("two")).toMatchObject({ result: { copy: id(11) } });
  expect(f.trips).toEqual([]);

  const written = (await host.apps.request(published.publicationId, "invoke", {
    ...f.submit("Ada"),
    authorityRevision: published.authorityRevision,
    dataset: "one",
  })) as { revision: number };
  expect(noted).toEqual([id(1)]);
  // The written Collection reads from the server until its copy catches up; the other stays local.
  f.trips.length = 0;
  expect(await read("one")).toMatchObject({ result: [{ name: "Ada" }] });
  expect(seenReads.at(-1)).toEqual({ datasetId: id(1), minRevision: written.revision });
  expect(f.trips.filter((trip) => trip.endsWith("invoke"))).toHaveLength(1);
  f.trips.length = 0;
  expect(await read("two")).toMatchObject({ result: { copy: id(11) } });
  expect(seenReads.at(-1)).toEqual({ datasetId: id(11), minRevision: undefined });
  caughtUp.set(id(1), written.revision);
  expect(await read("one")).toMatchObject({ result: { copy: id(1) } });
  expect(f.trips).toEqual([]);

  // The server stops the app when any of its Collections stops, so a copy that isn't ready sends every read there.
  notReady.add(id(11));
  expect(await read("one")).toMatchObject({ result: [{ name: "Ada" }] });
  expect(f.trips.filter((trip) => trip.endsWith("invoke"))).toHaveLength(1);
});

it("runs synced Visitor Preview completely locally in memory with zero relay traffic, blocks external calls, and clears on release", async () => {
  const f = await computerWithApp();
  const previewDefinition: typeof definition = {
    ...definition,
    datasetId: id(21),
    tables: [
      {
        tableId: id(22),
        name: "Orders",
        sqlName: "orders",
        primaryKey: "id",
        fields: [
          {
            fieldId: id(23),
            name: "ID",
            sqlColumn: "id",
            type: "number",
            required: true,
            unique: true,
          },
          {
            fieldId: id(24),
            name: "Item",
            sqlColumn: "item",
            type: "text",
            required: true,
            unique: false,
          },
          {
            fieldId: id(25),
            name: "Who",
            sqlColumn: "who",
            type: "text",
            required: true,
            unique: false,
          },
        ],
      },
    ],
    operations: [
      {
        operationId: id(26),
        name: "place",
        label: "Place order",
        kind: "create",
        tableId: id(22),
        access: "link",
        readOnly: false,
        fieldIds: [id(24), id(25)],
      },
      {
        operationId: id(27),
        name: "mine",
        label: "My orders",
        kind: "read",
        tableId: id(22),
        access: "link",
        readOnly: true,
        fieldIds: [id(24), id(25)],
      },
      {
        operationId: id(28),
        name: "allOrders",
        label: "All orders",
        kind: "read",
        tableId: id(22),
        access: "owner",
        readOnly: true,
        fieldIds: [id(24), id(25)],
      },
      {
        operationId: id(29),
        name: "readReceipt",
        label: "Read receipt",
        kind: "read",
        tableId: id(22),
        access: "link",
        readOnly: true,
        fieldIds: [id(24)],
      },
      {
        operationId: id(30),
        name: "attachReceipt",
        label: "Attach receipt",
        kind: "create",
        tableId: id(22),
        access: "link",
        readOnly: false,
        fieldIds: [id(24), id(25)],
      },
    ],
  };
  const previewSchemaSql =
    "CREATE TABLE orders(id INTEGER PRIMARY KEY,item TEXT NOT NULL,who TEXT NOT NULL);";
  const previewOpSource = `globalThis.operations={
    place(ctx,input){
      const who = ctx.caller.appUserId || 'anon';
      ctx.db.execute('INSERT INTO orders(item,who) VALUES(?,?)',[input.item,who]);
      return { item: input.item, who };
    },
    mine(ctx){
      const who = ctx.caller.appUserId || 'anon';
      return ctx.db.query('SELECT item,who FROM orders WHERE who=? ORDER BY id',[who]);
    },
    allOrders(ctx){
      return ctx.db.query('SELECT item,who FROM orders ORDER BY id');
    },
    readReceipt(ctx,input){
      return input.wrap ? { wrapped: input.fileId } : { fileId: input.fileId };
    },
    attachReceipt(ctx,input){
      const file = ctx.files.attach(input.fileId);
      const who = ctx.caller.appUserId || 'anon';
      ctx.db.execute('INSERT INTO orders(item,who) VALUES(?,?)',[file.fileId,who]);
      return { fileId: file.fileId };
    }
  };`;
  const previewRevision = describeDatasetRevision({
    definition: previewDefinition,
    revision: 1,
    schemaSql: previewSchemaSql,
    operationSource: previewOpSource,
  });
  await f.relay.activate({
    revision: previewRevision,
    schemaSql: previewSchemaSql,
    operationSource: previewOpSource,
  });

  // Build a real SQLite snapshot seeded with one pre-existing visitor-a row.
  const seedDir = await mkdtemp(join(tmpdir(), "dohc-preview-seed-"));
  cleanups.push(() => rm(seedDir, { recursive: true, force: true }));
  const seedPath = join(seedDir, "seed.sqlite");
  const seedDb = new DatabaseSync(seedPath);
  seedDb.exec(previewSchemaSql);
  seedDb.prepare("INSERT INTO orders(item,who) VALUES(?,?)").run("Seeded Mug", "preview-a");
  seedDb.close();
  const snapshotBytes = new Uint8Array(await readFile(seedPath));

  const appFiles = new Map([
    ["orders/dataset.json", JSON.stringify(previewDefinition)],
    [
      "app/app.publish.json",
      JSON.stringify({
        version: 2,
        entryPath: "main.ts",
        inputs: ["main.ts"],
        datasets: {
          orders: {
            kind: "dataset",
            datasetPath: "orders/dataset.json",
            operations: ["place", "mine", "allOrders", "readReceipt", "attachReceipt"],
          },
        },
        external: {
          ping: {
            method: "GET",
            url: "https://api.example.com/ping",
            access: "viewers",
            secret: { name: "API_KEY", header: "Authorization", prefix: "Bearer " },
          },
        },
      }),
    ],
    ["app/main.ts", "export {};"],
  ]);
  const app = await prepareLocalAppPublication(
    { workspaceId: "w", appRoot: "app", versionId: "main" },
    {
      deferredWrites: [],
      adapter: sourceCaptureAdapter(appFiles),
      compile: compileClosedApp,
      signal: new AbortController().signal,
      assertCurrent() {},
      resolveDatasetRevision: async () => previewRevision,
    },
  );

  let seedAvailable = false;
  const ownerCopy: ServerOwnerDatasetCopy = {
    readIfReady: async () => null,
    isReady: async () => seedAvailable,
    noteServerWrite() {},
    async previewSeed(input) {
      if (!seedAvailable || input.datasetId !== id(21)) return null;
      return {
        snapshotBytes,
        revision: previewRevision,
        schemaSql: previewSchemaSql,
        operationSource: previewOpSource,
      };
    },
  };
  const workspaceRoot = await mkdtemp(join(tmpdir(), "dohc-server-preview-"));
  cleanups.push(() => rm(workspaceRoot, { recursive: true, force: true }));
  await openedLocalState({ workspaceId: "w", rootPath: workspaceRoot });
  const host = await createLocalDatasetHost({
    holder: unguardedCollections,
    localPersonId: () => "person-local",
    workspaceId: "w",
    workspaceRoot,
    compile: createDatasetFixtureCompiler(),
    collectionsServer: () => f.server,
    ownerCopy: () => ownerCopy,
    external: {
      unavailable: () => null,
      call: () => Promise.reject(new Error("Sent from this computer.")),
    },
  });
  cleanups.push(() => host.close());
  const published = await host.apps.activate(app, new AbortController().signal);
  const visitorA = {
    sessionId: "sess-1",
    user: { appUserId: "preview-a", email: "visitor-a@example.com" },
  };
  const visitorB = {
    sessionId: "sess-1",
    user: { appUserId: "preview-b", email: "visitor-b@example.com" },
  };

  // Fails closed without touching the server while the local copy isn't ready yet.
  f.trips.length = 0;
  await expect(
    host.apps.request(
      published.publicationId,
      "query",
      {
        authorityRevision: published.authorityRevision,
        operation: "mine",
        idempotencyKey: "q-cold",
        input: {},
        dataset: "orders",
      },
      undefined,
      false,
      visitorA,
    ),
  ).rejects.toBeInstanceOf(LocalAppUnavailableError);
  expect(f.trips).toEqual([]);

  // Once the copy is warm, preview runs entirely locally in memory.
  seedAvailable = true;
  let wakes = 0;
  const unsub = host.apps.subscribeDatasetChanges?.(
    published.publicationId,
    published.authorityRevision,
    () => {
      wakes += 1;
    },
    visitorA,
  );
  const initialRev = host.apps.datasetRevisions?.(
    published.publicationId,
    published.authorityRevision,
    visitorA,
  );
  expect(initialRev).toEqual({ orders: 1 });

  // Visitor A sees the seeded row and can place a preview order with zero server trips.
  expect(
    await host.apps.request(
      published.publicationId,
      "query",
      {
        authorityRevision: published.authorityRevision,
        operation: "mine",
        idempotencyKey: "q-a-0",
        input: {},
        dataset: "orders",
      },
      undefined,
      false,
      visitorA,
    ),
  ).toMatchObject({ result: [{ item: "Seeded Mug", who: "preview-a" }] });

  await host.apps.request(
    published.publicationId,
    "invoke",
    {
      authorityRevision: published.authorityRevision,
      operation: "place",
      idempotencyKey: "p-a-1",
      input: { item: "Preview Tea" },
      dataset: "orders",
    },
    undefined,
    false,
    visitorA,
  );
  expect(wakes).toBe(1);
  expect(
    host.apps.datasetRevisions?.(published.publicationId, published.authorityRevision, visitorA),
  ).toEqual({ orders: 2 });

  // Visitor A sees their new preview row; Visitor B on the same session does not.
  expect(
    await host.apps.request(
      published.publicationId,
      "query",
      {
        authorityRevision: published.authorityRevision,
        operation: "mine",
        idempotencyKey: "q-a-1",
        input: {},
        dataset: "orders",
      },
      undefined,
      false,
      visitorA,
    ),
  ).toMatchObject({
    result: [
      { item: "Seeded Mug", who: "preview-a" },
      { item: "Preview Tea", who: "preview-a" },
    ],
  });
  expect(
    await host.apps.request(
      published.publicationId,
      "query",
      {
        authorityRevision: published.authorityRevision,
        operation: "mine",
        idempotencyKey: "q-b-1",
        input: {},
        dataset: "orders",
      },
      undefined,
      false,
      visitorB,
    ),
  ).toMatchObject({ result: [] });

  // Owner-only operations are refused in visitor preview.
  await expect(
    host.apps.request(
      published.publicationId,
      "query",
      {
        authorityRevision: published.authorityRevision,
        operation: "allOrders",
        idempotencyKey: "q-owner",
        input: {},
        dataset: "orders",
      },
      undefined,
      false,
      visitorA,
    ),
  ).rejects.toMatchObject({ refusal: { code: "operation_not_approved" } });

  // External HTTP calls fail closed in synced visitor preview without contacting the server.
  await expect(
    host.apps.external!(
      published.publicationId,
      {
        authorityRevision: published.authorityRevision,
        operation: "ping",
        input: {},
      },
      new AbortController().signal,
      visitorA,
    ),
  ).rejects.toMatchObject({ refusal: { code: "external_unavailable" } });

  // Pending attempts work locally, and resume detects committed writes.
  const savedAttempt = (await host.apps.request(
    published.publicationId,
    "attempt",
    {
      authorityRevision: published.authorityRevision,
      operation: "place",
      dataset: "orders",
      action: "save",
      idempotencyKey: "attempt-1",
      input: { item: "Attempt Matcha" },
    },
    undefined,
    false,
    visitorA,
  )) as { attempt: { token: string; idempotencyKey: string } };
  expect(savedAttempt.attempt.idempotencyKey).toBe("attempt-1");
  await host.apps.request(
    published.publicationId,
    "invoke",
    {
      authorityRevision: published.authorityRevision,
      operation: "place",
      idempotencyKey: "attempt-1",
      input: { item: "Attempt Matcha" },
      dataset: "orders",
    },
    undefined,
    false,
    visitorA,
  );
  expect(
    await host.apps.request(
      published.publicationId,
      "attempt",
      {
        authorityRevision: published.authorityRevision,
        operation: "place",
        dataset: "orders",
        action: "resume",
      },
      undefined,
      false,
      visitorA,
    ),
  ).toEqual({ attempt: null, committedToken: savedAttempt.attempt.token });

  // Upload idempotency, conflict check, strict single-key file read, and referenced-only attachments.
  const pngBytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3]);
  const uploaded = (await host.apps.request(
    published.publicationId,
    "upload",
    {
      authorityRevision: published.authorityRevision,
      idempotencyKey: "up-1",
      name: "receipt.png",
      contentType: "image/png",
      byteLength: pngBytes.byteLength,
      dataset: "orders",
      bytes: pngBytes,
    },
    undefined,
    false,
    visitorA,
  )) as { file: { fileId: string } };
  // Identical retry replays the same fileId; different payload rejects with conflict.
  expect(
    await host.apps.request(
      published.publicationId,
      "upload",
      {
        authorityRevision: published.authorityRevision,
        idempotencyKey: "up-1",
        name: "receipt.png",
        contentType: "image/png",
        byteLength: pngBytes.byteLength,
        dataset: "orders",
        bytes: pngBytes,
      },
      undefined,
      false,
      visitorA,
    ),
  ).toEqual(uploaded);
  await expect(
    host.apps.request(
      published.publicationId,
      "upload",
      {
        authorityRevision: published.authorityRevision,
        idempotencyKey: "up-1",
        name: "other.png",
        contentType: "image/png",
        byteLength: pngBytes.byteLength,
        dataset: "orders",
        bytes: pngBytes,
      },
      undefined,
      false,
      visitorA,
    ),
  ).rejects.toBeInstanceOf(LocalAppConflictError);
  // Unattached upload cannot be read via readBrowserFile (matching relay & local host).
  await expect(
    host.apps.readBrowserFile(
      published.publicationId,
      {
        authorityRevision: published.authorityRevision,
        fileId: uploaded.file.fileId,
        operation: "readReceipt",
        input: { fileId: uploaded.file.fileId, wrap: false },
        dataset: "orders",
      },
      undefined,
      visitorA,
    ),
  ).rejects.toThrow("not available");

  // Visitor A attaches their own uploaded file, after which strict single-key { fileId } read succeeds.
  await host.apps.request(
    published.publicationId,
    "invoke",
    {
      authorityRevision: published.authorityRevision,
      operation: "attachReceipt",
      idempotencyKey: "attach-a-1",
      input: { fileId: uploaded.file.fileId },
      dataset: "orders",
    },
    undefined,
    false,
    visitorA,
  );

  // Visitor B cannot attach Visitor A's uploaded file even after Visitor A attached it.
  await expect(
    host.apps.request(
      published.publicationId,
      "invoke",
      {
        authorityRevision: published.authorityRevision,
        operation: "attachReceipt",
        idempotencyKey: "attach-b-1",
        input: { fileId: uploaded.file.fileId },
        dataset: "orders",
      },
      undefined,
      false,
      visitorB,
    ),
  ).rejects.toThrow(/This file can't be attached\./);

  // Strict single-key { fileId } check matches the real share-link runtime.
  await expect(
    host.apps.readBrowserFile(
      published.publicationId,
      {
        authorityRevision: published.authorityRevision,
        fileId: uploaded.file.fileId,
        operation: "readReceipt",
        input: { fileId: uploaded.file.fileId, wrap: true },
        dataset: "orders",
      },
      undefined,
      visitorA,
    ),
  ).rejects.toThrow("does not grant access");
  expect(
    await host.apps.readBrowserFile(
      published.publicationId,
      {
        authorityRevision: published.authorityRevision,
        fileId: uploaded.file.fileId,
        operation: "readReceipt",
        input: { fileId: uploaded.file.fileId, wrap: false },
        dataset: "orders",
      },
      undefined,
      visitorA,
    ),
  ).toMatchObject({ file: uploaded.file });

  // Zero network trips reached the relay during the entire visitor preview session.
  expect(f.trips).toEqual([]);
  unsub?.();

  // Releasing the preview session discards in-memory mutations.
  host.apps.releaseVisitorPreview("sess-1");
  expect(
    await host.apps.request(
      published.publicationId,
      "query",
      {
        authorityRevision: published.authorityRevision,
        operation: "mine",
        idempotencyKey: "q-a-after-release",
        input: {},
        dataset: "orders",
      },
      undefined,
      false,
      visitorA,
    ),
  ).toMatchObject({ result: [{ item: "Seeded Mug", who: "preview-a" }] });
  expect(f.trips).toEqual([]);

  // And the live synced Collection on the server has zero preview rows.
  expect(
    await host.apps.request(published.publicationId, "query", {
      authorityRevision: published.authorityRevision,
      operation: "allOrders",
      idempotencyKey: "q-live",
      input: {},
      dataset: "orders",
    }),
  ).toMatchObject({ result: [] });
});
