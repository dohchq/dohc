import { createHash, randomBytes, randomUUID } from "node:crypto";
import { createServer as createHttpsServer } from "node:https";
import { mkdir, mkdtemp, readFile, realpath, rename, rm } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getCACertificates, setDefaultCACertificates } from "node:tls";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import * as Y from "yjs";
import { serveFetchHandler, TokenBucketLimiter } from "@dohc/service-http";
import {
  UnauthorizedError,
  type AccountSession,
  type ResolveAccountSession,
  type ResolveActor,
  type StoredAccountSession,
} from "@dohc/workspace-auth/session";
import {
  canvasFolder,
  inkPath,
  KnownCard,
  Layout,
  marker,
  newCanvas,
  print,
} from "@dohc/workspace-contracts/canvas";
import { drawingRevisions, EMPTY_EXCALIDRAW_DOCUMENT } from "@dohc/excalidraw-scene/agent";
import { insertElementRevision } from "@dohc/excalidraw-scene";
import {
  ChatsLiveAdapter,
  DaemonRefusalError,
  VersionedLiveAdapter,
  openEngineYdocProviderSession,
} from "@dohc/workspace-engine-client";
import { documentEditUpdate } from "@dohc/ydoc-projection";
import { setFrontmatterValue } from "@dohc/ydoc-projection/frontmatter-map";

import { readWorkReferences } from "../../../apps/mobile/src/server/workspaceReads";
import { fileWriteOperations } from "../../../apps/mobile/src/server/fileWrites";
import { changeWidget } from "../../../apps/mobile/src/canvas/connected/widget";
import { canvasCreation } from "../../../apps/mobile/src/canvas/connected/create";
import {
  connectedCanvases,
  nextCanvasTitle,
} from "../../../apps/mobile/src/canvas/connected/model";
import { createServerClient } from "../../../apps/mobile/src/server/client";
import {
  createReadCache,
  createWorkspaceData,
} from "../../../apps/mobile/src/server/workspaceData";
import { createNamedLiveProvider } from "@dohc/ydoc-projection/named-live-provider";
import { mintLocalhostCa } from "../../share-web/src/testing/localhostCa";
import { openLiveDaemonWorkspace } from "../../../apps/desktop/e2e/helpers/daemonSeed";
import { requireEngineBinaryOrSkip } from "../../../apps/desktop/src/testing/engineBinary";
import {
  REAL_DAEMON_DEADLINE_MS,
  realDaemonReaderConfig,
} from "../../../apps/desktop/src/testing/realDaemonWorkspaceSessions";
import {
  createBackgroundLiveStart,
  syncedNotePaths,
} from "../../../apps/desktop/src/workspaces/backgroundLiveStart";
import { awaitingTitle } from "../../../apps/desktop/src/workspaces/roomLayout";
import { probeRelayWorkspace } from "../../../apps/desktop/src/workspaces/relayWorkspaceProbe";
import { createRelaySyncEngine } from "../../../apps/desktop/src/workspaces/relaySyncEngine";
import {
  RELAY_FETCH_TIMEOUT_MS,
  relayFetchWithTimeout,
} from "../../../apps/desktop/src/workspaces/sharedChannels";
import { createShowOnPhone } from "../../../apps/desktop/src/workspaces/showOnPhone";
import { installWorkspaceDataKey } from "../../../apps/desktop/src/workspaces/workspaceDataKey";
import { readLocalStateFrom } from "../../../apps/desktop/src/workspaces/workspaceLocalState";
import { createWorkspaceEngineCapture } from "../../../apps/desktop/src/workspaces/workspaceEngineCapture";
import { bootstrapJoinedWorkspace } from "../../../apps/desktop/src/workspaces/workspaceJoinEnrollment";
import {
  AUTOMATION_REPLICA_BEARER_PREFIX,
  authorizeAutomationReplication,
} from "./automationReplicaCredential";
import { DiscussionActivityHub } from "./discussionActivity";
import { createNamedFrameChanges } from "./liveHostChanges";
import { createLiveConnectionAdmission } from "./liveConnectionAdmission";
import { createLiveRooms, LiveRoomBindingEndedError } from "./liveRoom";
import { createLiveTickets } from "./liveTickets";
import { createLiveHostReports } from "./namedLiveHostReports";
import { parseNamedLiveConfig } from "./namedLiveConfig";
import { captureOwnerLiveFrameHost } from "./namedLiveFrameHost";
import { createOwnerLiveRoutes } from "./namedLiveRoutes";
import { createPhonePages, type PhonePages } from "./phonePages";
import { readPageHistory } from "./pageVersionHistory";
import { initializeRelayDeployment, openRelayDeployment } from "./relayDeployment";
import { selfHostLiveProfile } from "./selfHostLiveProfile";
import { selfHostedLiveHostId, startSelfHostedLiveHost } from "./selfHostedLiveHost";
import { createSyncRelayHandler } from "./server";
import { maxRequestBodyBytes, streamsRequestBody } from "./relayRoutes";
import { startServerCopies, type ServerCopies } from "./serverCopies";
import { authorizeServiceHostReplication } from "./serviceHostCredential";
import { createServiceHostReplication } from "./serviceHostReplication";
import { LIVE_ROOM_EDITS } from "./storage/liveRoomEdits";
import type { StorageContext } from "./storage/context";
import { closeTestStorages, tempRoot } from "./testing";
import type { LiveObjectBinding } from "@dohc/live-session-contract/live-object-binding";

const engine = requireEngineBinaryOrSkip();
const SERVICE_HOST_PREFIX = "dohc-service-v1.";
const LINK_KEY = "account-file-writes-e2e-link-key-32bytes";
const EXCHANGE_KEY = "account-file-writes-e2e-exchange-32bytes";
const OWNER = "owner-1";
const WORKSPACE = "workspace-files";

let sharedCaRoot = "";
let sharedCa: Awaited<ReturnType<typeof mintLocalhostCa>>;
let previousRoots: readonly string[];
beforeAll(async () => {
  if (engine.missing) return;
  sharedCaRoot = await realpath(await mkdtemp(join(tmpdir(), "dohc-file-writes-ca-")));
  sharedCa = await mintLocalhostCa(sharedCaRoot);
  previousRoots = getCACertificates("default");
  setDefaultCACertificates([...previousRoots, sharedCa.ca]);
});
afterAll(async () => {
  if (previousRoots) setDefaultCACertificates(previousRoots);
  if (sharedCaRoot) await rm(sharedCaRoot, { recursive: true, force: true });
});

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  for (const close of cleanup.splice(0).reverse()) await close();
  await closeTestStorages();
});

const resolveActor: ResolveActor = (request, workspaceId) => {
  const match = /^Bearer test:([A-Za-z0-9_.:-]+)$/u.exec(
    request.headers.get("authorization") ?? "",
  );
  if (!match) throw new UnauthorizedError();
  return { userId: match[1]!, workspaceId };
};

const resolvePhoneSession: ResolveAccountSession = async (request) => {
  const match = /^Bearer session:([\w-]+):([\w-]+)$/u.exec(
    request.headers.get("authorization") ?? "",
  );
  if (!match) throw new UnauthorizedError();
  return {
    userId: match[1]!,
    sessionId: match[2]!,
    expiresAtMs: Number.MAX_SAFE_INTEGER,
    clientKind: "phone",
  } satisfies AccountSession;
};

async function startRealStack(
  options: {
    pullLimitOverride?: () => number | null;
    maxVisibleSeq?: () => number | null;
    onLogFetch?: () => void;
    saveEveryMs?: number;
    phoneSignedOut?: () => boolean;
  } = {},
) {
  const root = await realpath(await tempRoot("file-writes-e2e"));
  const ca = sharedCa;

  const trustEnv = {
    NODE_EXTRA_CA_CERTS: ca.caPath,
    DOHC_ENGINE_TEST_RELAY_CA_MODE: "1",
    DOHC_ENGINE_TEST_RELAY_CA_FILE: ca.caPath,
    DOHC_E2E_ALLOW_INSECURE_LOOPBACK_RELAY: "0",
    DOHC_RELAY_ALLOW_UNISOLATED_PROJECTION: "1",
    DOHC_ENGINE_READER_CONFIG: realDaemonReaderConfig(),
  };
  for (const [key, value] of Object.entries(trustEnv)) vi.stubEnv(key, value);

  const deploymentConfig = join(root, "deployment.json");
  const dbPath = join(root, "relay", "relay.sqlite");
  const continuityDirectory = join(root, "continuity");
  const liveHostRoot = join(root, "live-host");
  const copiesRoot = join(root, "copies");
  await mkdir(liveHostRoot, { recursive: true });
  await mkdir(copiesRoot, { recursive: true });

  const profile = selfHostLiveProfile();
  initializeRelayDeployment({
    configPath: deploymentConfig,
    relayPath: dbPath,
    continuityDirectory,
  });
  const deployment = openRelayDeployment(deploymentConfig, {
    liveTickets: { ...profile.namedLive.tickets, now: Date.now },
  });
  const storage = deployment.storage as StorageContext;
  cleanup.push(() => storage.close());

  const hostId = selfHostedLiveHostId(deployment.history.namespace);
  expect(
    storage.provisionLiveHostControl({
      mode: "service",
      hostId,
      updatedAtMs: 1,
      guard: storage.captureStanding(),
    }).ok,
  ).toBe(true);

  const key = Buffer.from(LINK_KEY);
  const activity = new DiscussionActivityHub();
  const frameChanges = createNamedFrameChanges(64);
  const sessionExpiry = Date.now() + 3_600_000;
  const storedSessions = new Map<string, StoredAccountSession>([
    ["phone-1", { userId: OWNER, expiresAtMs: sessionExpiry, clientKind: "phone" }],
  ]);
  const accountSessions = {
    read: async (ids: readonly string[]) =>
      new Map(
        ids.flatMap((id): Array<[string, StoredAccountSession]> => {
          const found = storedSessions.get(id);
          return found ? [[id, found]] : [];
        }),
      ),
  };

  const resolvePhoneSessionLocal: ResolveAccountSession = async (request) => {
    if (options.phoneSignedOut?.()) throw new UnauthorizedError();
    const base = await resolvePhoneSession(request);
    return { ...base, expiresAtMs: sessionExpiry };
  };
  let copies: ServerCopies | undefined;
  let selfHost: Awaited<ReturnType<typeof startSelfHostedLiveHost>> | undefined;
  let phonePages: PhonePages | undefined;
  let rooms: ReturnType<typeof createLiveRooms> | undefined;

  let origin = "";
  const relay = createSyncRelayHandler({
    storage,
    discussionActivity: activity,
    resolveActor,
    resolvePhoneCapableAccountSession: resolvePhoneSessionLocal,
    serverCopies: () => copies,
    phonePages: () => phonePages,
    liveHost: () => selfHost,
    liveRooms: () => rooms,
    accountOperationRateLimiter: new TokenBucketLimiter(1000, 1000, 100),
    relayPublicOrigin: "https://127.0.0.1",
  });
  const serviceRepl = createServiceHostReplication({
    activity,
    storage,
    prefix: SERVICE_HOST_PREFIX,
    hostedFeed: true,
    authorize: (credential) =>
      authorizeServiceHostReplication(storage, {
        key,
        namespace: deployment.history.namespace,
        ...credential,
      }),
  });
  const automationRepl = createServiceHostReplication({
    activity,
    storage,
    prefix: AUTOMATION_REPLICA_BEARER_PREFIX,
    authorize: (credential) =>
      authorizeAutomationReplication(storage, {
        key,
        namespace: deployment.history.namespace,
        ...credential,
      }),
  });

  const handleRequest = async (request: Request) => {
    const auth = request.headers.get("authorization") ?? "";
    if (auth.startsWith(`Bearer ${SERVICE_HOST_PREFIX}`)) return serviceRepl(request);
    if (auth.startsWith(`Bearer ${AUTOMATION_REPLICA_BEARER_PREFIX}`))
      return automationRepl(request);
    if (request.method === "GET") {
      const url = new URL(request.url);
      if (/^\/sync\/[^/]+\/log$/u.test(url.pathname) && !url.searchParams.has("hold")) {
        options.onLogFetch?.();
        const limitOverride = options.pullLimitOverride?.();
        if (limitOverride) url.searchParams.set("limit", String(limitOverride));
        const response = await relay(new Request(url, request));
        const cap = options.maxVisibleSeq?.();
        if (cap !== null && cap !== undefined && response.ok) {
          const payload = (await response.json()) as {
            ok: true;
            ops: Array<{ relaySeq: number }>;
            nextCursor: number;
            hasMore: boolean;
            [k: string]: unknown;
          };
          const requestedSince = Number(url.searchParams.get("since") ?? "0") || 0;
          const ops = payload.ops.filter((op) => op.relaySeq <= cap);
          const nextCursor = ops.length > 0 ? ops[ops.length - 1]!.relaySeq : requestedSince;
          const hasMore =
            ops.length < payload.ops.length ? false : payload.hasMore && nextCursor < cap;
          return new Response(JSON.stringify({ ...payload, ops, nextCursor, hasMore }), {
            status: response.status,
            headers: response.headers,
          });
        }
        return response;
      }
    }
    return relay(request);
  };

  const server = createHttpsServer({ key: ca.key, cert: ca.certificate });
  const listener = serveFetchHandler({
    handler: handleRequest,
    streamBody: streamsRequestBody,
    maxBodyBytes: maxRequestBodyBytes,
    oversized: () => new Response(null, { status: 413 }),
    failure: () => new Response(null, { status: 500 }),
  });
  server.on("request", listener.listeners("request")[0] as never);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  origin = `https://127.0.0.1:${port}`;
  cleanup.push(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  const hostErrors: unknown[] = [];
  selfHost = await startSelfHostedLiveHost({
    trustedAccount: (accountId) => ({ accountId, name: "Owner" }),
    storage,
    history: deployment.history,
    frameChanges,
    root: liveHostRoot,
    engineExecutable: engine.require(),
    relayOrigin: origin,
    key,
    reconcileIntervalMs: 100,
    onError: (error) => {
      hostErrors.push(error);
      console.error("[test-selfHost]", error);
    },
  });
  cleanup.push(() => selfHost!.close());

  const captureNative = async (binding: LiveObjectBinding, signal: AbortSignal) => {
    const current = selfHost!.current();
    if (!current) throw new Error("Self-hosted live host is unavailable.");
    return current.captureNative(binding, signal);
  };
  const tickets = createLiveTickets({
    storage,
    audience: origin,
    key,
    hostReports: createLiveHostReports({ storage, captureNative }),
  });
  const namedLiveConfig = parseNamedLiveConfig(profile.namedLive);
  const bounds = namedLiveConfig.host;
  rooms = createLiveRooms({
    storage,
    maxUpdateBytes: Math.min(bounds.maxSubmissionBytes, bounds.maxAppliedUpdateBytes),
    maxNoteBytes: bounds.maxAdmissionBytes,
    maxAppliedBytes: Math.min(bounds.maxSubmissionBytes, bounds.maxAppliedUpdateBytes),
    policy: namedLiveConfig.validation,
    validate: namedLiveConfig.validate,
    saveEveryMs: options.saveEveryMs ?? 100,
    async openSaver(document, signal) {
      const ownerUserId = storage.workspaces.owner(document.workspaceId);
      if (!ownerUserId) throw new Error("Workspace has no owner.");
      const current = storage.resolveCurrentLiveDocumentBinding({
        document,
        actor: { kind: "owner", userId: ownerUserId },
      });
      if (current.kind !== "current")
        throw current.reason === "stale-document"
          ? new LiveRoomBindingEndedError()
          : new Error("Owner binding is not current.");
      return captureOwnerLiveFrameHost({
        authenticatedUserId: ownerUserId,
        storage,
        native: await captureNative(current.binding, signal),
        bounds,
        validate: namedLiveConfig.validate,
      });
    },
  });
  cleanup.push(() => rooms!.close());

  const ownerLive = createOwnerLiveRoutes({
    rooms,
    storage,
    resolveAccountSession: resolvePhoneSessionLocal,
    accountSessions,
    tickets,
    hosts: new Set([`127.0.0.1:${port}`]),
    publicOrigin: origin,
    exchangeKey: EXCHANGE_KEY,
    limits: namedLiveConfig.transport,
    frames: namedLiveConfig.frames,
    bounds,
    validate: namedLiveConfig.validate,
    captureNative,
    admission: createLiveConnectionAdmission(),
  });
  cleanup.push(() => ownerLive.close());
  server.on("upgrade", (req, socket, head) => {
    if (/^\/sync\/workspaces\/[^/]+\/live\/owner(?:\?|$)/u.test(req.url ?? ""))
      void ownerLive.handleUpgrade(req, socket, head).catch(() => socket.destroy());
    else socket.destroy();
  });

  phonePages = createPhonePages({
    storage,
    history: deployment.history,
    host: selfHost,
    supported: () => true,
    tickets,
    sessions: accountSessions,
    nowMs: () => Date.now(),
    editorLimits: profile.editor,
  });

  const startCopies = async (onReconciled?: () => void) => {
    const started = await startServerCopies({
      onReconciled,
      storage,
      root: copiesRoot,
      engineExecutable: engine.require(),
      relayOrigin: origin,
      key,
      namespace: deployment.history.namespace,
    });
    copies = started;
    return started;
  };
  await startCopies();
  cleanup.push(async () => {
    await copies?.close();
  });

  // Claim workspace with replication identity, zero desktop running.
  expect(
    storage.workspaces.claim({ workspaceId: WORKSPACE, ownerUserId: OWNER, createdAtMs: 1 }),
  ).toBe("created");
  storage.claimWorkspaceIdentity({
    workspaceId: WORKSPACE,
    replicationEpoch: "epoch-1",
    streamIdentity: "stream-1",
  });

  const requestOp = (operation: string, args: Record<string, unknown>, userId = OWNER) =>
    fetch(`${origin}/sync/${WORKSPACE}/ops/${operation}`, {
      method: "POST",
      headers: {
        authorization: `Bearer session:${userId}:phone-1`,
        "content-type": "application/json",
      },
      body: JSON.stringify(args),
    });
  const phoneOp = async <T = unknown>(operation: string, args: Record<string, unknown>) => {
    const response = await requestOp(operation, args);
    const text = await response.text();
    expect(response.status, `${operation}: ${text}`).toBe(200);
    return (JSON.parse(text) as { ok: true; result: T }).result;
  };

  const openPhoneLive = async (path: string) => {
    type OpenAnswer =
      | {
          status: "ready";
          objectId: string;
          lineageClaimId: string;
          ticket: string;
          editorLimits: typeof profile.editor;
        }
      | { status: "preparing" }
      | { status: "refused"; reason: string };
    let ready: Extract<OpenAnswer, { status: "ready" }> | undefined;
    await vi.waitFor(
      async () => {
        const answer = await phoneOp<OpenAnswer>("openPage", { path });
        if (answer.status === "refused") throw new Error(`openPage refused: ${answer.reason}`);
        expect(answer.status).toBe("ready");
        if (answer.status === "ready") ready = answer;
      },
      { timeout: REAL_DAEMON_DEADLINE_MS, interval: 100 },
    );
    const wsUrl = `${origin.replace(/^https:/, "wss:")}/sync/workspaces/${WORKSPACE}/live/owner?objectId=${encodeURIComponent(ready!.objectId)}&lineageClaimId=${encodeURIComponent(ready!.lineageClaimId)}`;
    const ws = new WebSocket(wsUrl, ["dohc-live-v1", `dohc-live-ticket.${ready!.ticket}`], {
      headers: { authorization: `Bearer session:${OWNER}:phone-1` },
      ca: ca.ca,
    });
    ws.binaryType = "arraybuffer";
    const earlyFrames: Uint8Array[] = [];
    let route: ReturnType<ReturnType<typeof createNamedLiveProvider>["connect"]> | null = null;
    ws.on("message", (data) => {
      const bytes =
        data instanceof ArrayBuffer
          ? new Uint8Array(data)
          : Buffer.isBuffer(data)
            ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
            : null;
      if (!bytes) return;
      if (route) route.receive(bytes);
      else earlyFrames.push(bytes.slice());
    });
    await new Promise<void>((resolve, reject) => {
      ws.once("open", () => resolve());
      ws.once("error", reject);
    });
    const provider = createNamedLiveProvider(ready!.editorLimits.provider, {
      workspaceId: WORKSPACE,
      objectId: ready!.objectId,
    });
    route = provider.connect({
      send: (bytes) =>
        new Promise<void>((resolve, reject) => {
          ws.send(bytes, (error) => (error ? reject(error) : resolve()));
        }),
      close: () => ws.close(),
    });
    for (const frame of earlyFrames.splice(0)) route.receive(frame);
    const closed = new Promise<void>((resolve) => ws.once("close", () => resolve()));
    await vi.waitFor(() => expect(provider.state().status).toBe("live"), {
      timeout: REAL_DAEMON_DEADLINE_MS,
      interval: 50,
    });
    return {
      ready: ready!,
      provider,
      async editMarkdown(replacement: string) {
        const update = documentEditUpdate(
          Y.encodeStateAsUpdate(provider.doc),
          { replacement },
          { keepBlocks: false },
        );
        if (!(update instanceof Uint8Array))
          throw new Error(`documentEditUpdate failed: ${JSON.stringify(update)}`);
        Y.applyUpdate(provider.doc, update);
        try {
          await vi.waitFor(
            () => {
              const s = provider.state();
              if (s.status === "quarantined" || s.status === "disconnected")
                throw new Error(`provider stopped: ${JSON.stringify(s)}`);
              expect(s.pendingUpdates).toBe(0);
              expect(s.status).toBe("live");
            },
            { timeout: 5_000, interval: 50 },
          );
        } catch (err) {
          console.error(
            "[editMarkdown state]",
            JSON.stringify(provider.state()),
            "rooms/edits:",
            storage.db.prepare(`SELECT COUNT(*) AS c FROM ${LIVE_ROOM_EDITS}`).get(),
          );
          throw err;
        }
      },
      async waitSettled(expectedText: string) {
        await vi.waitFor(
          async () => {
            const pendingEdits = storage.db
              .prepare(
                `SELECT COUNT(*) AS count FROM ${LIVE_ROOM_EDITS} WHERE workspace_id=? AND object_id=?`,
              )
              .get(WORKSPACE, ready!.objectId) as { count: number };
            expect(pendingEdits.count).toBe(0);
            const doc = await phoneOp<{ ok?: boolean; markdown?: string }>("documentRead", {
              path,
            });
            expect(doc.markdown).toContain(expectedText);
            // documentRead answers from the live edits the server accepted. The server's copy
            // has them once they are in the log, which is where a desktop reads them.
            const file = await phoneOp<{ text?: string }>("readText", { path });
            expect(file.text).toContain(expectedText);
          },
          { timeout: REAL_DAEMON_DEADLINE_MS, interval: 100 },
        );
      },
      async disconnect() {
        provider.close();
        await closed;
      },
    };
  };

  const restartCopies = async (onReconciled?: () => void) => {
    await copies?.close();
    copies = undefined;
    await startCopies(onReconciled);
  };

  return {
    root,
    origin,
    storage,
    copies: () => copies!,
    selfHost: () => selfHost!,
    rooms: () => rooms!,
    phoneOp,
    requestOp,
    openPhoneLive,
    restartCopies,
    relayConnection: { baseUrl: origin, token: `test:${OWNER}` },
  };
}

function openPhoneCanvases(stack: Awaited<ReturnType<typeof startRealStack>>) {
  const client = createServerClient({
    origin: stack.origin,
    token: `session:${OWNER}:phone-1`,
    fetch,
    signal: new AbortController().signal,
  });
  const signIn = { origin: stack.origin, userId: OWNER, client, isCurrent: () => true };
  const data = createWorkspaceData({
    workspaceId: WORKSPACE,
    signIn,
    cache: createReadCache(),
  });
  const model = connectedCanvases(data, signIn);
  const stop = model.subscribe(() => {});
  cleanup.push(() => {
    stop();
    data.stop();
  });
  return { data, signIn, model };
}

async function openDesktop(stack: Awaited<ReturnType<typeof startRealStack>>) {
  const desktopRoot = join(stack.root, "desktop");
  await mkdir(desktopRoot, { recursive: true });
  const desktop = await openLiveDaemonWorkspace(
    { workspaceId: WORKSPACE, rootPath: desktopRoot },
    { maxRestarts: 0, allowInsecureLoopbackForTests: false },
  );
  cleanup.push(() => desktop.close());
  // Writers of `.dohc/local` ask the engine's open, as the desktop's do.
  readLocalStateFrom(desktop.sessions);
  const relay = desktop.relay.bind({ ...desktop.workspace, relay: stack.relayConnection });
  const probe = await probeRelayWorkspace({
    workspaceId: WORKSPACE,
    relay: stack.relayConnection,
  });
  await bootstrapJoinedWorkspace({
    workspaceId: WORKSPACE,
    identity: probe.identity,
    transport: relay,
    installDataKey: async (key) => await installWorkspaceDataKey(desktopRoot, key),
  });
  const desktopCapture = createWorkspaceEngineCapture({
    ...desktop.workspace,
    rustEngineSessions: desktop.sessions,
  });
  cleanup.push(() => desktopCapture.stop());
  return { desktop, desktopRoot, relay, desktopCapture };
}

describe.skipIf(engine.missing)(
  "owner file lifecycle E2E with real engine, live host, and desktop",
  () => {
    it(
      "resumes an interrupted phone canvas without adopting an occupied folder or bypassing access",
      async () => {
        let signedOut = false;
        const stack = await startRealStack({ phoneSignedOut: () => signedOut });
        const requestId = randomUUID();
        const args = { requestId, title: "My agent notes" };
        const create = () => stack.requestOp("createCanvas", args);
        expect((await stack.requestOp("createCanvas", args, "other")).status).toBe(404);
        const show = (showOnPhone: boolean) =>
          stack.storage.setShowOnPhone({ workspaceId: WORKSPACE, userId: OWNER, showOnPhone });
        show(false);
        expect((await create()).status).toBe(404);
        show(true);
        const other = randomUUID();
        await stack.phoneOp("uploadFile", {
          path: canvasFolder(other) + "/existing.txt",
          bytesBase64: "eA==",
          requestId: randomUUID(),
        });
        expect(await stack.phoneOp("createCanvas", { ...args, requestId: other })).toMatchObject({
          ok: false,
          refusal: "path-exists",
        });

        let reserved: string | undefined;
        const write = VersionedLiveAdapter.prototype.writeTextFile;
        const interrupted = vi
          .spyOn(VersionedLiveAdapter.prototype, "writeTextFile")
          .mockImplementationOnce(async function (this: VersionedLiveAdapter, input) {
            const result = await write.call(this, input);
            reserved = result.object.id;
            // Hiding the workspace would let the server discard its only copy of
            // the unpublished layout. End the sign-in before Room creation instead.
            signedOut = true;
            return result;
          });
        try {
          expect((await create()).status).toBe(401);
          expect(interrupted).toHaveBeenCalledOnce();
        } finally {
          interrupted.mockRestore();
          signedOut = false;
        }
        // Let startup cleanup finish before the phone can open the copy again.
        const firstPass = Promise.withResolvers<void>();
        await stack.restartCopies(firstPass.resolve);
        await firstPass.promise;
        const { data, signIn, model } = openPhoneCanvases(stack);
        await expect
          .poll(() => model.snapshot().canvases, { timeout: 5000 })
          .toMatchObject([{ id: requestId, status: "unfinished", title: args.title }]);
        const entry = model.snapshot().canvases[0]!;
        if (entry.status !== "unfinished") throw new Error("No canvas to finish");
        expect(
          await canvasCreation(data, signIn, { requestId: entry.id, title: entry.title })(),
        ).toBe("ready");
        const result = await stack.phoneOp("createCanvas", args);
        expect(result).toMatchObject({ ok: true, path: marker(requestId), objectId: reserved });
        expect(await stack.phoneOp("createCanvas", args)).toEqual(result);
        const explicit = { requestId: randomUUID(), title: "a".repeat(62) + "🎨" };
        expect(await canvasCreation(data, signIn, explicit)()).toBe("ready");
        expect(model.snapshot().canvases).toContainEqual(
          expect.objectContaining({
            id: explicit.requestId,
            layout: expect.objectContaining({ title: explicit.title }),
          }),
        );
      },
      2 * REAL_DAEMON_DEADLINE_MS,
    );

    it(
      "creates one phone canvas and Room, survives a lost reply, and opens on desktop",
      async () => {
        const stack = await startRealStack();
        const requestId = randomUUID();
        const args = { requestId, title: "Canvas", autoTitle: "available" as const };
        const path = marker(requestId);
        const create = () =>
          stack.phoneOp<{ ok: true; path: string; objectId: string }>("createCanvas", args);
        const { data, signIn, model } = openPhoneCanvases(stack);
        const openOnPhone = canvasCreation(data, signIn, args);
        expect(await openOnPhone()).toBe("ready");
        expect(model.snapshot().canvases).toMatchObject([
          { id: requestId, status: "ready", layout: { title: args.title } },
        ]);
        const first = await create();
        expect(first).toMatchObject({ ok: true, path });
        await stack.restartCopies();
        expect(await create()).toEqual(first);
        expect(
          await stack.phoneOp("createCanvas", { requestId, title: "Another trip" }),
        ).toMatchObject({ ok: false });
        const { desktop, desktopRoot, relay, desktopCapture } = await openDesktop(stack);
        await relay.pull((apply) => desktopCapture.runRelaySync(apply));
        const layout = Layout.parse(JSON.parse(await readFile(join(desktopRoot, path), "utf8")));
        expect(layout).toMatchObject({
          id: requestId,
          title: args.title,
          cards: [{ reference: "room" }],
        });
        expect(awaitingTitle(layout)).toBe(true);
        const workspaceId = WORKSPACE;
        await desktop.sessions.run(desktop.workspace, async ({ client, workspace }) => {
          const chats = new ChatsLiveAdapter(client, workspace, { workspaceId });
          const rooms = (await chats.listChannels({ workspaceId })).filter(
            (c) => c.folderPath === canvasFolder(requestId),
          );
          expect(rooms).toMatchObject([
            { kind: "channel", type: "chat", name: layout.channelName },
          ]);
          expect(
            await chats.getChannelWireId({ workspaceId, channelId: rooms[0]!.channelId }),
          ).toBe(layout.roomId);
        });
        const writeLayout = async (text: string) => {
          await desktop.sessions.run(desktop.workspace, async ({ client, workspace }) => {
            const files = new VersionedLiveAdapter(client, workspace, { workspaceId });
            await files.writeTextFile({
              workspaceId,
              versionId: "main",
              path,
              text,
              publish: true,
              metadata: { origin: "api" },
            });
          });
          for (let more = true; more;) more = (await relay.push()).hasMore;
        };
        const before = KnownCard.parse(layout.cards[0]);
        const other = {
          ...before,
          id: randomUUID(),
          reference: "future",
          extra: { color: "green" },
        };
        const named = { ...layout, title: "Revised", autoTitle: "generated" as const };
        expect(awaitingTitle(named)).toBe(false);
        await writeLayout(JSON.stringify({ ...named, cards: [before, other] }));
        expect(await create()).toEqual(first);
        await model.refresh();
        expect(model.snapshot().canvases).toMatchObject([
          { id: requestId, status: "ready", layout: { title: "Revised", autoTitle: "generated" } },
        ]);
        const moves = {
          requestId: randomUUID(),
          id: layout.id,
          roomId: layout.roomId!,
          channelName: layout.channelName,
          objectId: first.objectId,
          changes: [{ before, to: { x: 330, y: -240 } }],
        };
        const arrange = (args: Record<string, unknown>) => stack.phoneOp("arrangeCanvas", args);
        const stale = { ok: false, refusal: "stale-object" };
        expect((await stack.requestOp("arrangeCanvas", moves, "other")).status).toBe(404);
        const visible = (showOnPhone: boolean) =>
          stack.storage.setShowOnPhone({ workspaceId, userId: OWNER, showOnPhone });
        visible(false);
        expect((await stack.requestOp("arrangeCanvas", moves)).status).toBe(404);
        visible(true);
        for (const invalid of [
          { roomId: "different" },
          { objectId: "different" },
          { channelName: "different" },
        ])
          expect(await arrange({ ...moves, ...invalid })).toMatchObject(stale);
        const phone = fileWriteOperations(signIn.client, WORKSPACE);
        expect(await phone.arrangeCanvas(moves)).toMatchObject(first);
        await stack.restartCopies();
        expect(await phone.arrangeCanvas(moves)).toMatchObject(first);
        await relay.pull((apply) => desktopCapture.runRelaySync(apply));
        const moved = { ...before, bounds: { ...before.bounds, ...moves.changes[0]!.to } };
        const readDisk = async () =>
          Layout.parse(JSON.parse(await readFile(join(desktopRoot, path), "utf8")));
        expect(await readDisk()).toEqual({ ...named, cards: [moved, other] });
        expect(
          await arrange({ ...moves, requestId: randomUUID(), changes: [{ before, to: null }] }),
        ).toMatchObject(stale);
        const remove = {
          ...moves,
          requestId: randomUUID(),
          changes: [{ before: moved, to: null }],
        };
        expect(await arrange(remove)).toMatchObject(first);
        expect(await arrange(moves)).toMatchObject(stale);
        await relay.pull((apply) => desktopCapture.runRelaySync(apply));
        expect((await readDisk()).cards).toEqual([other]);
        for (const broken of ["{", "{}"]) {
          await writeLayout(broken);
          expect(await create()).toMatchObject({ ok: false, refusal: "path-exists" });
        }
        await writeLayout(JSON.stringify({ ...layout, deleted: true }));
        expect(await create()).toMatchObject({ ok: false });
        expect(await arrange(moves)).toMatchObject(stale);
        expect(await openOnPhone()).toBe("occupied");
        expect(model.snapshot().canvases).toEqual([]);
        expect(nextCanvasTitle(model.snapshot())).toBe("Canvas 2");
      },
      2 * REAL_DAEMON_DEADLINE_MS,
    );

    it(
      "opens a page a computer made again under the name of one it deleted",
      async () => {
        const stack = await startRealStack();
        const path = "notes/again.md";
        const { objectId: first } = await stack.phoneOp<{ objectId: string }>("createPage", {
          path,
          requestId: "first-page",
        });
        const live = await stack.openPhoneLive(path);
        await live.editMarkdown("The first page.\n");
        await live.waitSettled("The first page.");
        const savedAt = () =>
          stack.storage.currentFileBlobSha256({ workspaceId: WORKSPACE, versionId: "main", path });
        const textSha = (text: string) => createHash("sha256").update(text).digest("hex");
        await vi.waitFor(() => expect(savedAt()).toBe(textSha("The first page.\n")), {
          timeout: REAL_DAEMON_DEADLINE_MS,
        });
        await live.disconnect();

        const { desktop, desktopRoot, relay, desktopCapture } = await openDesktop(stack);
        const pull = () => relay.pull((apply) => desktopCapture.runRelaySync(apply));
        const push = async () => {
          for (let more = true; more;) more = (await relay.push()).hasMore;
        };
        const onDesktop = <T>(work: (files: VersionedLiveAdapter) => Promise<T>) =>
          desktop.sessions.run(desktop.workspace, async ({ client, workspace: handle }) =>
            work(new VersionedLiveAdapter(client, handle, { workspaceId: WORKSPACE })),
          );
        const file = {
          workspaceId: WORKSPACE,
          versionId: "main",
          path,
          metadata: { origin: "api" as const },
        };
        await pull();
        await onDesktop((files) => files.deleteTextFile(file));
        await rm(join(desktopRoot, path), { force: true });
        await push();
        const { object } = await onDesktop((files) =>
          files.writeTextFile({ ...file, text: "The second page.\n", publish: true }),
        );
        expect(object.id).not.toBe(first);
        await push();
        expect(savedAt()).toBe(textSha("The second page.\n"));

        const again = await stack.openPhoneLive(path);
        await again.editMarkdown("The second page, edited.\n");
        await again.waitSettled("The second page, edited.");
        await again.disconnect();
        const { text } = await stack.phoneOp<{ text: string }>("readText", { path });
        expect(text).toContain("The second page.");
        expect(text).toContain("The second page, edited.");
        expect(text).not.toContain("The first page.");
        expect(
          stack.storage.objectIdAtPathInVersion({
            workspaceId: WORKSPACE,
            versionId: "main",
            path,
          }),
        ).toBe(object.id);
        expect(stack.storage.readServiceHostEnrollmentByObjectId(WORKSPACE, first)).toBeNull();
      },
      4 * REAL_DAEMON_DEADLINE_MS,
    );

    it(
      "matches the Room of a desktop canvas for a phone canvas move and respects desktop undo",
      async () => {
        const stack = await startRealStack();
        const { desktop, desktopRoot, relay, desktopCapture } = await openDesktop(stack);
        const pull = () => relay.pull((apply) => desktopCapture.runRelaySync(apply));
        const push = async () => {
          for (let more = true; more;) more = (await relay.push()).hasMore;
        };
        await pull();
        const workspaceId = WORKSPACE;
        const layout = newCanvas("Route", randomUUID());
        const { id, channelName } = layout;
        const path = marker(id);
        const folderPath = canvasFolder(id);
        const before = KnownCard.parse({
          id: randomUUID(),
          reference: "room",
          z: 1,
          bounds: { x: 0, y: 0, width: 434, height: 610 },
        });
        layout.cards.push(before);
        const target = {
          workspaceId,
          versionId: "main",
          path,
          metadata: { origin: "api" as const },
          publish: true,
        };
        const { objectId, roomId } = await desktop.sessions.run(
          desktop.workspace,
          async ({ client, workspace }) => {
            const files = new VersionedLiveAdapter(client, workspace, { workspaceId });
            await files.ensureMainVersion({ workspaceId });
            const chats = new ChatsLiveAdapter(client, workspace, { workspaceId });
            const first = await files.writeTextFile({
              ...target,
              text: print(layout),
              createOnly: true,
            });
            const room = await chats.createChannel({
              workspaceId,
              name: channelName,
              folderPath,
              type: "chat",
            });
            const roomId =
              (await chats.getChannelWireId({ workspaceId, channelId: room.channelId })) ??
              room.channelId;
            await files.writeTextFile({
              ...target,
              text: print({ ...layout, roomId }),
              expectedSha256: first.snapshot.sha256,
            });
            await chats.createChannel({ workspaceId, name: folderPath, folderPath, type: "chat" });
            return { objectId: first.object.id, roomId };
          },
        );
        await push();
        const to = { x: 134, y: -89 };
        const move = {
          requestId: randomUUID(),
          id,
          objectId,
          roomId,
          channelName,
          changes: [{ before, to }],
        };
        const arrange = () => stack.phoneOp("arrangeCanvas", move);
        expect(await arrange()).toMatchObject({ ok: true, objectId, path });
        await pull();
        const saved = Layout.parse(JSON.parse(await readFile(join(desktopRoot, path), "utf8")));
        expect(saved).toEqual({
          ...layout,
          roomId,
          cards: [{ ...before, bounds: { ...before.bounds, ...to } }],
        });
        const restored = { ...layout, roomId, title: "Renamed after undo" };
        await desktop.sessions.run(desktop.workspace, async ({ client, workspace }) => {
          const files = new VersionedLiveAdapter(client, workspace, { workspaceId });
          await files.writeTextFile({ ...target, text: print(restored) });
        });
        await push();
        expect(await arrange()).toMatchObject({ ok: false, refusal: "stale-object" });
        expect(await stack.phoneOp("readText", { path })).toMatchObject({
          ok: true,
          text: print(restored),
        });
      },
      2 * REAL_DAEMON_DEADLINE_MS,
    );

    it.each([false, true])(
      "adds phone canvas strokes alongside a desktop suggestion (offline desktop: %s)",
      async (offline) => {
        const stack = await startRealStack();
        const workspaceId = WORKSPACE;
        const { signIn } = openPhoneCanvases(stack);
        const phone = fileWriteOperations(signIn.client, workspaceId);
        const id = randomUUID();
        const folder = canvasFolder(id);
        const path = inkPath(folder);
        const canvas = await phone.createCanvas({ requestId: id, title: "Route" });
        if (!canvas.ok) throw Error("Missing canvas");
        const layout = Layout.parse(
          JSON.parse(
            (await stack.phoneOp<{ text: string }>("readText", { path: canvas.path })).text,
          ),
        );
        const stroke = () => ({
          id: randomUUID(),
          points: [
            { x: -5, y: 18 },
            { x: 12, y: 5 },
            { x: 45, y: 23 },
          ],
        });
        const first = {
          requestId: randomUUID(),
          id,
          objectId: canvas.objectId,
          channelName: layout.channelName,
          roomId: layout.roomId!,
          drawingId: null,
          strokes: [stroke()],
        };
        const stale = { ok: false, refusal: "stale-object" };
        expect((await stack.requestOp("drawCanvas", first, "other")).status).toBe(404);
        expect(await phone.drawCanvas({ ...first, roomId: "different" })).toMatchObject(stale);
        expect(await phone.drawCanvas({ ...first, objectId: "different" })).toMatchObject(stale);
        expect(
          (await stack.requestOp("createSketch", { path, requestId: randomUUID() })).status,
        ).toBe(400);
        const saved = await phone.drawCanvas(first);
        expect(saved).toMatchObject({ ok: true, path });
        if (!saved.ok) throw Error("Missing drawing");
        const objectId = saved.objectId;
        await stack.restartCopies();
        expect(await phone.drawCanvas(first)).toEqual(saved);
        expect(await phone.drawCanvas({ ...first, requestId: randomUUID() })).toMatchObject(stale);
        const other = {
          ...first,
          drawingId: objectId,
          requestId: randomUUID(),
          strokes: [stroke()],
        };
        expect(
          (
            await stack.requestOp("saveSketch", {
              path,
              objectId,
              requestId: randomUUID(),
              elements: [],
            })
          ).status,
        ).toBe(400);
        expect(
          (
            await stack.requestOp("deleteFile", {
              path,
              expectedObjectId: objectId,
              requestId: randomUUID(),
            })
          ).status,
        ).toBe(400);
        const { desktop, desktopRoot, relay, desktopCapture } = await openDesktop(stack);
        const pull = () => relay.pull((apply) => desktopCapture.runRelaySync(apply));
        const push = async () => {
          for (let more = true; more;) more = (await relay.push()).hasMore;
        };
        await pull();
        const read = async () => JSON.parse(await readFile(join(desktopRoot, path), "utf8"));
        expect((await read()).elements).toMatchObject([
          {
            id: first.strokes[0]!.id,
            type: "line",
            x: -5,
            y: 18,
            points: [
              [0, 0],
              [17, -13],
              [50, 5],
            ],
            customData: { dohc: { folder, version: 1 } },
          },
        ]);
        const suggestion = {
          ...drawingRevisions(
            [],
            {
              add: [
                {
                  type: "arrow",
                  x: 0,
                  y: 0,
                  points: [
                    [0, 0],
                    [40, 40],
                  ],
                },
              ],
            },
            Date.now(),
          )[0]!,
          customData: {
            dohc: {
              version: 1,
              folder,
              suggestion: "Try here",
              end: { id: layout.cards[0]!.id, u: 1, v: 0.5 },
            },
          },
        };
        await desktop.sessions.run(desktop.workspace, async ({ workspace }) => {
          const session = await openEngineYdocProviderSession({
            transport: desktop.nativeClient(),
            workspace,
            versionId: "main",
            path,
            expectedObjectId: objectId,
            contentKind: "scene",
            seedAbsentLineage: false,
            onRemoteUpdate: () => undefined,
          });
          try {
            const before = Y.encodeStateVector(session.doc);
            insertElementRevision(session.doc, suggestion);
            await session.applyLocalUpdate(Y.encodeStateAsUpdate(session.doc, before), {
              idempotencyKey: randomUUID(),
              attribution: { actorKind: "human" },
              armSettle: false,
            });
            await session.settleNow({ summary: "Desktop arrow" });
          } finally {
            await session.close({ settle: false });
          }
        });
        if (!offline) await push();
        expect(await phone.drawCanvas(other)).toEqual(saved);
        if (offline) await push();
        await pull();
        const third = { ...other, requestId: randomUUID(), strokes: [stroke()] };
        if (offline) {
          const merged = await stack.phoneOp<{ elements: { id: string }[]; readOnly?: boolean }>(
            "readSketch",
            { path },
          );
          expect(merged.elements.map((e) => e.id).sort()).toEqual(
            [suggestion.id, first.strokes[0]!.id, other.strokes[0]!.id].sort(),
          );
          expect(await phone.drawCanvas(third)).toMatchObject(merged.readOnly ? stale : saved);
          return;
        }
        expect(await phone.drawCanvas(third)).toEqual(saved);
        await pull();
        const disk = await read();
        expect(disk.elements).toHaveLength(4);
        expect(disk.elements).toContainEqual(
          expect.objectContaining({ id: suggestion.id, customData: suggestion.customData }),
        );
        expect(disk.elements.map((e: { id: string }) => e.id)).toEqual(
          expect.arrayContaining([first, other, third].map((e) => e.strokes[0]!.id)),
        );
        const target = {
          workspaceId,
          versionId: "main",
          path,
          metadata: { origin: "api" as const },
          publish: true,
        };
        await desktop.sessions.run(desktop.workspace, async ({ client, workspace }) => {
          const files = new VersionedLiveAdapter(client, workspace, { workspaceId });
          await files.deleteTextFile({ ...target, expectedObjectId: objectId });
          await rm(join(desktopRoot, path), { force: true });
        });
        await push();
        expect(await phone.drawCanvas(first)).toMatchObject(stale);
        expect(await phone.drawCanvas(other)).toMatchObject(stale);
        await desktop.sessions.run(desktop.workspace, async ({ client, workspace }) => {
          const files = new VersionedLiveAdapter(client, workspace, { workspaceId });
          await files.writeTextFile({
            ...target,
            createOnly: true,
            text: EMPTY_EXCALIDRAW_DOCUMENT,
          });
        });
        await push();
        expect(await phone.drawCanvas(first)).toMatchObject(stale);
        expect(await phone.drawCanvas(third)).toMatchObject(stale);
        expect(await stack.phoneOp("readSketch", { path })).toMatchObject({
          ok: true,
          elements: [],
        });
      },
      2 * REAL_DAEMON_DEADLINE_MS,
    );

    it(
      "adds a page and web widgets to a phone canvas and resolves the same work on desktop",
      async () => {
        const stack = await startRealStack();
        const id = randomUUID();
        const workspaceId = WORKSPACE;
        const client = createServerClient({
          origin: stack.origin,
          token: `session:${OWNER}:phone-1`,
          fetch,
          signal: new AbortController().signal,
        });
        const phone = fileWriteOperations(client, workspaceId);
        const canvas = await phone.createCanvas({ requestId: id, title: "Route" });
        const page = await phone.createPage({ requestId: randomUUID(), path: "Packing.md" });
        if (!canvas.ok || !page.ok) throw Error("Expected a canvas and a page.");
        const read = async () =>
          Layout.parse(
            JSON.parse(
              (await stack.phoneOp<{ text: string }>("readText", { path: canvas.path })).text,
            ),
          );
        const layout = await read();
        const edit = {
          id,
          requestId: randomUUID(),
          objectId: canvas.objectId,
          channelName: layout.channelName,
          roomId: layout.roomId!,
          changes: [],
        };
        const bounds = { x: 300, y: 100, width: 336, height: 244 };
        const source = { kind: "file", path: page.path, objectId: page.objectId } as const;
        const file = { id: randomUUID(), bounds, source };
        const web = {
          id: randomUUID(),
          bounds: { ...bounds, y: 400 },
          source: { kind: "browser", url: "https://example.com/map?q=Lisbon" },
        } as const;
        const room = { id: randomUUID(), bounds, source: { kind: "room" } } as const;
        const add = { ...edit, additions: [file, web, { ...web, id: randomUUID() }, room] };
        expect(await phone.arrangeCanvas(add)).toMatchObject(canvas);
        await stack.restartCopies();
        expect(await phone.arrangeCanvas(add)).toMatchObject(canvas);
        const saved = await read();
        expect(saved.cards).toMatchObject([
          { reference: "room" },
          { id: file.id, bounds, z: 2 },
          { id: web.id, browser: { url: web.source.url }, z: 3 },
          { reference: "browser", z: 4 },
        ]);
        const reference = saved.cards[1]!.reference;
        const resolve = async () =>
          (
            await readWorkReferences(
              client,
              workspaceId,
              [reference],
              new AbortController().signal,
              "canvas",
            )
          ).references;
        // The phone saved this page, so its latest change is the reader's own.
        const placed = await resolve();
        expect(placed).toEqual({
          [reference]: {
            ...source,
            currentChange: { id: expect.any(String), by: { kind: "you" } },
          },
        });
        const at = placed[reference];
        const created = at?.kind === "file" ? at.currentChange?.id : undefined;
        const { desktop, desktopRoot, relay, desktopCapture } = await openDesktop(stack);
        await relay.pull((apply) => desktopCapture.runRelaySync(apply));
        expect(JSON.parse(await readFile(join(desktopRoot, canvas.path), "utf8"))).toEqual(saved);
        await desktop.sessions.run(desktop.workspace, async ({ client, workspace }) => {
          const files = new VersionedLiveAdapter(client, workspace, { workspaceId });
          expect(await files.resolveWorkReference({ workspaceId, reference })).toMatchObject({
            status: "found",
            state: "live",
            path: page.path,
            target: { kind: "file", objectId: page.objectId, versionId: "main" },
          });
        });
        const writeOnDesktop = async (cards: Layout["cards"]) => {
          await relay.pull((apply) => desktopCapture.runRelaySync(apply));
          await desktop.sessions.run(desktop.workspace, async ({ client, workspace }) => {
            const files = new VersionedLiveAdapter(client, workspace, { workspaceId });
            await files.writeTextFile({
              workspaceId,
              versionId: "main",
              path: canvas.path,
              text: print({ ...saved, cards }),
              publish: true,
              metadata: { origin: "api" },
            });
          });
          for (let more = true; more;) more = (await relay.push()).hasMore;
        };
        // A second desktop can publish a reference that sorts before the one on the canvas.
        stack.storage.appendLogBatch({
          workspaceId,
          originId: "other-desktop",
          ops: [],
          workReferences: {
            userId: OWNER,
            references: [
              {
                reference: "-".repeat(43),
                createdAtMs: 1,
                target: { kind: "file", versionId: "main", objectId: page.objectId },
              },
            ],
          },
        });
        expect(await phone.arrangeCanvas(add)).toMatchObject(canvas);
        const earlier = KnownCard.parse({
          ...saved.cards[1],
          id: randomUUID(),
          reference: "-".repeat(43),
          z: 5,
        });
        await writeOnDesktop([...saved.cards, earlier]);
        expect(
          await phone.arrangeCanvas({
            ...edit,
            requestId: randomUUID(),
            changes: [{ before: earlier, to: null }],
            additions: [{ ...file, id: randomUUID() }],
          }),
        ).toMatchObject(canvas);
        expect((await read()).cards).toEqual(saved.cards);
        expect(
          await phone.arrangeCanvas({
            ...edit,
            requestId: randomUUID(),
            additions: [{ ...file, id: randomUUID() }],
          }),
        ).toMatchObject(canvas);
        expect((await read()).cards).toHaveLength(4);
        const stale = { ok: false, refusal: "stale-object" };
        for (const invalid of [
          { ...source, objectId: canvas.objectId },
          { ...source, path: canvas.path, objectId: canvas.objectId },
          { kind: "app", appRoot: "Travel", publicationId: "unknown", authorityRevision: 1 },
          { kind: "table", datasetId: "unknown", tableId: "unknown" },
        ]) {
          expect(
            await stack.phoneOp("arrangeCanvas", {
              ...edit,
              requestId: randomUUID(),
              additions: [
                { ...web, id: randomUUID() },
                { id: randomUUID(), bounds, source: invalid },
              ],
            }),
          ).toMatchObject(stale);
        }
        expect(
          await phone.renameFile({
            requestId: randomUUID(),
            fromPath: page.path,
            toPath: "New.md",
            expectedObjectId: page.objectId,
          }),
        ).toMatchObject({ ok: true });
        // A rename is a newer change, and the phone made this one too.
        expect(await resolve()).toEqual({
          [reference]: {
            ...source,
            path: "New.md",
            currentChange: { id: expect.not.stringMatching(created!), by: { kind: "you" } },
          },
        });
        expect(
          await phone.arrangeCanvas({
            ...edit,
            requestId: randomUUID(),
            additions: [{ ...file, id: randomUUID() }],
          }),
        ).toMatchObject(stale);
        expect(await read()).toEqual(saved);
        const duplicate = { ...edit, requestId: randomUUID(), additions: [room] };
        expect(await phone.arrangeCanvas(duplicate)).toEqual(canvas);
        expect(await phone.arrangeCanvas(duplicate)).toEqual(canvas);
        expect(
          await phone.arrangeCanvas({ ...duplicate, additions: [{ ...room, id: randomUUID() }] }),
        ).toMatchObject(stale);
        await writeOnDesktop(saved.cards.slice(1));
        await stack.restartCopies();
        expect(await phone.arrangeCanvas(duplicate)).toMatchObject(stale);
        expect((await read()).cards).toEqual(saved.cards.slice(1));
        const single = {
          ...edit,
          requestId: randomUUID(),
          additions: [{ ...web, id: randomUUID() }],
        };
        const { data, signIn, model } = openPhoneCanvases(stack);
        await expect
          .poll(() => model.snapshot().canvases.find((c) => c.id === id)?.status)
          .toBe("ready");
        const inserted = await changeWidget(data, signIn, single);
        const before = KnownCard.parse((await read()).cards.at(-1));
        expect(inserted).toEqual({ status: "added", original: before });
        expect(await phone.arrangeCanvas(single)).toEqual(canvas);
        const undo = { ...edit, requestId: randomUUID(), changes: [{ before, to: null }] };
        const moved = { ...before, bounds: { ...before.bounds, y: 700 } };
        await writeOnDesktop([...saved.cards.slice(1), moved]);
        expect(await changeWidget(data, signIn, undo)).toEqual({ status: "refused" });
        expect((await read()).cards.at(-1)).toEqual(moved);
        const others = saved.cards.slice(1).map((c) => ({ ...c, bounds: { ...c.bounds, x: 90 } }));
        await writeOnDesktop([...others, before]);
        const remove = { ...undo, requestId: randomUUID() };
        expect(await changeWidget(data, signIn, remove)).toEqual({ status: "removed" });
        expect(await phone.arrangeCanvas(remove)).toEqual(canvas);
        expect((await read()).cards).toEqual(others);
      },
      2 * REAL_DAEMON_DEADLINE_MS,
    );

    it(
      "keeps both edits when an offline desktop races a phone canvas move",
      async () => {
        const stack = await startRealStack();
        const id = randomUUID();
        const { objectId, path } = await stack.phoneOp<{ objectId: string; path: string }>(
          "createCanvas",
          { requestId: id, title: "Route" },
        );
        const { desktop, desktopRoot, relay, desktopCapture } = await openDesktop(stack);
        const pull = () => relay.pull((apply) => desktopCapture.runRelaySync(apply));
        await pull();
        const layout = Layout.parse(JSON.parse(await readFile(join(desktopRoot, path), "utf8")));
        const before = KnownCard.parse(layout.cards[0]);
        const workspaceId = WORKSPACE;
        await desktop.sessions.run(desktop.workspace, async ({ client, workspace }) => {
          const files = new VersionedLiveAdapter(client, workspace, { workspaceId });
          await files.writeTextFile({
            workspaceId,
            versionId: "main",
            path,
            publish: true,
            metadata: { origin: "api" },
            text: JSON.stringify({ ...layout, title: "Offline" }),
          });
        });
        const move = {
          id,
          requestId: randomUUID(),
          roomId: layout.roomId,
          channelName: layout.channelName,
          objectId,
          changes: [{ before, to: { x: 445, y: 222 } }],
        };
        expect(await stack.phoneOp("arrangeCanvas", move)).toMatchObject({ ok: true, objectId });
        for (let more = true; more;) more = (await relay.push()).hasMore;
        await pull();
        const conflicts = await desktop.sessions.run(desktop.workspace, ({ client, workspace }) =>
          new VersionedLiveAdapter(client, workspace, { workspaceId }).listTextConflicts({
            workspaceId,
            status: "open",
          }),
        );
        expect(conflicts.conflicts).toMatchObject([{ path }]);
        const conflict = conflicts.conflicts[0]!;
        const sides = [conflict.current, conflict.incoming].map((side) =>
          Layout.parse(JSON.parse(side.snapshot!.text!)),
        );
        expect(sides).toContainEqual({ ...layout, title: "Offline" });
        expect(sides).toContainEqual({
          ...layout,
          cards: [{ ...before, bounds: { ...before.bounds, x: 445, y: 222 } }],
        });
        expect(await stack.phoneOp("arrangeCanvas", move)).toMatchObject({
          ok: false,
          refusal: "stale-object",
        });
      },
      2 * REAL_DAEMON_DEADLINE_MS,
    );

    it(
      "Proof 1 (Ice 4A): creates a page on the phone with zero desktop online, edits it live immediately, and desktop adopts cleanly in both arrival orders",
      async () => {
        let pullLimit: number | null = null;
        let maxVisibleSeq: number | null = null;
        let logFetches = 0;
        const stack = await startRealStack({
          pullLimitOverride: () => pullLimit,
          maxVisibleSeq: () => maxVisibleSeq,
          onLogFetch: () => {
            logFetches += 1;
          },
        });

        // 1. Phone creates page with ZERO desktop online.
        const created = await stack.phoneOp<{ ok: true; path: string; objectId: string }>(
          "createPage",
          {
            path: "notes/from-phone.md",
            requestId: "proof1-create",
          },
        );
        expect(created).toMatchObject({ ok: true, path: "notes/from-phone.md" });
        expect(
          stack.storage.mainLiveLineageExists({
            workspaceId: WORKSPACE,
            objectId: created.objectId,
          }),
        ).toBe(true);

        // 2. Phone opens the brand-new page live IMMEDIATELY and edits it with zero desktop online.
        const live = await stack.openPhoneLive("notes/from-phone.md");
        await live.editMarkdown("Hello from phone live");
        await live.waitSettled("Hello from phone live");
        await live.disconnect();

        // 3A. Arrival Order A: Desktop A pulls 1 op per page (file moment materializes BEFORE ydoc lineage),
        //     with PR #4833's backgroundLiveStart active on each pull page.
        const rootA = join(stack.root, "desktop-a");
        await mkdir(rootA, { recursive: true });
        const desktopA = await openLiveDaemonWorkspace(
          { workspaceId: WORKSPACE, rootPath: rootA },
          { maxRestarts: 0, allowInsecureLoopbackForTests: false },
        );
        cleanup.push(() => desktopA.close());
        const captureA = createWorkspaceEngineCapture({
          ...desktopA.workspace,
          rustEngineSessions: desktopA.sessions,
        });
        cleanup.push(() => captureA.stop());
        const relayA = desktopA.relay.bind({ ...desktopA.workspace, relay: stack.relayConnection });
        const probeA = await probeRelayWorkspace({
          workspaceId: WORKSPACE,
          relay: stack.relayConnection,
        });
        await bootstrapJoinedWorkspace({
          workspaceId: WORKSPACE,
          identity: probeA.identity,
          transport: relayA,
          installDataKey: async (key) => await installWorkspaceDataKey(rootA, key),
        });

        const showOnPhone = createShowOnPhone({
          session: async () => ({
            generation: 1,
            relay: {
              ...stack.relayConnection,
              fetch: relayFetchWithTimeout(RELAY_FETCH_TIMEOUT_MS),
            },
            unauthorized: async () => undefined,
          }),
          onError: (_msg, err) => {
            throw err;
          },
        });
        const phoneErrors: unknown[] = [];
        let liveNotesCalls = 0;
        let localLiveStarts = 0;
        let syncA!: ReturnType<typeof createRelaySyncEngine>;
        const backgroundLiveStart = createBackgroundLiveStart({
          eligible: () => true,
          noteIdentity: async (targetWorkspaceId, path) =>
            await desktopA.sessions.run(
              desktopA.workspace,
              async ({ client, workspace: handle }) => {
                const resolved = await new VersionedLiveAdapter(client, handle, {
                  workspaceId: targetWorkspaceId,
                }).resolveFiles({ workspaceId: targetWorkspaceId, targets: [{ path }] });
                const file = resolved.results[0];
                return resolved.versionId === "main" && file?.status === "found"
                  ? { versionId: resolved.versionId, objectId: file.objectId }
                  : null;
              },
            ),
          showsOnPhone: async () => true,
          catchUp: async (_ws, signal) => {
            await syncA.catchUp({ signal });
            return !signal.aborted && syncA.snapshot().syncFailure === null;
          },
          relayLiveNotes: async (targetWorkspaceId, signal) => {
            liveNotesCalls += 1;
            return await showOnPhone.liveNotes(targetWorkspaceId, signal);
          },
          noteBytes: async (_ws, path) =>
            (await readFile(join(rootA, path)).catch(() => null))?.byteLength ?? null,
          isLossyNote: async () => false,
          writtenOnlyByThisAccount: async () => false,
          start: async (_ws, path) => {
            localLiveStarts += 1;
            const session = await captureA.openYDocSession({
              path,
              contentKind: "richdoc",
              onRemoteUpdate: () => undefined,
            });
            await session.close();
          },
          onError: (_msg, error) => phoneErrors.push(error),
          quietMs: 25,
          gapMs: 25,
          maxWaitMs: 250,
        });
        cleanup.push(() => backgroundLiveStart.stop());

        // Cap Desktop A's initial pull at the file-creation moment so notes/from-phone.md materializes
        // and PR #4833 backgroundLiveStart runs BEFORE the ydoc lineage ops arrive (Arrival Order A).
        const logPage = stack.storage.fetchLogPage({
          workspaceId: WORKSPACE,
          sinceRelaySeq: 0,
          limit: 50,
        });
        const createOp = logPage.rows.find((row) => row.opKind === "moment.append");
        expect(createOp).toBeDefined();
        maxVisibleSeq = createOp!.relaySeq;
        pullLimit = 1;
        syncA = createRelaySyncEngine({
          rootDir: rootA,
          operations: relayA,
          capture: captureA,
          onChange: () => undefined,
          debounceMs: 25,
          pagePulled: (paths) => {
            const notes = syncedNotePaths(paths);
            if (notes.length > 0) backgroundLiveStart.pulled(WORKSPACE, notes);
          },
          afterSuccessfulPull: async () => {
            backgroundLiveStart.retry(WORKSPACE);
          },
        });
        cleanup.push(() => syncA.stop());
        await syncA.start();

        // Verify file materialized and backgroundLiveStart checked /live-notes WITHOUT seeding a competing lineage.
        await vi.waitFor(
          async () => {
            await readFile(join(rootA, "notes/from-phone.md"), "utf8");
            expect(liveNotesCalls).toBeGreaterThanOrEqual(1);
          },
          { timeout: REAL_DAEMON_DEADLINE_MS, interval: 50 },
        );
        expect(localLiveStarts).toBe(0);

        // Now release the remaining lineage + live edit ops 1 per page.
        maxVisibleSeq = null;
        await syncA.catchUp({ signal: new AbortController().signal });
        await vi.waitFor(
          async () => {
            const text = await readFile(join(rootA, "notes/from-phone.md"), "utf8").catch(() => "");
            expect(text).toContain("Hello from phone live");
          },
          { timeout: REAL_DAEMON_DEADLINE_MS, interval: 100 },
        );
        expect(logFetches).toBeGreaterThanOrEqual(3);
        expect(localLiveStarts).toBe(0);
        expect(phoneErrors).toEqual([]);
        const sessionA = await captureA.openYDocSession({
          path: "notes/from-phone.md",
          contentKind: "richdoc",
          onRemoteUpdate: () => undefined,
        });
        expect(sessionA.lineageAtOpen).toBe("existing");
        await sessionA.close();
        const conflictsA = await desktopA.sessions.run(
          desktopA.workspace,
          async ({ client, workspace: handle }) =>
            new VersionedLiveAdapter(client, handle, { workspaceId: WORKSPACE }).listTextConflicts({
              workspaceId: WORKSPACE,
            }),
        );
        expect(conflictsA.conflicts).toEqual([]);

        // 3B. Arrival Order B: Desktop B pulls all ops together (lineage + file + live edits in one batch)
        //     and opens live note directly without conflict or quarantine.
        pullLimit = null;
        const rootB = join(stack.root, "desktop-b");
        await mkdir(rootB, { recursive: true });
        const desktopB = await openLiveDaemonWorkspace(
          { workspaceId: WORKSPACE, rootPath: rootB },
          { maxRestarts: 0, allowInsecureLoopbackForTests: false },
        );
        cleanup.push(() => desktopB.close());
        const captureB = createWorkspaceEngineCapture({
          ...desktopB.workspace,
          rustEngineSessions: desktopB.sessions,
        });
        cleanup.push(() => captureB.stop());
        const relayB = desktopB.relay.bind({ ...desktopB.workspace, relay: stack.relayConnection });
        const probeB = await probeRelayWorkspace({
          workspaceId: WORKSPACE,
          relay: stack.relayConnection,
        });
        await bootstrapJoinedWorkspace({
          workspaceId: WORKSPACE,
          identity: probeB.identity,
          transport: relayB,
          installDataKey: async (key) => await installWorkspaceDataKey(rootB, key),
        });
        await relayB.pull((apply) => captureB.runRelaySync(apply));
        expect(await readFile(join(rootB, "notes/from-phone.md"), "utf8")).toContain(
          "Hello from phone live",
        );
        const sessionB = await captureB.openYDocSession({
          path: "notes/from-phone.md",
          contentKind: "richdoc",
          onRemoteUpdate: () => undefined,
        });
        expect(sessionB.lineageAtOpen).toBe("existing");
        await sessionB.close();
        const conflictsB = await desktopB.sessions.run(
          desktopB.workspace,
          async ({ client, workspace: handle }) =>
            new VersionedLiveAdapter(client, handle, { workspaceId: WORKSPACE }).listTextConflicts({
              workspaceId: WORKSPACE,
            }),
        );
        expect(conflictsB.conflicts).toEqual([]);
      },
      4 * REAL_DAEMON_DEADLINE_MS,
    );

    it(
      "lists deleted pages newest first and restores each from what the server knows, with the computer off",
      async () => {
        let signedOut = false;
        const stack = await startRealStack({ phoneSignedOut: () => signedOut });
        const { desktop, desktopRoot, relay, desktopCapture } = await openDesktop(stack);
        type Row = {
          path: string;
          objectId: string;
          deleteMomentId: string;
          deletedAtMs: number;
          blocked?: string;
        };
        const deleted = async () =>
          (
            await stack.phoneOp<{ ok: true; files: Row[]; nextBefore: number | null }>(
              "deletedFiles",
              {},
            )
          ).files;
        const push = async () => {
          for (let more = true; more;) more = (await relay.push()).hasMore;
        };
        const pull = () => relay.pull((apply) => desktopCapture.runRelaySync(apply));
        const onDesktop = <T>(work: (files: VersionedLiveAdapter) => Promise<T>) =>
          desktop.sessions.run(desktop.workspace, async ({ client, workspace: handle }) =>
            work(new VersionedLiveAdapter(client, handle, { workspaceId: WORKSPACE })),
          );
        const write = (path: string, text: string) =>
          onDesktop(async (files) => {
            const written = await files.writeTextFile({
              workspaceId: WORKSPACE,
              versionId: "main",
              path,
              text,
              publish: true,
              metadata: { origin: "api" },
            });
            return written.object.id;
          });
        // Off the disk too, as an app delete leaves it: a file still there is captured as a new page.
        const remove = async (path: string) => {
          await rm(join(desktopRoot, path), { force: true });
          await onDesktop((files) =>
            files.deleteTextFile({
              workspaceId: WORKSPACE,
              versionId: "main",
              path,
              metadata: { origin: "api" },
            }),
          );
        };
        const phoneDelete = (path: string, objectId: string) =>
          stack.phoneOp<{ ok: boolean; deleteMomentId?: string }>("deleteFile", {
            path,
            expectedObjectId: objectId,
            requestId: `del-${objectId}`,
          });
        let request = 0;
        const restore = ({ path, objectId, deleteMomentId }: Row, requestId?: string) =>
          stack.phoneOp("restoreDeletedFile", {
            path,
            objectId,
            deleteMomentId,
            requestId: requestId ?? `restore-${(request += 1)}`,
          });
        const text = async (path: string) =>
          (await stack.phoneOp<{ text?: string }>("readText", { path })).text;

        // Deleted on the computer, and only pages are listed.
        await write("notes/plan.md", "The plan\n");
        await write("notes/sketch.excalidraw", '{"type":"excalidraw","elements":[]}\n');
        await push();
        await remove("notes/plan.md");
        await remove("notes/sketch.excalidraw");
        await push();
        const [plan, ...others] = await deleted();
        expect(others).toEqual([]);
        expect(plan).toMatchObject({ path: "notes/plan.md", deletedAtMs: expect.any(Number) });
        expect(plan).not.toHaveProperty("blocked");
        expect(await restore(plan!, "restore-plan")).toMatchObject({ ok: true });
        expect(await text("notes/plan.md")).toContain("The plan");
        expect(await deleted()).toEqual([]);
        // A retry of the same restore answers the same, and an old row can't restore twice.
        expect(await restore(plan!, "restore-plan")).toMatchObject({ ok: true });
        expect(await restore(plan!)).toMatchObject({ ok: false, refusal: "path-exists" });
        await pull();

        // The relay's index can keep a name after a settled conflict. No file has it, so it blocks nothing.
        const kept = await stack.phoneOp<{ objectId: string }>("createPage", {
          path: "notes/kept.md",
          requestId: "kept",
        });
        stack.storage.db
          .prepare(
            "UPDATE sync_relay_current_files SET blob_sha256 = ? WHERE workspace_id = ? AND path = 'notes/kept.md'",
          )
          .run("0".repeat(64), WORKSPACE);
        await phoneDelete("notes/kept.md", kept.objectId);
        expect(
          stack.storage.db
            .prepare("SELECT path FROM sync_relay_current_files WHERE path = 'notes/kept.md'")
            .all(),
        ).toHaveLength(1);
        const keptRow = (await deleted()).find((row) => row.objectId === kept.objectId)!;
        expect(keptRow).not.toHaveProperty("blocked");

        // Signed out while the restore was reading: nothing is written.
        const { listTextFileMetadata } = VersionedLiveAdapter.prototype;
        const reading = vi
          .spyOn(VersionedLiveAdapter.prototype, "listTextFileMetadata")
          .mockImplementationOnce(async function (this: VersionedLiveAdapter, input) {
            signedOut = true;
            return await listTextFileMetadata.call(this, input);
          });
        await expect(restore(keptRow, "restore-kept")).rejects.toThrow();
        reading.mockRestore();
        expect(signedOut).toBe(true);
        signedOut = false;
        expect((await deleted()).map((row) => row.objectId)).toContain(kept.objectId);
        expect(await restore(keptRow, "restore-kept")).toMatchObject({ ok: true });

        // Two devices delete one page: the later delete changed nothing here.
        const twice = await write("notes/twice.md", "Deleted twice\n");
        await push();
        await deleted();
        await remove("notes/twice.md");
        const phoneFirst = await phoneDelete("notes/twice.md", twice);
        expect(phoneFirst).toMatchObject({ ok: true });
        await pull();
        await push();
        const both = (await deleted()).find((row) => row.objectId === twice);
        expect(both).toMatchObject({ path: "notes/twice.md" });
        expect(both!.deleteMomentId).toBe(phoneFirst.deleteMomentId);
        expect(await restore(both!)).toMatchObject({ ok: true });
        expect(await text("notes/twice.md")).toContain("Deleted twice");
        await pull();

        // A delete that met someone's edit left the page in place, so it isn't listed.
        const edited = await write("notes/edited.md", "First\n");
        await push();
        await deleted();
        const live = await stack.openPhoneLive("notes/edited.md");
        await live.editMarkdown("Someone's newer words");
        await live.waitSettled("Someone's newer words");
        await live.disconnect();
        await remove("notes/edited.md");
        await push().catch(() => undefined);
        await pull();
        await push();
        const listed = (await deleted()).some((row) => row.objectId === edited);
        expect(listed).toBe((await text("notes/edited.md").catch(() => undefined)) === undefined);

        // The name was used again since. While taken it says so, in any capitals; once free both come back.
        const first = await write("notes/reused.md", "First page\n");
        await push();
        await phoneDelete("notes/reused.md", first);
        const second = await stack.phoneOp<{ objectId: string }>("createPage", {
          path: "notes/Reused.md",
          requestId: "reused-2",
        });
        const taken = (await deleted()).find((row) => row.objectId === first)!;
        expect(taken.blocked).toBe("path-exists");
        expect(await restore(taken)).toMatchObject({ ok: false, refusal: "path-exists" });
        await phoneDelete("notes/Reused.md", second.objectId);
        const free = (await deleted()).filter((row) => /reused/iu.test(row.path));
        expect(free.map((row) => [row.objectId, row.blocked])).toEqual([
          [second.objectId, undefined],
          [first, undefined],
        ]);
        expect(await restore(free[1]!)).toMatchObject({ ok: true, objectId: first });
        expect(await text("notes/reused.md")).toContain("First page");

        // Inside a dataset nothing can be restored here, so nothing is offered.
        await pull();
        await write("data/note.md", "In a dataset\n");
        await push();
        await remove("data/note.md");
        await write("data/dataset.json", "{}\n");
        await push();
        expect((await deleted()).map((row) => row.path)).not.toContain("data/note.md");

        // Older history from before a stream reset is out of the server's reach, so it isn't offered.
        stack.storage.db
          .prepare(
            "UPDATE sync_relay_workspaces SET epoch_log_floor = (SELECT MAX(relay_seq) FROM sync_relay_log) WHERE workspace_id = ?",
          )
          .run(WORKSPACE);
        expect(
          stack.storage.accountDeletedPageRows({ workspaceId: WORKSPACE, before: 1e9, limit: 50 }),
        ).toEqual([]);
      },
      4 * REAL_DAEMON_DEADLINE_MS,
    );

    it(
      "lists, reads, restores and undoes an earlier version of a page, with the computer off",
      async () => {
        const stack = await startRealStack();
        const path = "notes/plan.md";
        type Versions = {
          ok: boolean;
          refusal?: string;
          headMomentId: string;
          versions: { momentId: string; savedAtMs: number }[];
        };
        const { objectId } = await stack.phoneOp<{ objectId: string }>("createPage", {
          path,
          requestId: "versions-create",
        });
        const page = { path, objectId };
        const type = async (text: string) => {
          const live = await stack.openPhoneLive(path);
          await live.editMarkdown(text);
          await live.waitSettled(text);
          await live.disconnect();
        };
        const list = () => stack.phoneOp<Versions>("pageVersions", page);
        const text = async (momentId: string) =>
          (
            await stack.phoneOp<{ ok: boolean; text?: string }>("readPageVersion", {
              ...page,
              momentId,
            })
          ).text;
        const current = async () =>
          (await stack.phoneOp<{ text?: string }>("readText", { path })).text;
        const restore = (momentId: string, expectedHeadMomentId: string, requestId: string) =>
          stack.phoneOp<{ ok: boolean; refusal?: string; restoredMomentId?: string }>(
            "restorePageVersion",
            { ...page, momentId, expectedHeadMomentId, requestId },
          );

        await type("First plan");
        await type("Second plan");
        const listed = await list();
        const texts = await Promise.all(listed.versions.map((one) => text(one.momentId)));
        expect(texts[0]).toContain("First plan");
        expect(texts[0]).not.toContain("Second plan");
        const first = listed.versions[0]!;

        // Someone typing in the page stops a restore, and so does an edit made since the list was read.
        const typing = await stack.openPhoneLive(path);
        expect(await restore(first.momentId, listed.headMomentId, "while-open")).toMatchObject({
          ok: false,
          refusal: "live-active",
        });
        await typing.disconnect();
        await type("Third plan");
        expect(await restore(first.momentId, listed.headMomentId, "stale-head")).toMatchObject({
          ok: false,
          refusal: "stale-object",
        });
        expect(await current()).toContain("Third plan");

        const newest = await list();
        const latest = (await current())!;
        // A collision detected in the engine transaction must not turn into a server error.
        const collision = vi
          .spyOn(VersionedLiveAdapter.prototype, "writeTextFile")
          .mockRejectedValueOnce(
            new DaemonRefusalError(
              { code: "INVALID_PARAMS", message: "restore-path-collision", retry: "no" },
              null,
            ),
          );
        try {
          expect(await restore(first.momentId, newest.headMomentId, "collided")).toMatchObject({
            ok: false,
            refusal: "stale-object",
          });
          expect(await current()).toBe(latest);
        } finally {
          collision.mockRestore();
        }
        const restored = await restore(first.momentId, newest.headMomentId, "versions-restore");
        expect(restored).toEqual({
          ok: true,
          ...page,
          restoredMomentId: expect.any(String),
        });
        expect(await current()).toBe(texts[0]);
        // A lost answer: the same request again changes nothing and answers the same, even once reopened.
        const reopened = await stack.openPhoneLive(path);
        expect(await restore(first.momentId, newest.headMomentId, "versions-restore")).toEqual(
          restored,
        );
        expect(reopened.provider.state().status).toBe("live");
        await reopened.disconnect();

        // The text it replaced is the newest version, and restoring that undoes it.
        const after = await list();
        expect(after.versions[0]!.momentId).toBe(restored.restoredMomentId);
        expect(await text(restored.restoredMomentId!)).toBe(latest);
        // The phone's Undo knows only the restore's own moment, and the page has been open again since.
        const undo = (moment: string, requestId: string) => restore(moment, moment, requestId);
        expect(await undo(restored.restoredMomentId!, "versions-undo")).toMatchObject({ ok: true });
        expect(await current()).toBe(latest);

        // An edit after a restore stops its Undo, and stays. The text from before the restore is still listed.
        const again = await restore(
          first.momentId,
          (await list()).headMomentId,
          "versions-restore-again",
        );
        expect(again).toMatchObject({ ok: true });
        await type("Typed after the restore");
        expect(await undo(again.restoredMomentId!, "versions-undo-late")).toMatchObject({
          ok: false,
          refusal: "stale-object",
        });
        expect(await current()).toContain("Typed after the restore");
        expect((await list()).versions.map((one) => one.momentId)).toContain(
          again.restoredMomentId,
        );
        expect(await text(again.restoredMomentId!)).toBe(latest);

        // Another page's history, and an unknown version, answer nothing.
        const other = await stack.phoneOp<{ objectId: string }>("createPage", {
          path: "notes/other.md",
          requestId: "versions-other",
        });
        expect(
          await stack.phoneOp("pageVersions", { path, objectId: other.objectId }),
        ).toMatchObject({ ok: false, refusal: "not-found" });
        expect(
          await stack.phoneOp("readPageVersion", {
            path: "notes/other.md",
            objectId: other.objectId,
            momentId: first.momentId,
          }),
        ).toMatchObject({ ok: false, refusal: "restore-unavailable" });

        // Shared for editing: it stays live for them, and says so.
        await stack.openPhoneLive(path).then((live) => live.disconnect());
        const beforeSelection = await list();
        expect(await restore(first.momentId, listed.headMomentId, "old-selection")).toMatchObject({
          ok: false,
          refusal: "stale-object",
        });
        expect(
          await restore("missing-version", beforeSelection.headMomentId, "unknown-selection"),
        ).toMatchObject({ ok: false, refusal: "restore-unavailable" });
        expect(
          stack.storage.readServiceHostEnrollmentByObjectId(WORKSPACE, objectId),
        ).toMatchObject({ retired: false });
        const grantId = "versions-grant";
        stack.storage.createShare({
          share: {
            shareId: "versions-share",
            workspaceId: WORKSPACE,
            granterUserId: OWNER,
            selectorJson: JSON.stringify({ paths: [path], versionId: null }),
            createdAtMs: 1,
          },
          grant: {
            grantId,
            shareId: "versions-share",
            principalKind: "user",
            principalUserId: "guest-1",
            principalEmail: null,
            access: "edit",
            generation: 1,
            status: "active",
            createdAtMs: 1,
            revokedAtMs: null,
            parentGrantId: null,
          },
        });
        const shared = await list();
        expect(shared.versions.length).toBeGreaterThan(0);
        expect(
          await restore(shared.versions[0]!.momentId, shared.headMomentId, "while-shared"),
        ).toMatchObject({ ok: false, refusal: "live-shared" });
        expect(
          stack.storage.readServiceHostEnrollmentByObjectId(WORKSPACE, objectId),
        ).toMatchObject({ retired: false });

        // A rename starts the list again, under either name.
        stack.storage.db
          .prepare(
            "UPDATE sync_relay_share_grants SET status='revoked',revoked_at_ms=2 WHERE grant_id=?",
          )
          .run(grantId);
        expect(
          await stack.phoneOp("renameFile", {
            fromPath: path,
            toPath: "notes/renamed.md",
            expectedObjectId: objectId,
            requestId: "versions-rename",
          }),
        ).toMatchObject({ ok: true });
        expect(await list()).toMatchObject({ ok: false, refusal: "not-found" });
        expect(
          await stack.phoneOp<Versions>("pageVersions", { path: "notes/renamed.md", objectId }),
        ).toMatchObject({ ok: true, versions: [] });
      },
      4 * REAL_DAEMON_DEADLINE_MS,
    );

    it.each(["restore", "undo"] as const)(
      "does not confirm a refused %s or its retry when the computer saved first",
      async (action) => {
        const stack = await startRealStack();
        const { desktop, relay, desktopCapture } = await openDesktop(stack);
        const push = async () => {
          for (let more = true; more;) more = (await relay.push()).hasMore;
        };
        const path = "notes/concurrent.md";
        const file = { workspaceId: WORKSPACE, versionId: "main", path };
        const onDesktop = <T>(work: (files: VersionedLiveAdapter) => Promise<T>) =>
          desktop.sessions.run(desktop.workspace, async ({ client, workspace: handle }) =>
            work(new VersionedLiveAdapter(client, handle, { workspaceId: WORKSPACE })),
          );
        const write = (text: string) =>
          onDesktop((files) =>
            files.writeTextFile({
              ...file,
              text,
              publish: true,
              metadata: { origin: "api" },
            }),
          );
        const { object } = await write("Original\n");
        await write("Revised\n");
        await push();
        const page = { path, objectId: object.id };
        const { headMomentId, versions } = await stack.phoneOp<{
          headMomentId: string;
          versions: { momentId: string }[];
        }>("pageVersions", page);
        const original = {
          ...page,
          momentId: versions[0]!.momentId,
          expectedHeadMomentId: headMomentId,
          requestId: "initial-restore",
        };
        const restore = (args: typeof original) =>
          stack.phoneOp<{ ok: boolean; restoredMomentId?: string }>("restorePageVersion", args);
        const accepted = action === "undo" ? await restore(original) : undefined;
        if (accepted) {
          expect(accepted).toMatchObject({ ok: true, restoredMomentId: expect.any(String) });
          await relay.pull((apply) => desktopCapture.runRelaySync(apply));
        }
        const request = accepted
          ? {
              ...page,
              momentId: accepted.restoredMomentId!,
              expectedHeadMomentId: accepted.restoredMomentId!,
              requestId: "racing-undo",
            }
          : original;
        const replica = stack.copies().replica(WORKSPACE)!;
        const server = new VersionedLiveAdapter(replica.client, replica.workspace, {
          workspaceId: WORKSPACE,
        });
        const attempted = accepted ? "Revised\n" : "Original\n";
        const concurrent = "Concurrent edit\n";
        const inspect = async (files: VersionedLiveAdapter) => {
          const history = await readPageHistory(files, {
            ...page,
            workspaceId: WORKSPACE,
            signal: new AbortController().signal,
          });
          const versions = await Promise.all(
            history!.versions.map(({ blobSha256 }) =>
              files.readTextBlob({ workspaceId: WORKSPACE, sha256: blobSha256 }),
            ),
          );
          const { conflicts } = await files.listTextConflicts({
            workspaceId: WORKSPACE,
            status: "open",
          });
          return {
            text: (await files.readTextFile(file))?.text,
            versions,
            conflicts: conflicts.map(({ path }) => path),
          };
        };
        const phone = async () => {
          const { versions } = await stack.phoneOp<{ versions: { momentId: string }[] }>(
            "pageVersions",
            page,
          );
          return {
            text: (await stack.phoneOp<{ text: string }>("readText", { path })).text,
            versions: await Promise.all(
              versions.map(
                async ({ momentId }) =>
                  (await stack.phoneOp<{ text: string }>("readPageVersion", { ...page, momentId }))
                    .text,
              ),
            ),
          };
        };
        expect((await phone()).text).toBe(accepted ? "Original\n" : "Revised\n");
        const paused = replica.withSyncPaused!;
        const held = vi.spyOn(replica, "withSyncPaused").mockImplementationOnce((work, signal) =>
          paused(async () => {
            const result = await work();
            // Save on the computer after the local restore, but publish before it.
            const restoredBy = Date.now();
            await vi.waitFor(() => expect(Date.now()).toBeGreaterThan(restoredBy), { interval: 1 });
            await write(concurrent);
            await push();
            expect(await inspect(server)).toMatchObject({ text: attempted, conflicts: [] });
            expect(await onDesktop(inspect)).toMatchObject({ text: concurrent, conflicts: [] });
            return result;
          }, signal),
        );
        const reply = await restore(request);
        expect(held).toHaveBeenCalledOnce();
        const rows = () =>
          stack.storage.db
            .prepare(`SELECT m.moment_id, r.relay_seq IS NOT NULL AS refused, l.recorded_at_ms
        FROM sync_relay_object_moments m JOIN sync_relay_log l USING(relay_seq)
        LEFT JOIN sync_relay_refused_changes r USING(relay_seq)
        WHERE m.workspace_id=? AND m.object_id=? ORDER BY m.relay_seq DESC`)
            .all(WORKSPACE, object.id);
        const published = rows();
        expect(published.slice(0, 2)).toMatchObject([{ refused: 1 }, { refused: 0 }]);
        expect(Number(published[1]!.recorded_at_ms)).toBeGreaterThan(
          Number(published[0]!.recorded_at_ms),
        );
        expect(reply).toMatchObject({ ok: false, refusal: "restore-refused" });
        expect(reply).not.toHaveProperty("restoredMomentId");
        await relay.pull((apply) => desktopCapture.runRelaySync(apply));
        const copies = async () => ({
          server: await inspect(server),
          desktop: await onDesktop(inspect),
          phone: await phone(),
        });
        const after = await copies();
        expect(after).toMatchObject({
          server: {
            text: attempted,
            versions: expect.arrayContaining([concurrent]),
            conflicts: [path],
          },
          desktop: {
            text: concurrent,
            versions: expect.arrayContaining([attempted]),
            conflicts: [path],
          },
          phone: { text: attempted, versions: after.server.versions },
        });
        const replay = vi.spyOn(stack.storage, "mainRestoreMoment");
        try {
          expect(await restore(request)).toEqual(reply);
          expect(replay).toHaveLastReturnedWith(published[0]!.moment_id);
          if (accepted) {
            expect(await restore(original)).toEqual(accepted);
            expect(replay).toHaveLastReturnedWith(accepted.restoredMomentId);
          }
        } finally {
          replay.mockRestore();
        }
        await relay.pull((apply) => desktopCapture.runRelaySync(apply));
        expect(await copies()).toEqual(after);
        expect(rows()).toEqual(published);
      },
      4 * REAL_DAEMON_DEADLINE_MS,
    );

    it.each([
      ["phone", "ends", "saved", "after"],
      ["phone", "ends", "saved", "before"],
      ["phone", "ends", "unsaved", "after"],
      ["phone", "inside", "saved", "after"],
      ["desktop", "ends", "saved", "after"],
      ["desktop", "inside", "saved", "after"],
    ] as const)(
      "preserves offline typing on a live page started on %s (%s, %s, sent %s restore)",
      async (made, where, typed, arrives) => {
        const stack = await startRealStack();
        const { desktop, relay, desktopCapture } = await openDesktop(stack);
        const push = async () => {
          for (let more = true; more;) more = (await relay.push()).hasMore;
        };
        const pull = () => relay.pull((apply) => desktopCapture.runRelaySync(apply));
        const path = "notes/trip.md";
        const file = { workspaceId: WORKSPACE, versionId: "main", path };
        const onDesktop = <T>(work: (files: VersionedLiveAdapter) => Promise<T>) =>
          desktop.sessions.run(desktop.workspace, async ({ client, workspace: handle }) =>
            work(new VersionedLiveAdapter(client, handle, { workspaceId: WORKSPACE })),
          );
        const one = "Alpha one.\n\nBeta two.\n\nGamma three.\n\nDelta four.\n";
        const two =
          "Alpha changed.\n\nBeta two.\n\nGamma changed.\n\nDelta four.\n\nEpsilon added.\n";
        let objectId: string;

        if (made === "phone") {
          objectId = (
            await stack.phoneOp<{ objectId: string }>("createPage", {
              path,
              requestId: "live-create",
            })
          ).objectId;
          const live = await stack.openPhoneLive(path);
          await live.editMarkdown(one);
          await live.waitSettled("Delta four.");
          await live.disconnect();
        } else {
          objectId = (
            await onDesktop((files) =>
              files.writeTextFile({
                ...file,
                text: one,
                publish: true,
                metadata: { origin: "api" },
              }),
            )
          ).object.id;
          await push();
        }
        const live = await stack.openPhoneLive(path);
        for (const [find, replacement] of [
          ["Alpha one.", "Alpha changed."],
          ["Gamma three.", "Gamma changed."],
          ["Delta four.", "Delta four.\n\nEpsilon added."],
        ] as const)
          Y.applyUpdate(
            live.provider.doc,
            documentEditUpdate(
              Y.encodeStateAsUpdate(live.provider.doc),
              { find, replacement },
              { keepBlocks: false },
            )!,
          );
        await live.waitSettled("Epsilon added.");
        await live.disconnect();
        await pull();
        const onComputer = async () => (await onDesktop((files) => files.readTextFile(file)))?.text;
        expect(await onComputer()).toBe(two);
        const page = { path, objectId };
        const { headMomentId, versions } = await stack.phoneOp<{
          headMomentId: string;
          versions: { momentId: string }[];
        }>("pageVersions", page);
        let target: string | undefined;

        for (const v of versions) {
          const read = await stack.phoneOp<{ text?: string }>("readPageVersion", {
            ...page,
            momentId: v.momentId,
          });
          if (read.text === one) {
            target = v.momentId;
            break;
          }
        }
        expect(target).toBeDefined();

        const session = await desktopCapture.openYDocSession({
          path,
          contentKind: "richdoc",
          onRemoteUpdate: () => undefined,
        });
        const copy = new Y.Doc();
        Y.applyUpdate(copy, session.initialUpdate);
        const sv = Y.encodeStateVector(copy);
        const body = copy.getText("sequence");
        const insertAfter = (find: string, text: string) => {
          let flat = "";
          for (const op of body.toDelta() as { insert: unknown }[])
            flat += typeof op.insert === "string" ? op.insert : "\uFFFC";
          const at = flat.indexOf(find);
          if (at < 0) throw new Error(`no ${find} in ${JSON.stringify(flat)}`);
          body.insert(at + find.length, text);
        };
        if (where === "ends") {
          insertAfter("Alpha changed.", " TYPED-FIRST");
          insertAfter("Beta two.", " TYPED-BETWEEN");
          insertAfter("Epsilon added.", " TYPED-LAST");
        } else insertAfter("Epsilon", " TYPED-INSIDE");
        await new Promise<void>((done) =>
          session.applyLocalUpdate(
            Y.encodeStateAsUpdate(copy, sv),
            done,
            typed === "unsaved" ? { settleTiming: { delayMs: 600_000 } } : undefined,
          ),
        );
        if (typed === "saved") await session.close();
        const typedText =
          where === "ends"
            ? two
                .replace("Alpha changed.", "Alpha changed. TYPED-FIRST")
                .replace("Beta two.", "Beta two. TYPED-BETWEEN")
                .replace("Epsilon added.", "Epsilon added. TYPED-LAST")
            : two.replace("Epsilon", "Epsilon TYPED-INSIDE");
        expect(await onComputer()).toBe(typed === "saved" ? typedText : two);
        const restore = () =>
          stack.phoneOp("restorePageVersion", {
            ...page,
            momentId: target,
            expectedHeadMomentId: headMomentId,
            requestId: "live-restore",
          });
        let answer: unknown;
        if (arrives === "before") {
          const replica = stack.copies().replica(WORKSPACE)!;
          const paused = replica.withSyncPaused!;
          const held = vi.spyOn(replica, "withSyncPaused").mockImplementationOnce((work, signal) =>
            paused(async () => {
              const r = await work();
              await push();
              return r;
            }, signal),
          );
          answer = await restore();
          expect(held).toHaveBeenCalledOnce();
        } else answer = await restore();
        expect(answer).toMatchObject({ ok: true });
        const settle = async () => {
          for (let i = 0; i < 3; i += 1) {
            await push();
            await pull();
          }
        };
        await settle();
        if (typed === "unsaved") {
          await session.close();
          await settle();
        }
        const { conflicts } = await onDesktop((files) =>
          files.listTextConflicts({ workspaceId: WORKSPACE, status: "open" }),
        );
        const phone = async () =>
          (await stack.phoneOp<{ text: string }>("readText", { path })).text;
        const merged =
          where === "ends"
            ? "Alpha one. TYPED-FIRST\n\nBeta two. TYPED-BETWEEN\n\nGamma three.\n\nDelta four. TYPED-LAST\n"
            : "Alpha one.\n\nBeta two.\n\nGamma three.\n\nDelta four. TYPED-INSIDE\n";
        const after = await stack.phoneOp<{
          headMomentId: string;
          versions: { momentId: string }[];
        }>("pageVersions", page);
        const kept = [];
        for (const v of after.versions)
          kept.push(
            (
              await stack.phoneOp<{ text?: string }>("readPageVersion", {
                ...page,
                momentId: v.momentId,
              })
            ).text,
          );
        const history = await onDesktop(async (files) => {
          const { moments } = await files.listMoments({
            workspaceId: WORKSPACE,
            versionId: "main",
            objectId,
            metadataOnly: true,
          });
          return await Promise.all(
            moments.map(
              (m) =>
                m.afterBlobSha256 &&
                files.readTextBlob({ workspaceId: WORKSPACE, sha256: m.afterBlobSha256 }),
            ),
          );
        });
        expect(await onComputer()).toBe(merged);
        expect(await phone()).toBe(merged);
        expect(conflicts).toHaveLength(made === "desktop" ? 1 : 0);
        if (typed === "unsaved") return;
        expect(history).toContain(typedText);
        const match = after.versions[kept.indexOf(typedText)];
        expect(match).toBeDefined();
        const result = await stack.phoneOp("restorePageVersion", {
          ...page,
          momentId: match!.momentId,
          expectedHeadMomentId: after.headMomentId,
          requestId: "live-put-back",
        });
        await settle();
        expect(result).toMatchObject({ ok: true });
        expect(await phone()).toBe(typedText);
        expect(await onComputer()).toBe(typedText);
      },
      4 * REAL_DAEMON_DEADLINE_MS,
    );

    it.each([
      ["saved", "after"],
      ["saved", "before"],
      ["unsaved", "after"],
      ["unsaved", "before"],
    ] as const)(
      "keeps a computer's %s offline typing that reaches the server %s a phone restores an earlier version",
      async (typed, arrives) => {
        const stack = await startRealStack();
        const { desktop, relay, desktopCapture } = await openDesktop(stack);
        const push = async () => {
          for (let more = true; more;) more = (await relay.push()).hasMore;
        };
        const pull = () => relay.pull((apply) => desktopCapture.runRelaySync(apply));
        const path = "notes/late-typing.md";
        const file = { workspaceId: WORKSPACE, versionId: "main", path };
        const onDesktop = <T>(work: (files: VersionedLiveAdapter) => Promise<T>) =>
          desktop.sessions.run(desktop.workspace, async ({ client, workspace: handle }) =>
            work(new VersionedLiveAdapter(client, handle, { workspaceId: WORKSPACE })),
          );
        const earlier = "---\nstatus: draft\nowner: ana\n---\n\nAlpha\n\nBravo\n";
        const { object } = await onDesktop((files) =>
          files.writeTextFile({
            ...file,
            text: earlier,
            publish: true,
            metadata: { origin: "api" },
          }),
        );
        const type = async (change: (doc: Y.Doc) => void, unsaved = false) => {
          const session = await desktopCapture.openYDocSession({
            path,
            contentKind: "richdoc",
            onRemoteUpdate: () => undefined,
          });
          const copy = new Y.Doc();
          Y.applyUpdate(copy, session.initialUpdate);
          const before = Y.encodeStateVector(copy);
          change(copy);
          const update = Y.encodeStateAsUpdate(copy, before);
          await new Promise<void>((journaled) =>
            session.applyLocalUpdate(
              update,
              journaled,
              unsaved ? { settleTiming: { delayMs: 600_000 } } : undefined,
            ),
          );
          if (!unsaved) await session.close();
          return session;
        };
        const edit = (doc: Y.Doc, find: string, replacement: string) =>
          Y.applyUpdate(
            doc,
            documentEditUpdate(
              Y.encodeStateAsUpdate(doc),
              { find, replacement },
              { keepBlocks: false },
            )!,
          );
        await type((doc) => edit(doc, "Bravo", "Bravo changed\n\nCharlie extra\n\nDelta extra"));
        await push();
        const page = { path, objectId: object.id };
        const { headMomentId, versions } = await stack.phoneOp<{
          headMomentId: string;
          versions: { momentId: string }[];
        }>("pageVersions", page);

        // Typed inside a paragraph the restore removes, with a property it puts back.
        const session = await type((doc) => {
          edit(doc, "Charlie extra", "Charlie typed offline extra");
          setFrontmatterValue(doc, "status", "final");
        }, typed === "unsaved");
        const onComputer = async () => (await onDesktop((files) => files.readTextFile(file)))?.text;
        const saved = await onComputer();
        if (typed === "unsaved") expect(saved).not.toContain("typed offline");
        else expect(saved).toContain("typed offline");
        const replica = stack.copies().replica(WORKSPACE)!;
        const restore = () =>
          stack.phoneOp("restorePageVersion", {
            ...page,
            momentId: versions[0]!.momentId,
            expectedHeadMomentId: headMomentId,
            requestId: "restore-over-typing",
          });
        if (arrives === "before") {
          // It lands once the server's copy has stopped taking changes in for the restore.
          const paused = replica.withSyncPaused!;
          const held = vi.spyOn(replica, "withSyncPaused").mockImplementation((work, signal) =>
            paused(async () => {
              const done = await work();
              await push();
              return done;
            }, signal),
          );
          expect(await restore()).toMatchObject({ ok: true });
          expect(held).toHaveBeenCalledOnce();
        } else expect(await restore()).toMatchObject({ ok: true });
        const settle = async () => {
          for (let round = 0; round < 2; round += 1) {
            await push();
            await pull();
          }
        };
        await settle();
        if (typed === "unsaved") {
          expect(await onComputer()).not.toContain("typed offline");
          await session.close();
          await settle();
        }

        expect((await stack.phoneOp<{ text?: string }>("readText", { path })).text).toBe(earlier);
        const typedText = earlier
          .replace("draft", "final")
          .replace("Bravo", "Bravo changed\n\nCharlie typed offline extra\n\nDelta extra");
        expect(await onComputer()).toBe(typedText);
        const { conflicts } = await onDesktop((files) =>
          files.listTextConflicts({ workspaceId: WORKSPACE, status: "open" }),
        );
        expect(conflicts).toMatchObject([
          {
            path,
            current: { snapshot: { text: typedText } },
            incoming: { snapshot: { text: earlier } },
          },
        ]);

        // Both sides of the conflict stay readable even when it is unsafe to write.
        const listed = async () => {
          const { headMomentId, versions } = await stack.phoneOp<{
            headMomentId: string;
            versions: { momentId: string }[];
          }>("pageVersions", page);
          const texts = await Promise.all(
            versions.map(async ({ momentId }) => {
              const read = { ...page, momentId };
              return (await stack.phoneOp<{ text?: string }>("readPageVersion", read)).text;
            }),
          );
          expect(texts.filter((text) => text === typedText)).toHaveLength(1);
          const { momentId } = versions[texts.indexOf(typedText)]!;
          return { ...page, momentId, expectedHeadMomentId: headMomentId };
        };
        const whileOpen = await listed();
        const phoneText = async () =>
          (await stack.phoneOp<{ text: string }>("readText", { path })).text;
        expect(
          await stack.phoneOp("restorePageVersion", { ...whileOpen, requestId: "too-early" }),
        ).toMatchObject({ ok: false, refusal: "conflicted" });
        expect(await listed()).toEqual(whileOpen);
        expect(await phoneText()).toBe(earlier);
        expect(await onComputer()).toBe(typedText);
        const [{ id, review }] = conflicts as [(typeof conflicts)[number]];
        await desktopCapture.resolveConflict(id, { kind: "apply-incoming" }, undefined, review?.id);
        await settle();
        expect(await onComputer()).toBe(earlier);
        expect(await phoneText()).toBe(earlier);
        const fresh = await listed();
        expect(
          await stack.phoneOp("restorePageVersion", { ...whileOpen, requestId: "old-list" }),
        ).toMatchObject({ ok: false, refusal: "stale-object" });
        // This choice updated the saved file, but the live document still doesn't match it.
        expect(
          await stack.phoneOp("restorePageVersion", { ...fresh, requestId: "put-back" }),
        ).toMatchObject({ ok: false, refusal: "live-mismatch" });
        await settle();
        expect(await listed()).toEqual(fresh);
        expect(await phoneText()).toBe(earlier);
        expect(await onComputer()).toBe(earlier);
      },
      4 * REAL_DAEMON_DEADLINE_MS,
    );

    it.each(["edit", "rename"] as const)(
      "still lists and restores a page deleted on the phone when a computer's offline %s arrives later",
      async (late) => {
        const stack = await startRealStack();
        const { desktop, desktopRoot, relay, desktopCapture } = await openDesktop(stack);
        const push = async () => {
          for (let more = true; more;) more = (await relay.push()).hasMore;
        };
        const path = "notes/late.md";
        const file = { workspaceId: WORKSPACE, versionId: "main", path };
        const onDesktop = <T>(work: (files: VersionedLiveAdapter) => Promise<T>) =>
          desktop.sessions.run(desktop.workspace, async ({ client, workspace: handle }) =>
            work(new VersionedLiveAdapter(client, handle, { workspaceId: WORKSPACE })),
          );
        const write = async (text: string) =>
          (
            await onDesktop((files) =>
              files.writeTextFile({ ...file, text, publish: true, metadata: { origin: "api" } }),
            )
          ).object.id;
        const deleted = async () =>
          (
            await stack.phoneOp<{
              files: { path: string; objectId: string; deleteMomentId: string; blocked?: string }[];
            }>("deletedFiles", {})
          ).files;

        const objectId = await write("Before the delete\n");
        await push();
        const removed = await stack.phoneOp<{ ok: boolean; deleteMomentId?: string }>(
          "deleteFile",
          { path, expectedObjectId: objectId, requestId: "late-delete" },
        );
        expect(removed).toMatchObject({ ok: true });
        // The computer has not heard of the delete.
        if (late === "edit") await write("Edited offline\n");
        else {
          const onDisk = join(desktopRoot, path);
          await expect.poll(() => readFile(onDisk, "utf8").catch(() => null)).not.toBeNull();
          const renamed = await desktopCapture.beginFileRename(path, "notes/late.txt");
          await rename(onDisk, join(desktopRoot, "notes/late.txt"));
          await renamed(true);
        }
        await push();

        const rows = await deleted();
        expect(rows).toEqual([
          expect.objectContaining({ path, objectId, deleteMomentId: removed.deleteMomentId }),
        ]);
        if (rows[0]?.blocked && late === "rename") {
          const replica = stack.copies().replica(WORKSPACE)!;
          const server = new VersionedLiveAdapter(replica.client, replica.workspace, {
            workspaceId: WORKSPACE,
          });
          const details = async (files: VersionedLiveAdapter) => ({
            names: await files.listTextFileMetadata({ workspaceId: WORKSPACE, versionId: "main" }),
            moments: (
              await files.listMoments({
                workspaceId: WORKSPACE,
                versionId: "main",
                metadataOnly: true,
              })
            ).moments.map((m) => [
              m.momentOrder,
              m.operation,
              m.objectId,
              m.path,
              m.beforePath,
              m.syncRecordOnly,
              m.metadataOrigin,
            ]),
          });
          const log = stack.storage.db
            .prepare(`SELECT m.relay_seq,m.object_id,m.path,json_extract(l.payload_json,'$.operation') AS operation,r.relay_seq IS NOT NULL AS refused
          FROM sync_relay_object_moments m JOIN sync_relay_log l USING(relay_seq)
          LEFT JOIN sync_relay_refused_changes r USING(relay_seq) WHERE m.workspace_id=? ORDER BY m.relay_seq`)
            .all(WORKSPACE);
          console.error(
            "Late rename diagnostics",
            JSON.stringify({
              objectId,
              desktop: await onDesktop(details),
              server: await details(server),
              log,
            }),
          );
        }
        expect(rows[0]).not.toHaveProperty("blocked");
        expect(
          await stack.phoneOp("restoreDeletedFile", {
            path,
            objectId,
            deleteMomentId: rows[0]!.deleteMomentId,
            requestId: "late-restore",
          }),
        ).toMatchObject({ ok: true, objectId });
        expect((await stack.phoneOp<{ text?: string }>("readText", { path })).text).toContain(
          "Before the delete",
        );
        expect(await deleted()).toEqual([]);
        // The computer keeps its own change, in a conflict for the person to settle.
        await relay.pull((apply) => desktopCapture.runRelaySync(apply));
        const kept =
          late === "edit"
            ? { path, text: "Edited offline\n" }
            : { path: "notes/late.txt", text: "Before the delete\n" };
        expect(
          await onDesktop((files) => files.readTextFile({ ...file, path: kept.path })),
        ).toMatchObject({ objectId, text: kept.text });
        const { conflicts } = await onDesktop((files) =>
          files.listTextConflicts({ workspaceId: WORKSPACE, status: "open" }),
        );
        expect(conflicts.map((conflict) => conflict.path)).toContain(kept.path);
      },
      4 * REAL_DAEMON_DEADLINE_MS,
    );

    it(
      "Proofs 3-4 (PR 8c): restoreDeletedFile preserves objectId, re-seeds live lineage for immediate live editing, restores sketches, is idempotent, and maps occupied/unavailable refusals",
      async () => {
        const stack = await startRealStack();
        const { desktop, desktopRoot, relay, desktopCapture } = await openDesktop(stack);
        const pushDesktop = async () => {
          for (let more = true; more;) more = (await relay.push()).hasMore;
        };

        // Create and live-edit a Markdown page on phone, then attach a file-comment thread linked to its objectId.
        const page = await stack.phoneOp<{ ok: true; path: string; objectId: string }>(
          "createPage",
          { path: "notes/undo-me.md", requestId: "req-undo-create" },
        );
        const liveBefore = await stack.openPhoneLive("notes/undo-me.md");
        await liveBefore.editMarkdown("Important live content before delete");
        await liveBefore.waitSettled("Important live content before delete");
        await liveBefore.disconnect();
        await relay.pull((apply) => desktopCapture.runRelaySync(apply));
        const commentThreadId = await desktop.sessions.run(
          desktop.workspace,
          async ({ client, workspace: handle }) => {
            const chats = new ChatsLiveAdapter(client, handle, { workspaceId: WORKSPACE });
            const thread = await chats.createThread({
              workspaceId: WORKSPACE,
              title: "Undo review",
              linkedFile: { objectId: page.objectId, pathHint: "notes/undo-me.md" },
            });
            await chats.sendMessage({
              workspaceId: WORKSPACE,
              threadId: thread.id,
              author: { kind: "human", displayName: "Owner" },
              authorUserId: OWNER,
              authorActorKey: null,
              body: "Keep this comment linked after undo.",
            });
            return thread.id;
          },
        );
        await pushDesktop();
        expect(
          await stack.phoneOp<{ threads: Array<{ id: string }> }>("fileChats", {
            path: "notes/undo-me.md",
          }),
        ).toMatchObject({ threads: [expect.objectContaining({ id: commentThreadId })] });

        // Delete the previously live-edited page and verify deleteMomentId + idempotent replay.
        const del = await stack.phoneOp<{
          ok: true;
          path: string;
          objectId: string;
          deleteMomentId: string;
        }>("deleteFile", {
          path: "notes/undo-me.md",
          expectedObjectId: page.objectId,
          requestId: "req-undo-delete",
        });
        expect(del).toEqual({
          ok: true,
          path: "notes/undo-me.md",
          objectId: page.objectId,
          deleteMomentId: expect.any(String),
        });
        expect(
          await stack.phoneOp("deleteFile", {
            path: "notes/undo-me.md",
            expectedObjectId: page.objectId,
            requestId: "req-undo-delete",
          }),
        ).toEqual(del);

        // Restore via restoreDeletedFile: preserves exact objectId, file-comment links, and re-seeds live lineage!
        const restored = await stack.phoneOp<{ ok: true; path: string; objectId: string }>(
          "restoreDeletedFile",
          {
            path: "notes/undo-me.md",
            objectId: page.objectId,
            deleteMomentId: del.deleteMomentId,
            requestId: "req-undo-restore",
          },
        );
        expect(restored).toEqual({ ok: true, path: "notes/undo-me.md", objectId: page.objectId });
        expect(
          await stack.phoneOp<{ threads: Array<{ id: string }> }>("fileChats", {
            path: "notes/undo-me.md",
          }),
        ).toMatchObject({ threads: [expect.objectContaining({ id: commentThreadId })] });

        // Idempotent retry after replica restart returns exact same ok result.
        await stack.restartCopies();
        expect(
          await stack.phoneOp("restoreDeletedFile", {
            path: "notes/undo-me.md",
            objectId: page.objectId,
            deleteMomentId: del.deleteMomentId,
            requestId: "req-undo-restore",
          }),
        ).toEqual(restored);

        // CRITICAL: Restored page immediately opens live on phone with ZERO desktop online and edits cleanly!
        const liveAfter = await stack.openPhoneLive("notes/undo-me.md");
        await liveAfter.editMarkdown("Edited live after restore");
        await liveAfter.waitSettled("Edited live after restore");
        await liveAfter.disconnect();

        // Desktop syncs and sees the restored file + post-restore live edit with exact same objectId and zero conflicts.
        await vi.waitFor(
          async () => {
            await relay.pull((apply) => desktopCapture.runRelaySync(apply));
            expect(await readFile(join(desktopRoot, "notes/undo-me.md"), "utf8")).toContain(
              "Edited live after restore",
            );
          },
          { timeout: REAL_DAEMON_DEADLINE_MS, interval: 100 },
        );
        const restoredDesktopLive = await desktopCapture.openYDocSession({
          path: "notes/undo-me.md",
          contentKind: "richdoc",
          onRemoteUpdate: () => undefined,
        });
        expect(restoredDesktopLive.lineageAtOpen).toBe("existing");
        await restoredDesktopLive.close();
        const desktopResolved = await desktop.sessions.run(
          desktop.workspace,
          async ({ client, workspace: handle }) => {
            const adapter = new VersionedLiveAdapter(client, handle, { workspaceId: WORKSPACE });
            const [res, conflicts] = await Promise.all([
              adapter.resolveFiles({
                workspaceId: WORKSPACE,
                targets: [{ path: "notes/undo-me.md" }],
              }),
              adapter.listTextConflicts({ workspaceId: WORKSPACE }),
            ]);
            return { res: res.results[0], conflicts: conflicts.conflicts };
          },
        );
        expect(desktopResolved.res).toMatchObject({ status: "found", objectId: page.objectId });
        expect(desktopResolved.conflicts).toEqual([]);

        // Sketch (.excalidraw) delete + restore preserves exact objectId and scene JSON.
        const sketchScene = '{"type":"excalidraw","version":2,"elements":[{"id":"box-1"}]}\n';
        const sketchObjId = await desktop.sessions.run(
          desktop.workspace,
          async ({ client, workspace: handle }) =>
            (
              await new VersionedLiveAdapter(client, handle, {
                workspaceId: WORKSPACE,
              }).writeTextFile({
                workspaceId: WORKSPACE,
                versionId: "main",
                path: "sketches/undo.excalidraw",
                text: sketchScene,
                publish: true,
                createOnly: true,
                metadata: { origin: "api" },
              })
            ).object.id,
        );
        await pushDesktop();
        const delSketch = await stack.phoneOp<{
          ok: true;
          path: string;
          objectId: string;
          deleteMomentId: string;
        }>("deleteFile", {
          path: "sketches/undo.excalidraw",
          expectedObjectId: sketchObjId,
          requestId: "req-del-sketch",
        });
        expect(
          await stack.phoneOp("restoreDeletedFile", {
            path: "sketches/undo.excalidraw",
            objectId: sketchObjId,
            deleteMomentId: delSketch.deleteMomentId,
            requestId: "req-restore-sketch",
          }),
        ).toEqual({ ok: true, path: "sketches/undo.excalidraw", objectId: sketchObjId });
        await relay.pull((apply) => desktopCapture.runRelaySync(apply));
        expect(await readFile(join(desktopRoot, "sketches/undo.excalidraw"), "utf8")).toBe(
          sketchScene,
        );

        // Edge case 1: occupied path returns path-exists (never 500).
        const occ = await stack.phoneOp<{ ok: true; path: string; objectId: string }>(
          "createPage",
          {
            path: "notes/occupied.md",
            requestId: "req-occ-1",
          },
        );
        const delOcc = await stack.phoneOp<{
          ok: true;
          path: string;
          objectId: string;
          deleteMomentId: string;
        }>("deleteFile", {
          path: "notes/occupied.md",
          expectedObjectId: occ.objectId,
          requestId: "req-occ-del",
        });
        await stack.phoneOp("createPage", { path: "notes/occupied.md", requestId: "req-occ-2" });
        expect(
          await stack.phoneOp("restoreDeletedFile", {
            path: "notes/occupied.md",
            objectId: occ.objectId,
            deleteMomentId: delOcc.deleteMomentId,
            requestId: "req-occ-restore",
          }),
        ).toMatchObject({ ok: false, refusal: "path-exists" });

        // Edge case 2: unavailable/mismatched deleteMomentId returns restore-unavailable (never 500).
        expect(
          await stack.phoneOp("restoreDeletedFile", {
            path: "notes/occupied.md",
            objectId: occ.objectId,
            deleteMomentId: "nonexistent-moment-id",
            requestId: "req-bad-moment",
          }),
        ).toMatchObject({ ok: false, refusal: "restore-unavailable" });

        // Edge case 3 (B5): stale Undo cannot resurrect an older revision after a later restore, edit, and delete.
        const del2 = await stack.phoneOp<{
          ok: true;
          path: string;
          objectId: string;
          deleteMomentId: string;
        }>("deleteFile", {
          path: "notes/undo-me.md",
          expectedObjectId: page.objectId,
          requestId: "req-undo-delete-2",
        });
        expect(del2.deleteMomentId).not.toBe(del.deleteMomentId);
        expect(
          await stack.phoneOp("restoreDeletedFile", {
            path: "notes/undo-me.md",
            objectId: page.objectId,
            deleteMomentId: del.deleteMomentId,
            requestId: "req-stale-undo",
          }),
        ).toMatchObject({ ok: false, refusal: "restore-unavailable" });

        const pngBytes = new Uint8Array([
          137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82,
        ]);
        const uploaded = await stack.phoneOp<{ ok: true; path: string; objectId: string }>(
          "uploadFile",
          {
            path: "assets/photo.png",
            requestId: "req-e2e-png",
            bytesBase64: Buffer.from(pngBytes).toString("base64"),
          },
        );
        expect(uploaded).toMatchObject({ ok: true, path: "assets/photo.png" });
        await relay.pull((apply) => desktopCapture.runRelaySync(apply));
        expect(new Uint8Array(await readFile(join(desktopRoot, "assets/photo.png")))).toEqual(
          pngBytes,
        );
        const downloaded = await fetch(
          `${stack.origin}/sync/${WORKSPACE}/ops/fileBytes?path=${encodeURIComponent("assets/photo.png")}`,
          { headers: { authorization: `Bearer session:${OWNER}:phone-1` } },
        );
        expect(downloaded.status).toBe(200);
        expect(downloaded.headers.get("content-type")).toBe("application/octet-stream");
        expect(downloaded.headers.get("x-content-type-options")).toBe("nosniff");
        expect(downloaded.headers.get("cache-control")).toBe("private, no-cache");
        expect(downloaded.headers.get("etag")).toMatch(/^"[0-9a-f]{64}"$/);
        expect(new Uint8Array(await downloaded.arrayBuffer())).toEqual(pngBytes);

        const video = randomBytes(10 * 1024 * 1024);
        expect(
          await stack.phoneOp("uploadFile", {
            path: "assets/clip.mp4",
            requestId: "req-e2e-video",
            bytesBase64: video.toString("base64"),
          }),
        ).toMatchObject({ ok: true, path: "assets/clip.mp4" });
        await relay.pull((apply) => desktopCapture.runRelaySync(apply));
        expect((await readFile(join(desktopRoot, "assets/clip.mp4"))).equals(video)).toBe(true);
      },
      4 * REAL_DAEMON_DEADLINE_MS,
    );
  },
);
