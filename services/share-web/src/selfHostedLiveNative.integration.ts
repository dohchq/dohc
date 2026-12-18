import { request as httpRequest } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { chromium, expect as browserExpect } from "@playwright/test";
import { once } from "node:events";
import { createHash, randomUUID } from "node:crypto";
import {
  appendFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve, toNamespacedPath } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { WebSocket } from "ws";
import { getCookies, parseSetCookieHeader } from "better-auth/cookies";
import { Client, Pool } from "pg";
import { expect, it, vi } from "vitest";
import * as Y from "yjs";
import { markdownToYDoc, yDocToMarkdown } from "@dohc/ydoc-projection";
import { createLiveValidationExecutor } from "../../sync-relay/src/liveValidation.js";
import { createLiveRooms } from "../../sync-relay/src/liveRoom.js";
import { readOrdinaryActivationBasis } from "../../sync-relay/src/storage/ordinaryActivationBasis.js";
import { createEngineClient } from "../../../packages/workspace-engine-client/src/daemon/engineClient.js";
import { VersionedLiveAdapter } from "../../../packages/workspace-engine-client/src/versioned/versionedLiveAdapter.js";
import { YdocLiveAdapter } from "../../../packages/workspace-engine-client/src/ydoc/ydocLiveAdapter.js";
import { serveFetchHandler } from "@dohc/service-http";
import { createWorkspaceAuth } from "@dohc/workspace-auth/betterAuth";
import {
  createPhoneCapableAccountSessionResolver,
  createPostgresAccountSessions,
  createSessionActorResolver,
} from "@dohc/workspace-auth/session";
import { createPhonePages } from "../../sync-relay/src/phonePages.js";
import {
  initializeRelayDeployment,
  openRelayDeployment,
} from "../../sync-relay/src/relayDeployment.js";
import { startServiceLiveHost } from "../../sync-relay/src/serviceLiveHost.js";
import { startSelfHostedLiveHost } from "../../sync-relay/src/selfHostedLiveHost.js";
import { authorizeServiceHostReplication } from "../../sync-relay/src/serviceHostCredential.js";
import { createServiceHostReplication } from "../../sync-relay/src/serviceHostReplication.js";
import {
  createServiceHostEnrollmentRoutes,
  serviceHostReadiness,
} from "../../sync-relay/src/serviceHostEnrollmentRoutes.js";
import { selfHostLiveProfile } from "../../sync-relay/src/selfHostLiveProfile.js";
import {
  LIVE_NOTE_START_MAX_MS,
  RECLAIM_RETENTION_MS,
} from "../../sync-relay/src/liveHostingLimits.js";
import { LIVE_MARKDOWN_SEED_MAX_BYTES } from "@dohc/live-session-contract/limits";
import { createSyncRelayHandler } from "../../sync-relay/src/server.js";
import {
  createNamedLiveRoutes,
  createOwnerLiveRoutes,
} from "../../sync-relay/src/namedLiveRoutes.js";
import {
  captureNamedLiveFrameHost,
  captureOwnerLiveFrameHost,
} from "../../sync-relay/src/namedLiveFrameHost.js";
import {
  liveBrowserActor,
  type PersonalLiveContext,
} from "../../sync-relay/src/liveBrowserContext.js";
import { agentAccessCheck } from "../../sync-relay/src/linkAuthority.js";
import type { StorageContext } from "../../sync-relay/src/storage/context.js";
import type { LiveAuthorContext } from "@dohc/live-session-contract/live-authorship";
import {
  OwnerKnownRefusals,
  runNativeOwnerDeliveryPass,
} from "../../../apps/desktop/src/workspaces/nativeOwnerDelivery.js";
import { readyOwnerDeliveryDocuments } from "../../../apps/desktop/src/workspaces/serverOwnerDelivery.js";
import { realDaemonReaderConfig } from "../../../apps/desktop/src/testing/realDaemonWorkspaceSessions.js";
import { createLiveTickets } from "../../sync-relay/src/liveTickets.js";
import { createLinkLiveHttp } from "../../sync-relay/src/linkLiveHttp.js";
import { hashLinkBearer } from "../../sync-relay/src/linkSecurity.js";
import { holderLinkAuthority } from "../../sync-relay/src/liveTickets.test-helper.js";
import { linkRefusalBody } from "@dohc/security-contract/link-refusal";
import { liveNoteStanding } from "../../sync-relay/src/linkRefusal.js";
import { createLiveHostReports } from "../../sync-relay/src/namedLiveHostReports.js";
import { createNamedFrameChanges } from "../../sync-relay/src/liveHostChanges.js";
import { createShareWebApplication } from "./server.js";
import { createLiveGateway } from "./liveGateway.js";
import { createNamedLiveRelayRoute, namedLiveGatewayRequest } from "./namedLiveRelayRoute.js";
import { ensureLocalhostTls } from "./testing/device-control/localhostTls.js";
import {
  createNamedLiveBrowserTransport,
  type NamedLiveBrowserState,
} from "@dohc/ydoc-projection/named-live-browser-transport";

const hash = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

const profile = selfHostLiveProfile();
const frames = profile.frames,
  browserLimits = profile.requests,
  routeLimits = profile.namedLive.transport;
const audience = "https://share.example.test",
  exchangeKey = "native-network-exchange-".repeat(2),
  ticketKey = "native-network-tickets-".repeat(2);
type Manager = ReturnType<typeof createNamedLiveBrowserTransport>;
type Provider = ReturnType<Manager["select"]>;
type BrowserSocket = ReturnType<
  NonNullable<Parameters<typeof createNamedLiveBrowserTransport>[0]["openSocket"]>
>;

function stateWhen(
  provider: Provider,
  condition: (state: NamedLiveBrowserState) => boolean,
): Promise<NamedLiveBrowserState> {
  const current = provider.state();
  if (condition(current)) return Promise.resolve(current);
  if (
    current.status === "quarantined" ||
    current.status === "disconnected" ||
    current.status === "closed"
  ) {
    return Promise.reject(new Error(`Provider retired: ${JSON.stringify(current)}`));
  }
  return new Promise((resolve, reject) => {
    const unsubscribe = provider.subscribe((state) => {
      if (condition(state)) {
        unsubscribe();
        resolve(state);
      } else if (
        state.status === "quarantined" ||
        state.status === "disconnected" ||
        state.status === "closed"
      ) {
        unsubscribe();
        reject(new Error(`Provider retired: ${JSON.stringify(state)}`));
      }
    });
  });
}
// A remote edit changes the doc without changing the provider's state.
function docWhen(doc: Y.Doc, condition: () => boolean): Promise<void> {
  if (condition()) return Promise.resolve();
  return new Promise((resolve) => {
    const check = () => {
      if (!condition()) return;
      doc.off("update", check);
      resolve();
    };
    doc.on("update", check);
  });
}
// Preserve the logical HTTPS origin and real cookie while using owned loopback I/O.
// This executes the production adapter but does not exercise browser UI or TLS.
async function browserRequest(
  port: number,
  path: string,
  init: RequestInit = {},
  cookie?: string,
): Promise<Response> {
  return new Promise((resolve, reject) => {
    const request = httpRequest(
      `http://127.0.0.1:${port}${path}`,
      {
        method: init.method ?? "GET",
        signal: init.signal ?? undefined,
        headers: {
          ...Object.fromEntries(new Headers(init.headers)),
          host: new URL(audience).host,
          origin: audience,
          "sec-fetch-site": "same-origin",
          ...(cookie ? { cookie } : {}),
        },
      },
      (response) => {
        const bytes: Buffer[] = [];
        response.on("data", (chunk) => bytes.push(Buffer.from(chunk)));
        response.once("end", () => {
          const headers = new Headers();
          for (let index = 0; index < response.rawHeaders.length; index += 2)
            headers.append(response.rawHeaders[index]!, response.rawHeaders[index + 1]!);
          resolve(new Response(Buffer.concat(bytes), { status: response.statusCode, headers }));
        });
        response.once("error", reject);
      },
    );
    request.once("error", reject);
    request.end(init.body);
  });
}

const harness = vi.hoisted(() => ({
  relayUrl: "",
  holdAdoption: true,
  committed: undefined as undefined | (() => void),
  failed: undefined as undefined | ((error: Error) => void),
  // A reply the engine sent that its caller never receives: the first one for `method` that `when` accepts.
  // The service host runs one engine request at a time, so it waits until the daemon stops.
  withhold: undefined as
    | undefined
    | {
        method: string;
        when(result: Record<string, any>): boolean;
        held(result: Record<string, any>): void;
      },
  // The reply to the next live application the engine completes, held until `release` or until its caller gives up.
  holdApplication: undefined as undefined | { applied(): void; release: Promise<void> },
  // Methods whose requests fail before they reach the engine.
  unreachable: new Set<string>(),
  // While set, each push is answered as though nothing were left to push, and never reaches the engine.
  unpublished: false,
  onRequest: undefined as undefined | ((method: string, params: unknown) => Promise<void> | void),
  onReply: undefined as undefined | ((method: string, params: unknown) => Promise<void> | void),
  // While set, the owner's pushes reach the relay naming no seed, as an older engine or sync enrolment sends a base.
  unnamedSeeds: false,
  // The service host's hosted pull replies, in order.
  pulls: [] as Record<string, any>[],
  // The engine's replies to releasing a retiring activation, in order, including one withheld.
  releases: [] as Record<string, any>[],
  transforms: [] as { from: string; to: string; insecureLoopbackForTests: true }[],
  captures: [] as { activationId: string; requestedActivationId?: string; source: unknown }[],
  tracePath: "",
  calls: [] as {
    method: string;
    status: "started" | "complete" | "failed";
    message?: string;
    code?: string;
  }[],
}));
vi.mock("../../../packages/workspace-engine-client/src/daemon/index.js", async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import("../../../packages/workspace-engine-client/src/daemon/index.js")
    >();
  return {
    ...actual,
    createEngineClient: async (options: Parameters<typeof actual.createEngineClient>[0]) => {
      const configPath = options.env?.DOHC_ENGINE_LIVE_HOST_CONFIG;
      // The service host starts empty and attaches each workspace with its relay, so the loopback rewrite applies to the attach request.
      const loopback = (workspace: { relay: { baseUrl: string } }) => {
        const destination = new URL(harness.relayUrl);
        expect(destination.protocol).toBe("http:");
        expect(destination.hostname).toBe("127.0.0.1");
        expect(
          destination.username + destination.password + destination.search + destination.hash,
        ).toBe("");
        expect(workspace.relay.baseUrl).toBe("https://service-activation-relay.example.test");
        harness.transforms.push({
          from: workspace.relay.baseUrl,
          to: destination.origin,
          insecureLoopbackForTests: true,
        });
        return {
          ...workspace,
          relay: {
            ...workspace.relay,
            baseUrl: destination.origin,
            allowInsecureLoopbackForTests: true,
          },
        };
      };
      // A held reply or request waits until its caller gives up, as a lost one does.
      const untilAborted = (signal: AbortSignal | undefined) =>
        new Promise<never>((_resolve, reject) => {
          if (signal?.aborted) {
            reject(signal.reason);
            return;
          }
          signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
        });
      if (configPath) expect(JSON.parse(readFileSync(configPath, "utf8")).workspaces).toEqual([]);
      const client = await actual.createEngineClient(options);
      if (!configPath) return client;
      const capture = client.captureOwnerActivation.bind(client),
        adopt = client.sendLiveOwnerAdoption.bind(client),
        apply = client.sendLiveApplication.bind(client);
      async function trace<T>(method: string, operation: () => Promise<T>): Promise<T> {
        const record = (status: "started" | "complete" | "failed", error?: unknown) => {
          const wire = error as { wireError?: { code?: string }; code?: string } | undefined;
          harness.calls.push({
            method,
            status,
            ...(error instanceof Error
              ? { message: error.message, code: wire?.wireError?.code ?? wire?.code ?? "" }
              : {}),
          });
          writeFileSync(
            harness.tracePath,
            JSON.stringify(
              { calls: harness.calls, transforms: harness.transforms, captures: harness.captures },
              null,
              2,
            ),
          );
        };
        record("started");
        try {
          const result = await operation();
          record("complete");
          return result;
        } catch (error) {
          record("failed", error);
          const wire = (error as { wireError?: { code: string; retry: string } })?.wireError;
          if (wire && wire.retry !== "afterBackoff")
            harness.failed?.(
              new Error(`Service activation RPC ${method} failed: ${wire.code}`, { cause: error }),
            );
          throw error;
        }
      }
      return new Proxy(client, {
        get(target, property) {
          if (property === "sendRequest")
            return async (...args: Parameters<typeof client.sendRequest>) => {
              const method = args[0].method;
              if (method === "liveApplication.attachWorkspace")
                args[0] = {
                  ...args[0],
                  params: loopback(args[0].params as { relay: { baseUrl: string } }),
                };
              const response = await trace(method, async () => {
                await harness.onRequest?.(method, args[0].params);
                if (harness.unreachable.has(method))
                  throw new Error(`${method} did not reach the engine.`);
                if (harness.unpublished && method === "sync.push") {
                  return {
                    id: args[0].id,
                    result: {
                      status: "complete",
                      pushed: 0,
                      hasMore: false,
                      ownerAdmissionPending: [],
                      sharingDeclined: [],
                    },
                  };
                }
                return client.sendRequest(...args);
              });
              const result = response.result as Record<string, any>,
                withheld = harness.withhold;
              await harness.onReply?.(method, args[0].params);
              if (method === "sync.pullHosted") harness.pulls.push(result);
              if (method === "liveApplication.releaseActivation") harness.releases.push(result);
              if (withheld?.method === method && withheld.when(result)) {
                harness.withhold = undefined;
                withheld.held(result);
                await untilAborted(args[1]);
              }
              return response;
            };
          if (property === "captureOwnerActivation")
            return async (...args: Parameters<typeof capture>) => {
              const result = await trace("captureOwnerActivation", () => capture(...args));
              harness.captures.push({
                activationId: result.activationId,
                requestedActivationId: args[4],
                source: result.source,
              });
              return result;
            };
          if (property === "sendLiveApplication")
            return async (...args: Parameters<typeof apply>) => {
              const result = await trace("sendLiveApplication", () => apply(...args)),
                held = harness.holdApplication;
              if (held) {
                harness.holdApplication = undefined;
                held.applied();
                await Promise.race([held.release, untilAborted(args[2])]);
              }
              return result;
            };
          if (property === "sendLiveOwnerAdoption")
            return async (...args: Parameters<typeof adopt>) => {
              const result = await adopt(...args);
              if (harness.holdAdoption) {
                harness.holdAdoption = false;
                harness.committed?.();
                await untilAborted(args[3]!);
              }
              return result;
            };
          const value = Reflect.get(target, property, target);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
    },
  };
});

function proofInputs() {
  const executable = process.env.DOHC_SERVICE_HOST_PROOF_BINARY
    ? resolve(process.env.DOHC_SERVICE_HOST_PROOF_BINARY)
    : undefined;
  const expectedHash = process.env.DOHC_SERVICE_HOST_PROOF_SHA256?.toLowerCase(),
    output = process.env.DOHC_SERVICE_HOST_PROOF_OUTPUT;
  if (!executable || !expectedHash || !output)
    throw new Error("Pinned service activation binary, digest, and output are required.");
  const connectionString = process.env.POSTGRES_URL;
  if (!connectionString || process.env.DOHC_REQUIRE_POSTGRES !== "1")
    throw new Error("Explicit Postgres proof inputs are required.");
  expect(hash(readFileSync(executable))).toBe(expectedHash);
  mkdirSync(output, { recursive: true });
  return { executable, expectedHash, output, connectionString };
}

it("enrolls a self-hosted document, resumes native activation, and publishes owner and named edits", async () => {
  const { executable, expectedHash, output, connectionString } = proofInputs();
  const root = mkdtempSync(join(resolve(output), "self-host-live-")),
    hostRoot = join(root, "service"),
    ownerRoot = join(root, "owner");
  let workspace = hostRoot;
  harness.tracePath = join(root, "service-rpc-trace.json");
  mkdirSync(workspace);
  mkdirSync(ownerRoot);
  mkdirSync(join(ownerRoot, "docs"));
  writeFileSync(join(ownerRoot, "docs/a.md"), "Hello\n");
  const schema = `service_activation_${randomUUID().replaceAll("-", "")}`;
  // A 2 s connect to a healthy Postgres can time out under the full gate.
  const admin = new Client({ connectionString, connectionTimeoutMillis: 30_000 });
  const pool = new Pool({
    connectionString,
    options: `-c search_path=${schema}`,
    connectionTimeoutMillis: 30_000,
  });
  let schemaCreated = false,
    active: Awaited<ReturnType<typeof startServiceLiveHost>> | undefined;
  let supervisor: Awaited<ReturnType<typeof startSelfHostedLiveHost>> | undefined;
  let enrollment: ReturnType<typeof createServiceHostEnrollmentRoutes> | undefined;
  let owner: Awaited<ReturnType<typeof createEngineClient>> | undefined;
  let peer: Awaited<ReturnType<typeof createEngineClient>> | undefined;
  let deployment: ReturnType<typeof openRelayDeployment> | undefined;
  const closes: (() => Promise<void>)[] = [],
    sockets: WebSocket[] = [],
    providers: Provider[] = [],
    upgrades: Promise<void>[] = [];
  const ownerDoc = markdownToYDoc("Hello"),
    results: Record<string, unknown> = {};
  try {
    await admin.connect();
    await admin.query(`CREATE SCHEMA "${schema}"`);
    schemaCreated = true;
    for (const migration of ["0001_better_auth.sql", "0007_session_client_kind.sql"])
      await pool.query(
        readFileSync(
          new URL(
            `../../../packages/workspace-postgres/src/db/migrations/${migration}`,
            import.meta.url,
          ),
          "utf8",
        ),
      );
    const authOptions = {
      pool,
      baseURL: "https://auth.example.test",
      secret: "service-activation-proof-secret-at-least-32-characters",
      trustedOrigins: [audience],
      sendEmail: async () => undefined,
    };
    const auth = createWorkspaceAuth(authOptions),
      relayAuth = createWorkspaceAuth(authOptions),
      password = "service-activation-proof-password";
    const ownerUser = (
      await auth.api.signUpEmail({ body: { email: "owner@example.test", password, name: "Owner" } })
    ).user;
    const namedUser = (
      await auth.api.signUpEmail({ body: { email: "named@example.test", password, name: "Named" } })
    ).user;
    const bearer = (await auth.api.signInEmail({ body: { email: ownerUser.email, password } }))
      .token;
    const authHttp = serveFetchHandler({
      handler: (request) => auth.handler(request),
      maxBodyBytes: () => 8192,
      oversized: () => new Response(null, { status: 404 }),
      failure: () => new Response(null, { status: 500 }),
    });
    authHttp.listen(0, "127.0.0.1");
    await once(authHttp, "listening");
    closes.push(() => new Promise<void>((done) => authHttp.close(() => done())));
    const authUrl = `http://127.0.0.1:${(authHttp.address() as { port: number }).port}`;
    const configPath = join(root, "deployment.json");
    initializeRelayDeployment({
      configPath,
      relayPath: join(root, "relay/relay.sqlite"),
      continuityDirectory: join(root, "continuity"),
    });
    deployment = openRelayDeployment(configPath, {
      liveTickets: {
        retainedTicketsPerPrincipalGrant: 4,
        expiredTicketCleanupBatchSize: 2,
        now: Date.now,
      },
    });
    const relayRead = new DatabaseSync(join(root, "relay/relay.sqlite"), { readOnly: true });
    closes.push(async () => relayRead.close());
    const profile = selfHostLiveProfile();
    const validation = createLiveValidationExecutor();
    closes.push(() => validation.close());
    const { storage, history } = deployment,
      frameChanges = createNamedFrameChanges(profile.namedLive.maxListeners),
      validate = validation.validator(profile.validation);
    const resolveActor = createSessionActorResolver(relayAuth);
    const serviceReplication = createServiceHostReplication({
      activity: { followLog() {} },
      storage,
      prefix: "dohc-service-v1.",
      hostedFeed: true,
      authorize: (input) =>
        authorizeServiceHostReplication(storage, {
          key: Buffer.from(ticketKey),
          namespace: history.namespace,
          ...input,
        }),
    });
    let routes: ReturnType<typeof createNamedLiveRoutes> | undefined;
    const relayApp = createSyncRelayHandler({
      storage,
      shareWebOrigin: audience,
      relayExchangeKey: exchangeKey,
      resolveActor: createSessionActorResolver(relayAuth),
      namedBrowserSessionLimits: profile.browserSessions,
    });
    const relayHttp = serveFetchHandler({
      handler: (request) =>
        request.headers.get("authorization")?.startsWith("Bearer dohc-service-v1.")
          ? serviceReplication(request)
          : new URL(request.url).pathname.endsWith("/live-host")
            ? enrollment!(request)
            : new URL(request.url).pathname === "/sync/live/named-tickets"
              ? routes!.handle(request)
              : relayApp(request),
      maxBodyBytes: () => 8_000_000,
      oversized: () => new Response(null, { status: 404 }),
      failure: () => new Response(null, { status: 500 }),
    });
    relayHttp.listen(0, "127.0.0.1");
    await once(relayHttp, "listening");
    closes.push(() => new Promise<void>((done) => relayHttp.close(() => done())));
    const relayUrl = `http://127.0.0.1:${(relayHttp.address() as { port: number }).port}`;
    harness.relayUrl = relayUrl;
    const ownerConfigPath = join(root, "owner-ingress.json");
    writeFileSync(ownerConfigPath, JSON.stringify(profile.nativeIngress));
    owner = await createEngineClient({
      command: executable,
      authToken: randomUUID(),
      protocolVersion: 2,
      capabilities: ["core", "blobs"],
      connectTimeoutMs: 30000,
      onStderr: (value) => appendFileSync(join(root, "owner-stderr.log"), value),
      privateLiveApplication: profile.nativeClient,
      env: {
        ...process.env,
        DOHC_ENGINE_LIVE_HOST_CONFIG: undefined,
        DOHC_ENGINE_OWNER_HOST_CONFIG: ownerConfigPath,
      },
    });
    let requestId = 1;
    const opened = await owner.sendRequest({
      id: requestId++,
      method: "workspace.open",
      params: {
        rootDir: ownerRoot,
        workspaceId: "workspace",
        captureMode: "none",
        relay: { baseUrl: relayUrl, bearerToken: bearer, allowInsecureLoopbackForTests: true },
      },
      deadlineMs: 30000,
    });
    let handle = (opened.result as { workspace: string }).workspace;
    async function rpc(method: string, params: Record<string, any>, idempotencyKey?: string) {
      try {
        return (
          await owner!.sendRequest({
            id: requestId++,
            workspace: handle,
            method,
            params,
            deadlineMs: 30000,
            ...(idempotencyKey === undefined ? {} : { idempotencyKey }),
          })
        ).result as Record<string, any>;
      } catch (cause) {
        throw new Error(`Service proof source RPC failed: ${method}`, { cause });
      }
    }
    results.claim = await rpc("sync.claim", { workspaceId: "workspace" });
    const mainVersionId = (await rpc("versions.ensureMain", {})).id as string;
    async function push() {
      const pages: Record<string, any>[] = [];
      for (let page = 0; page < 8; page++) {
        const result = await rpc("sync.push", { workspaceId: "workspace" });
        pages.push(result);
        expect(result.status).toBe("complete");
        expect(result.refusals).toEqual([]);
        expect(result.sharingDeclined).toEqual([]);
        expect(result.ownerAdmissionPending).toEqual([]);
        if (!result.hasMore) return pages;
      }
      throw new Error("Owner push exceeded its eight-page bound.");
    }
    results.ownerEnrollmentPush = await push();
    const written = await rpc(
      "versionedText.write",
      {
        workspaceId: "workspace",
        versionId: mainVersionId,
        path: "docs/a.md",
        text: "Hello\n",
        origin: "api",
      },
      randomUUID(),
    );
    const objectId = written.object.id as string;
    expect(typeof objectId).toBe("string");
    const editor = await rpc("ydoc.open", {
      versionId: mainVersionId,
      path: "docs/a.md",
      expectedObjectId: objectId,
      contentKind: "richdoc",
    });
    expect(editor.seedContent).toBe("Hello\n");
    const baseline = Y.encodeStateAsUpdate(ownerDoc),
      lineageClaimId = hash(baseline),
      document = { workspaceId: "workspace", mainVersionId, objectId, lineageClaimId };
    const seeded = await rpc("ydoc.recordUpdate", {
      sessionId: editor.sessionId,
      updateBase64: Buffer.from(baseline).toString("base64"),
      seed: true,
      expectedLineageClaimId: editor.lineageClaimId,
    });
    const vector = Y.encodeStateVector(ownerDoc);
    ownerDoc.getMap("frontmatter").set("beforeActivation", "ordinary-owner");
    await rpc("ydoc.recordUpdate", {
      sessionId: editor.sessionId,
      updateBase64: Buffer.from(Y.encodeStateAsUpdate(ownerDoc, vector)).toString("base64"),
      expectedLineageClaimId: seeded.lineageClaimId,
    });
    await rpc("ydoc.settle", { sessionId: editor.sessionId });
    await rpc("ydoc.close", { sessionId: editor.sessionId });
    results.initialPush = await push();
    expect(storage.workspaces.isOwnedBy("workspace", ownerUser.id)).toBe(true);
    expect(
      relayRead.prepare("SELECT COUNT(*) AS count FROM sync_relay_live_documents").get()!.count,
    ).toBe(0);
    storage.createShare({
      share: {
        shareId: "share",
        workspaceId: "workspace",
        granterUserId: ownerUser.id,
        selectorJson: JSON.stringify({ paths: ["docs"], versionId: null }),
        createdAtMs: Date.now(),
      },
      grant: {
        grantId: "grant",
        shareId: "share",
        principalKind: "user",
        principalUserId: namedUser.id,
        principalEmail: null,
        access: "edit",
        generation: 1,
        status: "active",
        createdAtMs: Date.now(),
        revokedAtMs: null,
        parentGrantId: null,
      },
    });
    const identity = storage.getWorkspaceBootstrap("workspace").identity;
    if (!identity) throw new Error("Ordinary source owner did not establish a relay identity.");
    workspace = join(
      hostRoot,
      hash(
        Buffer.from(
          JSON.stringify([
            "hosted-v1",
            history.namespace,
            "workspace",
            identity.replicationEpoch,
            identity.streamIdentity,
          ]),
        ),
      ),
    );
    async function startSupervisor() {
      supervisor = await startSelfHostedLiveHost({
        trustedAccount: (accountId: string) => ({ accountId, name: accountId }),
        storage,
        history,
        frameChanges,
        root: hostRoot,
        engineExecutable: executable!,
        relayOrigin: "https://service-activation-relay.example.test",
        key: Buffer.from(ticketKey),
        onError: (error) => {
          harness.failed?.(error instanceof Error ? error : new Error(String(error)));
        },
      });
      enrollment = createServiceHostEnrollmentRoutes({
        storage,
        history,
        host: supervisor,
        resolveActor,
      });
      await vi.waitFor(
        () => {
          active = supervisor!.current();
          expect(active).toBeDefined();
        },
        { timeout: 30000 },
      );
    }
    let committed!: () => void;
    const adoptionCommitted = new Promise<void>((resolve) => {
      committed = resolve;
    });
    harness.committed = committed;
    const activationFailed = new Promise<Error>((resolve) => {
      harness.failed = resolve;
    });
    await startSupervisor();
    const activationOutcome = await Promise.race([adoptionCommitted, activationFailed]);
    if (activationOutcome instanceof Error) throw activationOutcome;
    const pending = storage
      .createServiceActivationStore(history)
      .read("workspace", "docs/a.md", 1_000_000)!;
    expect(pending).not.toBeNull();
    expect(pending.completed).toBe(false);
    expect(readFileSync(join(workspace, "docs/a.md"), "utf8")).toBe(yDocToMarkdown(ownerDoc));
    const firstConnectionId = active!.coordinate.connectionId;
    await supervisor!.close();
    supervisor = undefined;
    active = undefined;
    expect(
      storage.createServiceActivationStore(history).read("workspace", "docs/a.md", 1_000_000)!
        .activationId,
    ).toBe(pending.activationId);
    await startSupervisor();
    expect(active!.coordinate.connectionId).not.toBe(firstConnectionId);
    await vi.waitFor(
      () =>
        expect(
          storage.createServiceActivationStore(history).read("workspace", "docs/a.md", 1_000_000)
            ?.completed,
        ).toBe(true),
      { timeout: 30000 },
    );
    const completed = storage
      .createServiceActivationStore(history)
      .read("workspace", "docs/a.md", 1_000_000)!;
    expect(completed.activationId).toBe(pending.activationId);
    expect(completed.source).toEqual(pending.source);
    expect(
      harness.captures.filter((row) => row.requestedActivationId === pending.activationId).length,
    ).toBeGreaterThan(0);
    expect(new Set(harness.captures.map((row) => row.activationId))).toEqual(
      new Set([pending.activationId]),
    );
    results.activation = {
      activationId: pending.activationId,
      source: pending.source,
      resumedConnectionId: active!.coordinate.connectionId,
      firstConnectionId,
      completed: true,
    };
    const captureNative = (...args: Parameters<NonNullable<typeof active>["captureNative"]>) =>
      active!.captureNative(...args);
    const tickets = createLiveTickets({
      storage,
      audience,
      key: ticketKey,
      hostReports: createLiveHostReports({ storage, captureNative }),
    });
    routes = createNamedLiveRoutes({
      kind: "named",
      storage,
      hosts: new Set([new URL(relayUrl).host]),
      publicOrigin: audience,
      exchangeKey,
      frames,
      limits: routeLimits,
      bounds: profile.namedLive.host,
      validate,
      sessions: { resolve: relayApp.resolveNamedBrowserSession },
      tickets,
      captureNative,
    });
    closes.push(async () => routes!.close());
    const ownerRoutes = createOwnerLiveRoutes({
      storage,
      hosts: new Set([new URL(relayUrl).host]),
      publicOrigin: audience,
      exchangeKey,
      frames: profile.frames,
      limits: profile.namedLive.transport,
      bounds: profile.namedLive.host,
      validate,
      resolveAccountSession: createPhoneCapableAccountSessionResolver(relayAuth),
      captureNative,
    });
    closes.push(async () => ownerRoutes.close());
    relayHttp.on("upgrade", (request, socket, head) => {
      upgrades.push(
        new URL(request.url!, relayUrl).pathname.endsWith("/live/owner")
          ? ownerRoutes.handleUpgrade(request, socket, head)
          : routes!.handleUpgrade(request, socket, head),
      );
    });
    const application = createShareWebApplication({
      relayUrl,
      publicRelayUrl: audience,
      relayExchangeKey: exchangeKey,
      publicHosts: new Set([new URL(audience).host]),
      accountAuth: { publicOrigin: audience, upstreamUrl: authUrl },
      namedBrowserSessionLimits: browserLimits,
      namedLiveTickets: true,
    });
    const gateway = createLiveGateway({
      publicOrigin: audience,
      publicHosts: new Set([new URL(audience).host]),
      limits: profile.gateway,
      resolveSession: async (request, discriminator, signal) => {
        const authenticated = namedLiveGatewayRequest(request, audience, signal);
        return authenticated
          ? application.resolveNamedBrowserSession(authenticated, discriminator)
          : null;
      },
      openHostRoute: createNamedLiveRelayRoute({
        relayUrl,
        publicOrigin: audience,
        exchangeKey,
        handshakeTimeoutMs: 30000,
      }),
    });
    const publicHttp = serveFetchHandler({
      handler: application.handle,
      maxBodyBytes: () => 8192,
      oversized: () => new Response(null, { status: 404 }),
      failure: () => new Response(null, { status: 500 }),
    });
    publicHttp.on("upgrade", (request, socket, head) => {
      upgrades.push(gateway.handleUpgrade(request, socket, head));
    });
    publicHttp.listen(0, "127.0.0.1");
    await once(publicHttp, "listening");
    closes.push(() => new Promise<void>((done) => publicHttp.close(() => done())));
    closes.push(async () => gateway.close());
    const port = (publicHttp.address() as { port: number }).port;
    const signedIn = await browserRequest(port, "/api/account/sign-in", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: namedUser.email, password }),
    });
    expect(signedIn.status).toBe(200);
    const cookieName = getCookies({ baseURL: audience }).sessionToken.name,
      cookieLine = signedIn.headers
        .getSetCookie()
        .find((value) => value.startsWith(`${cookieName}=`))!;
    expect(parseSetCookieHeader(cookieLine).get(cookieName)).toMatchObject({
      secure: true,
      httponly: true,
      samesite: "lax",
    });
    const cookie = cookieLine.split(";", 1)[0]!;
    const browserTransport = (recordingContext?: () => LiveAuthorContext) =>
      createNamedLiveBrowserTransport({
        publicOrigin: audience,
        ...(recordingContext ? { recordingContext } : {}),
        limits: profile.editor,
        fetch: (input, init) => {
          const url = new URL(input instanceof Request ? input.url : input.toString());
          expect(url.origin).toBe(audience);
          return browserRequest(port, url.pathname + url.search, init, cookie);
        },
        openSocket: (input, protocols) => {
          const url = new URL(input);
          expect(url.origin).toBe(audience.replace("https:", "wss:"));
          const socket = new WebSocket(
            `ws://127.0.0.1:${port}${url.pathname}${url.search}`,
            protocols,
            {
              headers: { host: new URL(audience).host, origin: audience, cookie },
              perMessageDeflate: false,
            },
          );
          sockets.push(socket);
          socket.on("error", () => undefined);
          socket.once("unexpected-response", (_request, response) => {
            response.resume();
            socket.terminate();
          });
          return socket as unknown as BrowserSocket;
        },
      });
    // The baseline named client sends no recording context.
    const manager = browserTransport();
    const provider = manager.select({
      accountId: namedUser.id,
      workspaceId: "named:grant",
      grantId: "grant",
      objectId,
    });
    providers.push(provider);
    await provider.reconnect();
    await stateWhen(provider, (state) => state.status === "live");
    expect(yDocToMarkdown(provider.doc)).toBe(yDocToMarkdown(ownerDoc));
    const discovered = await fetch(`${relayUrl}/sync/workspace/live-host`, {
      headers: { authorization: `Bearer ${bearer}` },
    });
    expect(discovered.status).toBe(200);
    const ownerTarget = readyOwnerDeliveryDocuments(await discovered.json(), "workspace")[0]!;
    expect(ownerTarget).toBeDefined();
    const refusals = new OwnerKnownRefusals();
    const runOwnerPass = () =>
      runNativeOwnerDeliveryPass({
        client: owner!,
        workspaceHandle: handle,
        document: ownerTarget,
        config: {
          ...profile.owner,
          nativeConfigPath: ownerConfigPath,
          relayUrl,
          documents: [ownerTarget],
        },
        refusals,
        signal: AbortSignal.timeout(30_000),
        bearer,
        accountId: ownerUser.id,
        assertCurrent() {
          expect(owner).toBeDefined();
        },
      });
    expect(["empty", "acknowledged"]).toContain(await runOwnerPass());
    const nativeRequest = () => ({ id: 0, workspace: handle, deadlineMs: 30_000 });
    const target = {
      binding: ownerTarget.binding,
      relayDatabaseNamespace: ownerTarget.relayDatabaseNamespace,
    };
    const prepared = await owner!.ownerYDocPrepareEnrollment(nativeRequest(), target);
    if (prepared.status !== "observed")
      throw new Error("Owner delivery did not enroll its native draft.");
    const local = await owner!.ownerYDocOpenDraft(nativeRequest(), {
      binding: ownerTarget.binding,
      expectedRevision: prepared.draft.revision,
    });
    const concurrentOwner = new Y.Doc();
    Y.applyUpdate(concurrentOwner, local.initialUpdate);
    const beforeOwnerVector = Y.encodeStateVector(concurrentOwner);
    concurrentOwner.getMap("frontmatter").set("ownerConcurrent", "survives-restart");
    await owner!.ownerYDocAppendDraft(nativeRequest(), {
      binding: ownerTarget.binding,
      expectedRevision: local.draft.revision,
      appendKey: "self-host-owner-concurrent",
      updateBytes: Y.encodeStateAsUpdate(concurrentOwner, beforeOwnerVector),
    });
    concurrentOwner.destroy();
    owner!.close();
    await owner!.waitForExit();
    owner = await createEngineClient({
      command: executable,
      authToken: randomUUID(),
      protocolVersion: 2,
      capabilities: ["core", "blobs"],
      connectTimeoutMs: 30000,
      onStderr: (value) => appendFileSync(join(root, "owner-stderr.log"), value),
      privateLiveApplication: profile.nativeClient,
      env: {
        ...process.env,
        DOHC_ENGINE_LIVE_HOST_CONFIG: undefined,
        DOHC_ENGINE_OWNER_HOST_CONFIG: ownerConfigPath,
      },
    });
    const reopenedOwner = await owner.sendRequest({
      id: requestId++,
      method: "workspace.open",
      params: {
        rootDir: ownerRoot,
        workspaceId: "workspace",
        captureMode: "none",
        relay: { baseUrl: relayUrl, bearerToken: bearer, allowInsecureLoopbackForTests: true },
      },
      deadlineMs: 30000,
    });
    handle = (reopenedOwner.result as { workspace: string }).workspace;
    const beforeNamedCursor = provider.state().lastApplied?.journalCursor ?? 0;
    expect(
      provider.edit(() => provider.doc.getMap("frontmatter").set("named", "after-service-resume")),
    ).toBe(true);
    const ack = (
      await stateWhen(
        provider,
        (state) =>
          (state.lastApplied?.journalCursor ?? 0) > beforeNamedCursor && state.pendingUpdates === 0,
      )
    ).lastApplied!;
    results.namedAck = ack;
    expect(await runOwnerPass()).toBe("acknowledged");
    // The pass ends at the room's receipt, before the room sends the edit on.
    await docWhen(
      provider.doc,
      () => provider.doc.getMap("frontmatter").get("ownerConcurrent") === "survives-restart",
    );
    const beforeIdleCursor = provider.state().lastApplied?.journalCursor ?? 0;
    expect(
      provider.edit(() =>
        provider.doc.getMap("frontmatter").set("idleOwnerPull", "recipient-only"),
      ),
    ).toBe(true);
    const finalAck = (
      await stateWhen(
        provider,
        (state) =>
          (state.lastApplied?.journalCursor ?? 0) > beforeIdleCursor && state.pendingUpdates === 0,
      )
    ).lastApplied!;
    expect(await runOwnerPass()).toBe("empty");
    const accepted = await owner!.ownerYDocPrepareEnrollment(nativeRequest(), target);
    if (accepted.status !== "observed") throw new Error("Owner draft disappeared after restart.");
    const acceptedDraft = await owner!.ownerYDocOpenDraft(nativeRequest(), {
      binding: ownerTarget.binding,
      expectedRevision: accepted.draft.revision,
    });
    const acceptedDoc = new Y.Doc();
    Y.applyUpdate(acceptedDoc, acceptedDraft.initialUpdate);
    expect(yDocToMarkdown(acceptedDoc)).toBe(yDocToMarkdown(provider.doc));
    acceptedDoc.destroy();
    results.ownerDelivery = {
      restartPreservedDraft: true,
      concurrentOwnerAndNamedEditsMerged: true,
      idleOwnerPulledRecipientEdit: true,
      finalCursor: finalAck.journalCursor,
    };
    const binding = storage.resolveCurrentLiveDocumentBinding({
      document,
      actor: { kind: "owner", userId: ownerUser.id },
    });
    if (binding.kind !== "current") throw new Error("Activated binding is unavailable.");
    const capture = await active!.captureNative(binding.binding);
    // The read always reports a replay. The save's own answer may come from its apply (false on a first
    // apply) or, when a pass applied the row first, from this read, so the test cannot pin either.
    expect(
      await capture.client.readLiveApplicationAck(
        {
          id: capture.nextRequestId(),
          workspace: capture.workspace,
          registrationId: capture.registrationId,
          deadlineMs: capture.deadlineMs,
        },
        { deliveryId: ack.deliveryId, updateDigest: ack.updateDigest },
      ),
    ).toEqual({ ...ack, applicationReplayed: true });
    const settled = await active!.settle(document);
    const expected = yDocToMarkdown(provider.doc);
    expect(readFileSync(join(workspace, "docs/a.md"), "utf8")).toBe(expected);
    type AuditSettlement = {
      record: {
        settlementId: string;
        momentId: string;
        previousCursor: number;
        terminalCursor: number;
        markdownDigest: string;
        binding: {
          workspaceId: string;
          mainVersionId: string;
          objectId: string;
          lineageClaimId: string;
        };
      };
    };
    // This document's audit settlements, newest first.
    const auditSettlements = () =>
      relayRead
        .prepare(
          "SELECT payload_json FROM sync_relay_log WHERE workspace_id=? AND op_kind='live.audit.settlement' ORDER BY relay_seq DESC",
        )
        .all("workspace")
        .map((row) => JSON.parse(String(row.payload_json)) as AuditSettlement)
        .filter(
          ({ record }) =>
            record?.binding?.workspaceId === document.workspaceId &&
            record?.binding?.mainVersionId === mainVersionId &&
            record?.binding?.objectId === objectId &&
            record?.binding?.lineageClaimId === lineageClaimId,
        );
    const baselineSettlement = await vi.waitFor(
      () => {
        const settlement = auditSettlements().find(
          ({ record }) =>
            record.terminalCursor === finalAck.journalCursor &&
            record.markdownDigest === hash(Buffer.from(expected)),
        );
        expect(settlement).toBeDefined();
        return settlement!;
      },
      { timeout: 30000 },
    );
    const settledMomentId = baselineSettlement.record.momentId;
    // A proof-backed moment carries no client authors. Its settlement reference
    // is the audit settlement itself. The relay records the accepted admission
    // and the authors it derived from admitted first-seen content beside it.
    const publication = (settlement: AuditSettlement, admitted: readonly unknown[]) =>
      vi.waitFor(
        () => {
          const rows = relayRead
            .prepare(
              "SELECT payload_json,admitted_author_snapshot_json,settlement_admission_json FROM sync_relay_log WHERE workspace_id=? AND op_kind='moment.append'",
            )
            .all("workspace")
            .filter(
              (row) => JSON.parse(String(row.payload_json)).momentId === settlement.record.momentId,
            );
          expect(rows).toHaveLength(1);
          const payload = JSON.parse(String(rows[0]!.payload_json));
          expect(Object.hasOwn(payload, "authors")).toBe(false);
          expect(Object.hasOwn(payload, "attributionUnavailable")).toBe(false);
          expect(payload.settlementReference).toEqual(settlement);
          expect(JSON.parse(String(rows[0]!.settlement_admission_json))).toEqual({
            status: "accepted",
            settlementId: settlement.record.settlementId,
          });
          expect(JSON.parse(String(rows[0]!.admitted_author_snapshot_json))).toEqual(admitted);
        },
        { timeout: 30000 },
      );
    // None of these edits sent recording context. The relay credits no person,
    // agent, grant or automation for content that declared none. It admits only
    // the explicit marker for that unknown first-seen content.
    const unattributed = [{ kind: "unattributed" }];
    await publication(baselineSettlement, unattributed);
    for (let page = 0; page < 8; page++) {
      const pulled = await rpc("sync.applyPull", {
        workspaceId: "workspace",
        pageToken: (await rpc("sync.fetchPull", { workspaceId: "workspace" })).pageToken,
      });
      expect(pulled.refusals ?? []).toEqual([]);
      if (pulled.pendingCursor) {
        const cursor = { workspaceId: "workspace", pendingCursor: pulled.pendingCursor };
        expect((await rpc("sync.materializePendingCursor", cursor)).materialized).toBe(true);
        expect((await rpc("sync.commitCursor", cursor)).committed).toBe(true);
      }
      if (!pulled.hasMore) break;
      if (page === 7) throw new Error("Owner pull exceeded its eight-page bound.");
    }
    expect(
      (await rpc("versionedText.read", { versionId: mainVersionId, path: "docs/a.md" })).text,
    ).toBe(expected);
    expect(readFileSync(join(ownerRoot, "docs/a.md"), "utf8")).toBe(expected);
    results.settledAndPublished = {
      settled,
      markdownDigest: hash(Buffer.from(expected)),
      ordinaryOwnerReadMatched: true,
    };
    // The owner imports the relay-admitted marker, not the service's private
    // grant authority. Retained audit evidence adds no credit, and the owner
    // keeps the marker across restart.
    const ownerHistoryAuthors = async () => {
      const moment = (
        (await rpc("moments.list", { versionId: mainVersionId })).moments as {
          momentId: string;
          authors?: unknown[] | null;
        }[]
      ).find((moment) => moment.momentId === settledMomentId);
      expect(moment).toBeDefined();
      return moment!.authors;
    };
    const ownerAuthors = await ownerHistoryAuthors();
    results.ownerSettledAuthors = { settledMomentId, admitted: unattributed, owner: ownerAuthors };
    writeFileSync(
      join(root, "owner-settled-authors.json"),
      JSON.stringify(results.ownerSettledAuthors, null, 2),
    );
    expect(ownerAuthors).toEqual(unattributed);
    owner!.close();
    await owner!.waitForExit();
    owner = await createEngineClient({
      command: executable,
      authToken: randomUUID(),
      protocolVersion: 2,
      capabilities: ["core", "blobs"],
      connectTimeoutMs: 30000,
      onStderr: (value) => appendFileSync(join(root, "owner-stderr.log"), value),
      privateLiveApplication: profile.nativeClient,
      env: {
        ...process.env,
        DOHC_ENGINE_LIVE_HOST_CONFIG: undefined,
        DOHC_ENGINE_OWNER_HOST_CONFIG: ownerConfigPath,
      },
    });
    handle = (
      (
        await owner.sendRequest({
          id: requestId++,
          method: "workspace.open",
          params: {
            rootDir: ownerRoot,
            workspaceId: "workspace",
            captureMode: "none",
            relay: { baseUrl: relayUrl, bearerToken: bearer, allowInsecureLoopbackForTests: true },
          },
          deadlineMs: 30000,
        })
      ).result as { workspace: string }
    ).workspace;
    expect(await ownerHistoryAuthors()).toEqual(ownerAuthors);
    provider.close();
    provider.doc.destroy();
    providers.length = 0;

    // Declared work: one isolated interval per case, each settled and
    // published by the service under its own derived credential.
    const human = { kind: "human", humanId: namedUser.id, humanName: "Unnamed" };
    const agent = {
      kind: "agent",
      agentId: "proof-agent",
      agentName: "Proof agent",
      onBehalfOf: namedUser.id,
      depth: 2,
    };
    const automation = {
      kind: "automation",
      automationId: "proof-automation",
      onBehalfOf: ownerUser.id,
      depth: 1,
    };
    // Admission keeps the nested declaration; History stores the flat author.
    const automationAdmitted = {
      kind: "automation",
      automationId: automation.automationId,
      attribution: {
        actorKind: "automation",
        onBehalfOf: automation.onBehalfOf,
        depth: automation.depth,
      },
    };
    const admittedSnapshot = (deliveryId: string) =>
      JSON.parse(
        String(
          (
            relayRead
              .prepare(
                "SELECT author_snapshot_json FROM sync_relay_live_update_journal WHERE delivery_id=?",
              )
              .get(deliveryId) as { author_snapshot_json: unknown } | undefined
          )?.author_snapshot_json ?? "null",
        ),
      );
    const settlementOf = (
      receipt: { journalCursor: number },
      previousCursor: number,
      markdown: string,
    ) =>
      vi.waitFor(
        () => {
          const settlement = auditSettlements().find(
            ({ record }) =>
              record.previousCursor < receipt.journalCursor &&
              receipt.journalCursor <= record.terminalCursor,
          );
          expect(settlement).toBeDefined();
          const { record } = settlement!;
          expect(record.previousCursor).toBe(previousCursor);
          expect(record.terminalCursor).toBe(receipt.journalCursor);
          expect(record.markdownDigest).toBe(hash(Buffer.from(markdown)));
          return settlement!;
        },
        { timeout: 30000 },
      );

    // A named recipient's agent, declared through the real browser transport.
    const agentProvider = browserTransport(() => ({
      kind: "account",
      accountId: namedUser.id,
      agent: {
        agentId: agent.agentId,
        agentName: agent.agentName,
        onBehalfOf: agent.onBehalfOf,
        depth: agent.depth,
      },
    })).select({ accountId: namedUser.id, workspaceId: "named:grant", grantId: "grant", objectId });
    providers.push(agentProvider);
    await agentProvider.reconnect();
    await stateWhen(agentProvider, (state) => state.status === "live");
    const beforeAgentCursor = agentProvider.state().lastApplied?.journalCursor ?? 0;
    expect(
      agentProvider.edit(() =>
        agentProvider.doc.getMap("frontmatter").set("agentProof", "declared"),
      ),
    ).toBe(true);
    const agentAck = (
      await stateWhen(
        agentProvider,
        (state) =>
          (state.lastApplied?.journalCursor ?? 0) > beforeAgentCursor && state.pendingUpdates === 0,
      )
    ).lastApplied!;
    expect(admittedSnapshot(agentAck.deliveryId)).toEqual([
      human,
      {
        kind: "agent",
        agentId: agent.agentId,
        agentName: agent.agentName,
        onBehalfOf: agent.onBehalfOf,
        depth: agent.depth,
      },
    ]);
    // As for the save above, the read always reports a replay.
    expect(
      await capture.client.readLiveApplicationAck(
        {
          id: capture.nextRequestId(),
          workspace: capture.workspace,
          registrationId: capture.registrationId,
          deadlineMs: capture.deadlineMs,
        },
        { deliveryId: agentAck.deliveryId, updateDigest: agentAck.updateDigest },
      ),
    ).toEqual({ ...agentAck, applicationReplayed: true });
    const agentMarkdown = yDocToMarkdown(agentProvider.doc);
    agentProvider.close();
    agentProvider.doc.destroy();
    providers.length = 0;
    await active!.settle(document);
    expect(readFileSync(join(workspace, "docs/a.md"), "utf8")).toBe(agentMarkdown);
    const agentSettlement = await settlementOf(agentAck, finalAck.journalCursor, agentMarkdown);
    // The relay admits the snapshot's account holder and declared agent. The grant authority stays private.
    await publication(agentSettlement, [human, agent]);

    // A trusted automation the owner runs, through the production owner capture.
    const automationHost = captureOwnerLiveFrameHost({
      authenticatedUserId: ownerUser.id,
      storage,
      native: await active!.captureNative(binding.binding),
      bounds: profile.namedLive.host,
      validate,
    });
    const { automationAck, automationMarkdown } = await (async () => {
      const automationDoc = new Y.Doc();
      try {
        const sync = await automationHost.openSync(
          Y.encodeStateVector(automationDoc),
          AbortSignal.timeout(30_000),
        );
        try {
          Y.applyUpdate(automationDoc, sync.missingStateUpdate);
        } finally {
          sync.close();
        }
        const beforeAutomation = Y.encodeStateVector(automationDoc);
        automationDoc.getMap("frontmatter").set("automationProof", "trusted");
        const updateBytes = Y.encodeStateAsUpdate(automationDoc, beforeAutomation);
        const submitted = await automationHost.submit(
          {
            deliveryId: "self-host-proof-automation",
            updateDigest: hash(updateBytes),
            updateBytes,
            trustedAutomation: {
              automationId: automation.automationId,
              attribution: { actorKind: "automation", onBehalfOf: ownerUser.id, depth: 1 },
            },
          },
          AbortSignal.timeout(30_000),
        );
        if (submitted.result !== "success")
          throw new Error(`Trusted automation edit was not admitted: ${JSON.stringify(submitted)}`);
        return { automationAck: submitted.ack, automationMarkdown: yDocToMarkdown(automationDoc) };
      } finally {
        automationHost.close();
        automationDoc.destroy();
      }
    })();
    expect(admittedSnapshot(automationAck.deliveryId)).toEqual([automationAdmitted]);
    expect(automationAck.journalCursor).toBeGreaterThan(agentAck.journalCursor);
    await active!.settle(document);
    expect(readFileSync(join(workspace, "docs/a.md"), "utf8")).toBe(automationMarkdown);
    const automationSettlement = await settlementOf(
      automationAck,
      agentAck.journalCursor,
      automationMarkdown,
    );
    await publication(automationSettlement, [automationAdmitted]);

    // The owner's personal agent, signed in and reaching the workspace at
    // Edit, through the capture its live route makes. Its update declares
    // another agent, and the relay credits it to the agent on behalf of its owner.
    const personal = {
      kind: "agent",
      agentId: `p-${"proofpersonalagent".padEnd(26, "a")}`,
      agentName: "Proof personal agent",
      onBehalfOf: ownerUser.id,
    };
    const personalCheck = agentAccessCheck(
      createHash("sha256").update("proof-personal-token").digest("base64url"),
      `${audience}/mcp/agent/w/workspace`,
      ticketKey,
    )!;
    const relayWrite = storage as StorageContext;
    relayWrite.tx(() => {
      relayWrite.db
        .prepare(
          "INSERT INTO sync_relay_personal_agents(agent_id,owner_user_id,name,hue,status,epoch,created_at_ms) VALUES (?,?,?,'olive','active',1,0)",
        )
        .run(personal.agentId, ownerUser.id, personal.agentName);
      relayWrite.db
        .prepare(
          "INSERT INTO sync_relay_personal_agent_reach(agent_id,workspace_id,level,start_seq) VALUES (?,'workspace','edit',0)",
        )
        .run(personal.agentId);
      relayWrite.db
        .prepare(`INSERT INTO sync_relay_personal_agent_connections(connection_id,agent_id,owner_user_id,client_id,resource_hash,agent_epoch,
        fence_epoch,connected_at_ms) VALUES ('proof-personal-connection',?,?,'client',?,1,0,0)`)
        .run(personal.agentId, ownerUser.id, personalCheck.resourceHash);
      relayWrite.db
        .prepare(
          "INSERT INTO sync_relay_personal_agent_tokens(token_hash,connection_id,kind,issued_at_ms,expires_at_ms) VALUES (?,'proof-personal-connection','access',0,?)",
        )
        .run(personalCheck.accessTokenHash, 4_000_000_000_000);
    });
    const personalContext: PersonalLiveContext = {
      kind: "personal",
      workspaceId: "workspace",
      agentId: personal.agentId,
      connectionId: "proof-personal-connection",
      accessTokenHash: personalCheck.accessTokenHash,
      resourceHash: personalCheck.resourceHash,
      fenceEpoch: 0,
    };
    const personalMinted = await tickets.mint({ objectId }, personalContext);
    const personalTicket =
      personalMinted && (await tickets.redeem(personalMinted.token, personalContext));
    if (!personalTicket) throw new Error("The personal agent's live ticket was refused.");
    // The account's fence doesn't move here; the relay's tests cover the reads.
    const personalHost = captureNamedLiveFrameHost({
      ticket: personalTicket,
      actor: liveBrowserActor(personalContext),
      storage,
      native: await active!.captureNative(personalTicket.binding),
      bounds: profile.namedLive.host,
      validate,
      fresh: async () => undefined,
    });
    const { personalAck, personalMarkdown } = await (async () => {
      const personalDoc = new Y.Doc();
      try {
        const sync = await personalHost.openSync(
          Y.encodeStateVector(personalDoc),
          AbortSignal.timeout(30_000),
        );
        try {
          Y.applyUpdate(personalDoc, sync.missingStateUpdate);
        } finally {
          sync.close();
        }
        const beforePersonal = Y.encodeStateVector(personalDoc);
        personalDoc.getMap("frontmatter").set("personalProof", "admitted");
        const updateBytes = Y.encodeStateAsUpdate(personalDoc, beforePersonal);
        const submitted = await personalHost.submit(
          {
            deliveryId: "self-host-proof-personal",
            updateDigest: hash(updateBytes),
            updateBytes,
            authorContext: {
              kind: "account",
              accountId: namedUser.id,
              agent: {
                agentId: agent.agentId,
                agentName: agent.agentName,
                onBehalfOf: agent.onBehalfOf,
                depth: agent.depth,
              },
            },
          },
          AbortSignal.timeout(30_000),
        );
        if (submitted.result !== "success")
          throw new Error(`Personal agent edit was not admitted: ${JSON.stringify(submitted)}`);
        return { personalAck: submitted.ack, personalMarkdown: yDocToMarkdown(personalDoc) };
      } finally {
        personalHost.close();
        personalDoc.destroy();
      }
    })();
    expect(admittedSnapshot(personalAck.deliveryId)).toEqual([personal]);
    expect(personalAck.journalCursor).toBeGreaterThan(automationAck.journalCursor);
    await active!.settle(document);
    expect(readFileSync(join(workspace, "docs/a.md"), "utf8")).toBe(personalMarkdown);
    const personalSettlement = await settlementOf(
      personalAck,
      automationAck.journalCursor,
      personalMarkdown,
    );
    await publication(personalSettlement, [personal]);

    const importedHuman = { ...human, relayConfirmed: true };
    const declaredCredit = [
      { momentId: agentSettlement.record.momentId, imported: [agent, importedHuman] },
      { momentId: automationSettlement.record.momentId, imported: [automation] },
      { momentId: personalSettlement.record.momentId, imported: [personal] },
    ] as const;
    const expectAuthors = (actual: unknown, expected: readonly unknown[]) => {
      expect(actual).toHaveLength(expected.length);
      expect(actual).toEqual(expect.arrayContaining([...expected]));
    };
    const momentAuthors = async (call: typeof rpc, momentId: string) => {
      const moment = (
        (await call("moments.list", { versionId: mainVersionId })).moments as {
          momentId: string;
          authors?: unknown[] | null;
        }[]
      ).find((moment) => moment.momentId === momentId);
      expect(moment).toBeDefined();
      return moment!.authors;
    };
    const pullAll = async (call: typeof rpc) => {
      for (let page = 0; page < 8; page++) {
        const pulled = await call("sync.applyPull", {
          workspaceId: "workspace",
          pageToken: (await call("sync.fetchPull", { workspaceId: "workspace" })).pageToken,
        });
        expect(pulled.refusals ?? []).toEqual([]);
        if (pulled.pendingCursor) {
          const cursor = { workspaceId: "workspace", pendingCursor: pulled.pendingCursor };
          expect((await call("sync.materializePendingCursor", cursor)).materialized).toBe(true);
          expect((await call("sync.commitCursor", cursor)).committed).toBe(true);
        }
        if (!pulled.hasMore) return;
      }
      throw new Error("Pull exceeded its eight-page bound.");
    };
    // The enrolled owner first receives the admitted intervals through its
    // authenticated native delivery, as after the baseline's idle edit.
    expect(await runOwnerPass()).toBe("empty");
    expect(
      (await owner!.ownerYDocReadState(nativeRequest(), target)).acceptedCursor,
    ).toBeGreaterThanOrEqual(personalAck.journalCursor);
    // Imported audit evidence adds no credit to the published moments.
    await pullAll(rpc);
    expect(
      (await rpc("versionedText.read", { versionId: mainVersionId, path: "docs/a.md" })).text,
    ).toBe(personalMarkdown);
    for (const { momentId, imported } of declaredCredit)
      expectAuthors(await momentAuthors(rpc, momentId), imported);

    // A fresh ordinary peer imports the same credit without any live feed.
    const peerRoot = join(root, "peer");
    mkdirSync(peerRoot);
    peer = await createEngineClient({
      command: executable,
      authToken: randomUUID(),
      protocolVersion: 2,
      capabilities: ["core", "blobs"],
      connectTimeoutMs: 30000,
      onStderr: (value) => appendFileSync(join(root, "peer-stderr.log"), value),
      privateLiveApplication: profile.nativeClient,
      env: {
        ...process.env,
        DOHC_ENGINE_LIVE_HOST_CONFIG: undefined,
        DOHC_ENGINE_OWNER_HOST_CONFIG: undefined,
      },
    });
    const peerHandle = (
      (
        await peer.sendRequest({
          id: requestId++,
          method: "workspace.open",
          params: {
            rootDir: peerRoot,
            workspaceId: "workspace",
            captureMode: "none",
            relay: { baseUrl: relayUrl, bearerToken: bearer, allowInsecureLoopbackForTests: true },
          },
          deadlineMs: 30000,
        })
      ).result as { workspace: string }
    ).workspace;
    const peerRpc = async (method: string, params: Record<string, any>) => {
      try {
        return (
          await peer!.sendRequest({
            id: requestId++,
            workspace: peerHandle,
            method,
            params,
            deadlineMs: 30000,
          })
        ).result as Record<string, any>;
      } catch (cause) {
        throw new Error(`Service proof peer RPC failed: ${method}`, { cause });
      }
    };
    await vi.waitFor(() => peerRpc("versions.ensureMain", {}), { timeout: 30000 });
    expect(
      (
        await peerRpc("sync.adoptJoinIdentity", {
          workspaceId: "workspace",
          replicationEpoch: identity.replicationEpoch,
          streamIdentity: identity.streamIdentity,
        })
      ).adopted,
    ).toBe(true);
    await pullAll(peerRpc);
    expect(
      (await peerRpc("versionedText.read", { versionId: mainVersionId, path: "docs/a.md" })).text,
    ).toBe(personalMarkdown);
    expect(readFileSync(join(peerRoot, "docs/a.md"), "utf8")).toBe(personalMarkdown);
    for (const { momentId, imported } of declaredCredit)
      expectAuthors(await momentAuthors(peerRpc, momentId), imported);
    expect(await momentAuthors(peerRpc, settledMomentId)).toEqual(unattributed);
    peer.close();
    await peer.waitForExit();
    peer = undefined;
    results.declaredAuthors = {
      agent: {
        receipt: agentAck,
        settlement: agentSettlement,
        admitted: [human, agent],
        imported: [agent, importedHuman],
      },
      automation: {
        receipt: automationAck,
        settlement: automationSettlement,
        admitted: [automationAdmitted],
        imported: [automation],
      },
      personal: {
        receipt: personalAck,
        settlement: personalSettlement,
        admitted: [personal],
        imported: [personal],
      },
    };
    // The service imports the admitted credit through its own background pull.
    // Poll its store until that credit lands. A missing row reads as undefined, not null.
    const authorJson = (database: DatabaseSync, momentId = settledMomentId) =>
      (
        database.prepare("SELECT author_json FROM moments WHERE moment_id=?").get(momentId) as
          | { author_json: string | null }
          | undefined
      )?.author_json;
    const serviceEngine = new DatabaseSync(join(workspace, ".dohc/engine/engine.db"), {
      readOnly: true,
    });
    try {
      await vi.waitFor(
        () => {
          expect(JSON.parse(authorJson(serviceEngine) ?? "null")).toEqual(unattributed);
          for (const { momentId, imported } of declaredCredit)
            expectAuthors(JSON.parse(authorJson(serviceEngine, momentId) ?? "null"), imported);
        },
        { timeout: 30000 },
      );
    } finally {
      serviceEngine.close();
    }
    await supervisor!.close();
    supervisor = undefined;
    active = undefined;
    const engine = new DatabaseSync(toNamespacedPath(join(workspace, ".dohc/engine/engine.db")), {
      readOnly: true,
    });
    try {
      results.persistedApplications = engine
        .prepare(
          "SELECT delivery_id,update_digest FROM live_device_update_applications ORDER BY journal_cursor",
        )
        .all();
      expect(results.persistedApplications).toEqual(
        expect.arrayContaining([{ delivery_id: ack.deliveryId, update_digest: ack.updateDigest }]),
      );
      // Publication replaced the service's private credit with the
      // relay-admitted authors. The service, the owner and the fresh peer hold
      // exactly those authors, and only the unknown-content marker for the
      // baseline moment that declared none.
      const ownerEngine = new DatabaseSync(join(ownerRoot, ".dohc/engine/engine.db"), {
        readOnly: true,
      });
      const peerEngine = new DatabaseSync(join(root, "peer", ".dohc/engine/engine.db"), {
        readOnly: true,
      });
      try {
        const host = authorJson(engine),
          owned = authorJson(ownerEngine);
        Object.assign(results.ownerSettledAuthors as object, { hostRaw: host, ownerRaw: owned });
        for (const database of [engine, ownerEngine, peerEngine])
          expect(JSON.parse(authorJson(database) ?? "null")).toEqual(unattributed);
        for (const { momentId, imported } of declaredCredit) {
          for (const database of [engine, ownerEngine, peerEngine])
            expectAuthors(JSON.parse(authorJson(database, momentId) ?? "null"), imported);
        }
      } finally {
        ownerEngine.close();
        peerEngine.close();
      }
    } finally {
      engine.close();
    }
    expect(hash(readFileSync(executable))).toBe(expectedHash);
    writeFileSync(
      join(root, "result.json"),
      JSON.stringify(
        {
          verdict: "PASS",
          executable,
          sha256: expectedHash,
          scope:
            "Default self-host profile, scoped replication credentials, automatic discovery, native cold import and adoption-reply-loss recovery, service restart, owner draft restart, concurrent named and owner edits, idle owner receive, native acknowledgements, settlement and ordinary publication, declared agent, trusted automation and personal agent credit through service publication, owner and fresh peer import.",
          omitted: ["TLS transport", "browser UI", "restore cutover"],
          harness: { transforms: harness.transforms, captures: harness.captures },
          results,
        },
        null,
        2,
      ),
    );
  } finally {
    for (const provider of providers) {
      provider.close();
      provider.doc.destroy();
    }
    sockets.forEach((socket) => socket.terminate());
    const errors: unknown[] = [];
    try {
      await supervisor?.close();
    } catch (error) {
      errors.push(error);
    }
    if (owner) {
      owner.close();
      try {
        await owner.waitForExit();
      } catch (error) {
        errors.push(error);
      }
    }
    if (peer) {
      peer.close();
      try {
        await peer.waitForExit();
      } catch (error) {
        errors.push(error);
      }
    }
    for (const close of closes.reverse())
      try {
        await close();
      } catch (error) {
        errors.push(error);
      }
    await Promise.allSettled(upgrades);
    deployment?.storage.close();
    ownerDoc.destroy();
    await pool.end();
    if (schemaCreated) await admin.query(`DROP SCHEMA "${schema}" CASCADE`);
    await admin.end();
    if (errors.length) throw new AggregateError(errors, "Service activation proof cleanup failed.");
  }
}, 120000);

/**
 * A self-hosted session host with its own Postgres schema, relay and owner
 * engine. The owner has pushed docs/a.md and shared docs/ with Edit, and the
 * host has completed the document's activation.
 */
async function openSelfHostProof(name: string, useBrowser = false) {
  const { executable, expectedHash, output, connectionString } = proofInputs();
  const root = mkdtempSync(join(resolve(output), `${name}-`)),
    hostRoot = join(root, "service"),
    ownerRoot = join(root, "owner");
  mkdirSync(hostRoot);
  mkdirSync(join(ownerRoot, "docs"), { recursive: true });
  Object.assign(harness, {
    holdAdoption: false,
    committed: undefined,
    failed: undefined,
    withhold: undefined,
    holdApplication: undefined,
    unreachable: new Set(),
    unpublished: false,
    onRequest: undefined,
    onReply: undefined,
    pulls: [],
    releases: [],
    transforms: [],
    captures: [],
    calls: [],
    tracePath: join(root, "service-rpc-trace.json"),
  });
  const schema = `service_activation_${randomUUID().replaceAll("-", "")}`;
  const admin = new Client({ connectionString, connectionTimeoutMillis: 30_000 });
  const pool = new Pool({
    connectionString,
    options: `-c search_path=${schema}`,
    connectionTimeoutMillis: 30_000,
  });
  const closes: (() => Promise<void>)[] = [];
  let publicHttps: ReturnType<typeof createHttpsServer> | undefined;
  let browserOrigin = audience;
  let schemaCreated = false,
    deployment: ReturnType<typeof openRelayDeployment> | undefined;
  let supervisor: Awaited<ReturnType<typeof startSelfHostedLiveHost>> | undefined,
    owner: Awaited<ReturnType<typeof createEngineClient>> | undefined;
  async function close() {
    const errors: unknown[] = [];
    try {
      await supervisor?.close();
    } catch (error) {
      errors.push(error);
    }
    if (owner) {
      owner.close();
      try {
        await owner.waitForExit();
      } catch (error) {
        errors.push(error);
      }
    }
    for (const done of closes.reverse())
      try {
        await done();
      } catch (error) {
        errors.push(error);
      }
    deployment?.storage.close();
    await pool.end();
    if (schemaCreated) await admin.query(`DROP SCHEMA "${schema}" CASCADE`);
    await admin.end();
    if (errors.length) throw new AggregateError(errors, "Self-host proof cleanup failed.");
  }
  try {
    if (useBrowser) {
      vi.stubEnv("DOHC_ENGINE_READER_CONFIG", realDaemonReaderConfig());
      closes.push(async () => {
        vi.unstubAllEnvs();
      });
      const tls = await ensureLocalhostTls();
      const https = createHttpsServer({
        key: readFileSync(tls.key),
        cert: readFileSync(tls.certificate),
      });
      https.listen(0, "127.0.0.1");
      await once(https, "listening");
      publicHttps = https;
      browserOrigin = `https://127.0.0.1:${(https.address() as { port: number }).port}`;
      closes.push(() => new Promise<void>((done) => https.close(() => done())));
    }
    await admin.connect();
    await admin.query(`CREATE SCHEMA "${schema}"`);
    schemaCreated = true;
    for (const migration of ["0001_better_auth.sql", "0007_session_client_kind.sql"])
      await pool.query(
        readFileSync(
          new URL(
            `../../../packages/workspace-postgres/src/db/migrations/${migration}`,
            import.meta.url,
          ),
          "utf8",
        ),
      );
    const auth = createWorkspaceAuth({
      pool,
      baseURL: "https://auth.example.test",
      secret: "service-activation-proof-secret-at-least-32-characters",
      trustedOrigins: [browserOrigin],
      sendEmail: async () => undefined,
    });
    const password = "service-activation-proof-password";
    const ownerUser = (
      await auth.api.signUpEmail({ body: { email: "owner@example.test", password, name: "Owner" } })
    ).user;
    const namedUser = (
      await auth.api.signUpEmail({ body: { email: "named@example.test", password, name: "Named" } })
    ).user;
    const bearer = (await auth.api.signInEmail({ body: { email: ownerUser.email, password } }))
      .token;
    const configPath = join(root, "deployment.json");
    initializeRelayDeployment({
      configPath,
      relayPath: join(root, "relay/relay.sqlite"),
      continuityDirectory: join(root, "continuity"),
    });
    const validation = createLiveValidationExecutor();
    closes.push(() => validation.close());
    const validate = validation.validator(profile.validation),
      resolveActor = createSessionActorResolver(auth);
    // The relay's storage and handlers, as one relay process opens them from its durable files.
    let storage!: ReturnType<typeof openRelayDeployment>["storage"],
      history!: ReturnType<typeof openRelayDeployment>["history"];
    let frameChanges!: ReturnType<typeof createNamedFrameChanges>,
      serviceReplication!: ReturnType<typeof createServiceHostReplication>;
    let relayApp!: ReturnType<typeof createSyncRelayHandler>,
      activations!: ReturnType<typeof storage.createServiceActivationStore>;
    const openRelay = () => {
      deployment = openRelayDeployment(configPath, {
        liveTickets: {
          retainedTicketsPerPrincipalGrant: 4,
          expiredTicketCleanupBatchSize: 2,
          now: Date.now,
        },
      });
      ({ storage, history } = deployment);
      frameChanges = createNamedFrameChanges(profile.namedLive.maxListeners);
      serviceReplication = createServiceHostReplication({
        activity: { followLog() {} },
        storage,
        prefix: "dohc-service-v1.",
        hostedFeed: true,
        authorize: (input) =>
          authorizeServiceHostReplication(storage, {
            key: Buffer.from(ticketKey),
            namespace: history.namespace,
            ...input,
          }),
      });
      relayApp = createSyncRelayHandler({
        storage,
        shareWebOrigin: browserOrigin,
        relayExchangeKey: exchangeKey,
        resolveActor,
        namedBrowserSessionLimits: profile.browserSessions,
      });
      activations = storage.createServiceActivationStore(history);
    };
    openRelay();
    const relayRead = new DatabaseSync(join(root, "relay/relay.sqlite"), { readOnly: true });
    closes.push(async () => relayRead.close());
    let enrollment: ReturnType<typeof createServiceHostEnrollmentRoutes> | undefined;
    let browserRoutes: ReturnType<typeof createNamedLiveRoutes> | undefined;
    const relayHttp = serveFetchHandler({
      handler: (request) =>
        request.headers.get("authorization")?.startsWith("Bearer dohc-service-v1.")
          ? serviceReplication(request)
          : new URL(request.url).pathname.endsWith("/live-host")
            ? enrollment!(request)
            : browserRoutes && new URL(request.url).pathname === "/sync/live/named-tickets"
              ? browserRoutes.handle(request)
              : harness.unnamedSeeds &&
                  request.method === "POST" &&
                  new URL(request.url).pathname.endsWith("/log")
                ? withoutSeedNames(request).then(relayApp)
                : relayApp(request),
      maxBodyBytes: () => 8_000_000,
      oversized: () => new Response(null, { status: 404 }),
      failure: () => new Response(null, { status: 500 }),
    });
    relayHttp.listen(0, "127.0.0.1");
    await once(relayHttp, "listening");
    closes.push(() => new Promise<void>((done) => relayHttp.close(() => done())));
    const relayUrl = `http://127.0.0.1:${(relayHttp.address() as { port: number }).port}`;
    harness.relayUrl = relayUrl;
    owner = await createEngineClient({
      command: executable,
      authToken: randomUUID(),
      protocolVersion: 2,
      capabilities: ["core", "blobs"],
      connectTimeoutMs: 30000,
      onStderr: (value) => appendFileSync(join(root, "owner-stderr.log"), value),
      privateLiveApplication: profile.nativeClient,
      env: {
        ...process.env,
        DOHC_ENGINE_LIVE_HOST_CONFIG: undefined,
        DOHC_ENGINE_OWNER_HOST_CONFIG: undefined,
      },
    });
    let requestId = 1;
    const handle = (
      (
        await owner.sendRequest({
          id: requestId++,
          method: "workspace.open",
          params: {
            rootDir: ownerRoot,
            workspaceId: "workspace",
            captureMode: "none",
            relay: { baseUrl: relayUrl, bearerToken: bearer, allowInsecureLoopbackForTests: true },
          },
          deadlineMs: 30000,
        })
      ).result as { workspace: string }
    ).workspace;
    const rpc = async (method: string, params: Record<string, any>, idempotencyKey?: string) => {
      try {
        return (
          await owner!.sendRequest({
            id: requestId++,
            workspace: handle,
            method,
            params,
            deadlineMs: 30000,
            ...(idempotencyKey === undefined ? {} : { idempotencyKey }),
          })
        ).result as Record<string, any>;
      } catch (cause) {
        throw new Error(`Self-host proof owner RPC failed: ${method}`, { cause });
      }
    };
    const push = async () => {
      for (let page = 0; page < 8; page++) {
        const result = await rpc("sync.push", { workspaceId: "workspace" });
        expect(result.status).toBe("complete");
        expect(result.refusals).toEqual([]);
        expect(result.sharingDeclined).toEqual([]);
        expect(result.ownerAdmissionPending).toEqual([]);
        if (!result.hasMore) return;
      }
      throw new Error("Owner push exceeded its eight-page bound.");
    };
    await rpc("sync.claim", { workspaceId: "workspace" });
    await rpc("sync.probe", { workspaceId: "workspace" });
    const mainVersionId = (await rpc("versions.ensureMain", {})).id as string;
    await push();
    const writeOrdinary = async (path: string, text: string, agent = false) => {
      mkdirSync(dirname(join(ownerRoot, path)), { recursive: true });
      writeFileSync(join(ownerRoot, path), text);
      const files = new VersionedLiveAdapter(owner!, handle, { workspaceId: "workspace" });
      const written = await files.writeTextFile({
        workspaceId: "workspace",
        versionId: mainVersionId,
        path,
        text,
        metadata: { origin: "api" },
        ...(agent && { author: { kind: "agent", agentId: "writer", onBehalfOf: ownerUser.id } }),
      });
      return written.object.id;
    };
    // Unless seeded, publish only the ordinary file. The desktop open is separate.
    const ownerDocument = async (
      path: string,
      text: string,
      {
        seeded = true,
        agent = false,
        firstVersion,
      }: { seeded?: boolean; agent?: boolean; firstVersion?: (doc: Y.Doc) => void } = {},
    ) => {
      const objectId = await writeOrdinary(path, text, agent);
      // The owner's Y.Doc, as its engine holds it. It records no source, so `text` is in the engine's form, with its final newline.
      const doc = markdownToYDoc(text);
      firstVersion?.(doc);
      const baseline = Y.encodeStateAsUpdate(doc);
      closes.push(async () => doc.destroy());
      const edit = async (change: (doc: Y.Doc) => void, seed?: Uint8Array, editPath = path) => {
        const editor = await rpc("ydoc.open", {
          versionId: mainVersionId,
          path: editPath,
          expectedObjectId: objectId,
          contentKind: "richdoc",
        });
        const claim = seed
          ? (
              await rpc("ydoc.recordUpdate", {
                sessionId: editor.sessionId,
                updateBase64: Buffer.from(seed).toString("base64"),
                seed: true,
                expectedLineageClaimId: editor.lineageClaimId,
              })
            ).lineageClaimId
          : editor.lineageClaimId;
        const vector = Y.encodeStateVector(doc);
        change(doc);
        await rpc("ydoc.recordUpdate", {
          sessionId: editor.sessionId,
          updateBase64: Buffer.from(Y.encodeStateAsUpdate(doc, vector)).toString("base64"),
          expectedLineageClaimId: claim,
        });
        await rpc("ydoc.settle", { sessionId: editor.sessionId });
        await rpc("ydoc.close", { sessionId: editor.sessionId });
        await push();
      };
      // Opens it once and closes it, as the desktop does: its adapter seeds the Y.Doc of a file that has none.
      const open = async () => {
        const adapter = new YdocLiveAdapter(owner!);
        let initialUpdate: Uint8Array;
        try {
          const session = await adapter.openSession({
            workspace: handle,
            versionId: mainVersionId,
            path,
            expectedObjectId: objectId,
            contentKind: "richdoc",
          });
          initialUpdate = session.initialUpdate;
          await session.close();
        } finally {
          adapter.dispose();
        }
        await push();
        return initialUpdate;
      };
      if (seeded)
        await edit(
          (doc) => doc.getMap("frontmatter").set("beforeActivation", "ordinary-owner"),
          baseline,
        );
      else await push();
      return {
        path,
        objectId,
        document: {
          workspaceId: "workspace",
          mainVersionId,
          objectId,
          lineageClaimId: hash(baseline),
        },
        markdown: () => yDocToMarkdown(doc),
        edit: (change: (doc: Y.Doc) => void, editPath = path) => edit(change, undefined, editPath),
        open,
        async publishDesktopSeed() {
          const session = await rpc("ydoc.open", {
            versionId: mainVersionId,
            path,
            expectedObjectId: objectId,
            contentKind: "richdoc",
          });
          await rpc("ydoc.recordUpdate", {
            sessionId: session.sessionId,
            updateBase64: Buffer.from(baseline).toString("base64"),
            seed: true,
            expectedLineageClaimId: session.lineageClaimId,
          });
          await rpc("ydoc.close", { sessionId: session.sessionId, settle: false });
          await push();
        },
      };
    };
    const first = await ownerDocument("docs/a.md", "Hello\n"),
      objectId = first.objectId;
    storage.createShare({
      share: {
        shareId: "share",
        workspaceId: "workspace",
        granterUserId: ownerUser.id,
        selectorJson: JSON.stringify({ paths: ["docs"], versionId: null }),
        createdAtMs: Date.now(),
      },
      grant: {
        grantId: "grant",
        shareId: "share",
        principalKind: "user",
        principalUserId: namedUser.id,
        principalEmail: null,
        access: "edit",
        generation: 1,
        status: "active",
        createdAtMs: Date.now(),
        revokedAtMs: null,
        parentGrantId: null,
      },
    });
    const identity = storage.getWorkspaceBootstrap("workspace").identity;
    if (!identity) throw new Error("Ordinary source owner did not establish a relay identity.");
    const store = join(
      hostRoot,
      hash(
        Buffer.from(
          JSON.stringify([
            "hosted-v1",
            history.namespace,
            "workspace",
            identity.replicationEpoch,
            identity.streamIdentity,
          ]),
        ),
      ),
    );
    // What the supervisor tells the operator.
    const reports: string[] = [];
    // How many passes in a row the daemons of this proof ended idle. Below zero, the next pass to end does not count.
    // And how many reconciliations its supervisors ended.
    let idlePasses = 0,
      reconciliations = 0,
      restartTime: number | undefined;
    const startSupervisor = async () => {
      supervisor = await startSelfHostedLiveHost({
        trustedAccount: (accountId: string) => ({ accountId, name: accountId }),
        storage,
        history,
        frameChanges,
        root: hostRoot,
        engineExecutable: executable,
        relayOrigin: "https://service-activation-relay.example.test",
        key: Buffer.from(ticketKey),
        nowMs: () => restartTime ?? Date.now(),
        onError: (error) => {
          reports.push(error instanceof Error ? error.message : String(error));
        },
        onReconcile: () => {
          reconciliations++;
        },
        startHost: (options) =>
          startServiceLiveHost({
            ...options,
            pauseTimer: (delay, fire) => {
              const timer = setTimeout(fire, Math.min(delay, 2_000)).unref();
              return () => clearTimeout(timer);
            },
            onPass: (idle) => {
              idlePasses = idle ? idlePasses + 1 : Math.min(idlePasses, 0);
            },
          }),
      });
      enrollment = createServiceHostEnrollmentRoutes({
        storage,
        history,
        host: supervisor,
        resolveActor,
      });
    };
    const activation = (path = "docs/a.md") => activations.read("workspace", path, 1_000_000);
    await startSupervisor();
    const live = () => {
      const host = supervisor?.current();
      if (!host) throw new Error("No service daemon is running.");
      return host;
    };
    const browserShare = async () => {
      if (!publicHttps) throw new Error("Browser proof was not enabled.");
      const authHttp = serveFetchHandler({
        handler: (request) => auth.handler(request),
        maxBodyBytes: () => 8192,
        oversized: () => new Response(null, { status: 404 }),
        failure: () => new Response(null, { status: 500 }),
      });
      authHttp.listen(0, "127.0.0.1");
      await once(authHttp, "listening");
      closes.push(() => new Promise<void>((done) => authHttp.close(() => done())));
      const authUrl = `http://127.0.0.1:${(authHttp.address() as { port: number }).port}`,
        publicHosts = new Set([new URL(browserOrigin).host]),
        captureNative: ReturnType<typeof live>["captureNative"] = (...args) =>
          live().captureNative(...args);
      const routes = createNamedLiveRoutes({
        kind: "named",
        storage,
        publicOrigin: browserOrigin,
        exchangeKey,
        frames,
        hosts: new Set([new URL(relayUrl).host]),
        limits: routeLimits,
        bounds: profile.namedLive.host,
        validate,
        captureNative,
        sessionHostBlocked: (document) => supervisor?.sessionBlock(document),
        liveNote(document) {
          const row = storage.readServiceHostEnrollmentByObjectId(
            document.workspaceId,
            document.objectId,
          );
          if (!row || !supervisor) return undefined;
          const readiness = serviceHostReadiness({
            storage,
            history,
            host: supervisor,
            activation: activations,
          });
          return liveNoteStanding(row.note.state, () => readiness.state(row));
        },
        sessions: { resolve: relayApp.resolveNamedBrowserSession },
        tickets: createLiveTickets({
          storage,
          audience: browserOrigin,
          key: ticketKey,
          hostReports: createLiveHostReports({ storage, captureNative }),
        }),
      });
      browserRoutes = routes;
      closes.push(async () => routes.close());
      relayHttp.on(
        "upgrade",
        (request, socket, head) => void routes.handleUpgrade(request, socket, head),
      );
      const app = createShareWebApplication({
        relayUrl,
        publicRelayUrl: browserOrigin,
        relayExchangeKey: exchangeKey,
        publicHosts,
        accountAuth: { publicOrigin: browserOrigin, upstreamUrl: authUrl },
        namedBrowserSessionLimits: browserLimits,
        namedLiveTickets: true,
        namedRecipientBrowserLimits: profile.editor,
        viewerAssetsDir: fileURLToPath(new URL("../viewer/dist", import.meta.url)),
      });
      const gateway = createLiveGateway({
        publicOrigin: browserOrigin,
        publicHosts,
        limits: profile.gateway,
        resolveSession: async (request, discriminator, signal) => {
          const authenticated = namedLiveGatewayRequest(request, browserOrigin, signal);
          return authenticated
            ? app.resolveNamedBrowserSession(authenticated, discriminator)
            : null;
        },
        openHostRoute: createNamedLiveRelayRoute({
          relayUrl,
          publicOrigin: browserOrigin,
          exchangeKey,
          handshakeTimeoutMs: 30_000,
        }),
      });
      closes.push(async () => gateway.close());
      const http = serveFetchHandler({
        handler: app.handle,
        maxBodyBytes: () => 8192,
        oversized: () => new Response(null, { status: 404 }),
        failure: () => new Response(null, { status: 500 }),
      });
      publicHttps.on("request", (request, response) => http.emit("request", request, response));
      publicHttps.on(
        "upgrade",
        (request, socket, head) => void gateway.handleUpgrade(request, socket, head),
      );
      const browser = await chromium.launch({ headless: true });
      closes.push(() => browser.close());
      return async (path: string) => {
        const context = await browser.newContext({ ignoreHTTPSErrors: true });
        const page = await context.newPage();
        await page.goto(`${browserOrigin}/s/edit/grant`);
        await page.getByLabel("Email", { exact: true }).fill(namedUser.email);
        await page.getByLabel("Password", { exact: true }).fill(password);
        await page.getByRole("button", { name: "Sign in", exact: true }).click();
        await page.getByRole("button", { name: path, exact: true }).click();
        const editor = page.getByRole("textbox", { name: "Shared file editor" });
        await browserExpect(editor).toHaveAttribute("contenteditable", "true", { timeout: 30_000 });
        return { context, page, editor };
      };
    };
    const ownerFrameHost = async (document: typeof first.document, signal?: AbortSignal) => {
      const binding = storage.resolveCurrentLiveDocumentBinding({
        document,
        actor: { kind: "owner", userId: ownerUser.id },
      });
      if (binding.kind !== "current") throw new Error("Activated binding is unavailable.");
      return captureOwnerLiveFrameHost({
        authenticatedUserId: ownerUser.id,
        storage,
        native: await live().captureNative(binding.binding, signal),
        bounds: profile.namedLive.host,
        validate,
      });
    };
    type NamedViewer = {
      kind: "named";
      workspaceId: string;
      shareId: string;
      grantId: string;
      userId: string;
    };
    const ticketFor = async (viewer: NamedViewer, object = objectId) => {
      const captureNative = (...args: Parameters<ReturnType<typeof live>["captureNative"]>) =>
        live().captureNative(...args);
      const tickets = createLiveTickets({
        storage,
        audience,
        key: ticketKey,
        hostReports: createLiveHostReports({ storage, captureNative }),
      });
      const minted = await tickets.mint({ objectId: object }, viewer);
      return minted ? ((await tickets.redeem(minted.token, viewer)) ?? undefined) : undefined;
    };
    const collaboratorFrameHost = async (document: typeof first.document) => {
      const viewer = {
        kind: "named" as const,
        workspaceId: "workspace",
        shareId: "share",
        grantId: "grant",
        userId: namedUser.id,
      };
      const ticket = await ticketFor(viewer, document.objectId);
      if (!ticket) throw new Error("The collaborator's live ticket was refused.");
      return captureNamedLiveFrameHost({
        ticket,
        actor: liveBrowserActor(viewer),
        storage,
        native: await live().captureNative(ticket.binding),
        bounds: profile.namedLive.host,
        validate,
      });
    };
    // A live view of a document through the session host: the owner's, or the
    // named collaborator's through a live ticket, as their browser redeems one.
    const frameHost = async <T>(
      document: typeof first.document,
      use: (host: ReturnType<typeof captureOwnerLiveFrameHost>, doc: Y.Doc) => Promise<T>,
      by: "owner" | "collaborator" = "owner",
    ) => {
      const host =
        by === "collaborator"
          ? await collaboratorFrameHost(document)
          : await ownerFrameHost(document);
      const doc = new Y.Doc();
      try {
        const sync = await host.openSync(Y.encodeStateVector(doc), AbortSignal.timeout(30_000));
        try {
          Y.applyUpdate(doc, sync.missingStateUpdate);
        } finally {
          sync.close();
        }
        return await use(host, doc);
      } finally {
        host.close();
        doc.destroy();
      }
    };
    const route = async (
      method: "GET" | "POST" | "DELETE",
      body?: Record<string, unknown>,
      query = "",
    ) => {
      const response = await fetch(`${relayUrl}/sync/workspace/live-host${query}`, {
        method,
        headers: {
          authorization: `Bearer ${bearer}`,
          ...(body ? { "content-type": "application/json" } : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      return { status: response.status, body: (await response.json()) as Record<string, any> };
    };
    const serviceRead = <T>(read: (engine: DatabaseSync) => T) => {
      const engine = new DatabaseSync(toNamespacedPath(join(store, ".dohc/engine/engine.db")), {
        readOnly: true,
      });
      try {
        return read(engine);
      } finally {
        engine.close();
      }
    };
    const stopSupervisor = async () => {
      const stopping = supervisor;
      supervisor = undefined;
      await stopping?.close();
    };
    const proof = {
      root,
      hostRoot,
      store,
      executable,
      expectedHash,
      relayRead,
      reports,
      ownerDocument,
      async writeOrdinary(path: string, text: string) {
        const objectId = await writeOrdinary(path, text);
        await push();
        return objectId;
      },
      browserShare,
      async closeOwner() {
        const closing = owner;
        owner = undefined;
        closing?.close();
        await closing?.waitForExit();
      },
      ownerFrameHost,
      validate,
      ownerEdit: first.edit,
      frameHost,
      collaboratorFrameHost,
      ticketFor,
      ownerRename: async (fromPath: string, toPath: string) => {
        for (let page = 0; page < 8; page++) {
          const pulled = await rpc("sync.applyPull", {
            workspaceId: "workspace",
            pageToken: (await rpc("sync.fetchPull", { workspaceId: "workspace" })).pageToken,
          });
          expect(pulled.refusals ?? []).toEqual([]);
          if (pulled.pendingCursor) {
            const cursor = { workspaceId: "workspace", pendingCursor: pulled.pendingCursor };
            expect((await rpc("sync.materializePendingCursor", cursor)).materialized).toBe(true);
            expect((await rpc("sync.commitCursor", cursor)).committed).toBe(true);
          }
          if (!pulled.hasMore) break;
          if (page === 7) throw new Error("Owner pull exceeded its eight-page bound.");
        }
        const hold = await rpc("capture.hold", {});
        mkdirSync(dirname(join(ownerRoot, toPath)), { recursive: true });
        renameSync(join(ownerRoot, fromPath), join(ownerRoot, toPath));
        await rpc(
          "versionedText.rename",
          { versionId: mainVersionId, fromPath, toPath, origin: "api", captureHoldId: hold.holdId },
          randomUUID(),
        );
        await rpc("capture.release", { holdId: hold.holdId });
        await push();
      },
      objectId,
      ownerUserId: ownerUser.id,
      route,
      serviceRead,
      activation,
      live,
      startSupervisor,
      stopSupervisor,
      /** Shares another folder with the named collaborator for Edit, so the host enrolls the notes already in it. */
      shareFolder: (folder: string) =>
        storage.createShare({
          share: {
            shareId: `share-${folder}`,
            workspaceId: "workspace",
            granterUserId: ownerUser.id,
            selectorJson: JSON.stringify({ paths: [folder], versionId: null }),
            createdAtMs: Date.now(),
          },
          grant: {
            grantId: `grant-${folder}`,
            shareId: `share-${folder}`,
            principalKind: "user",
            principalUserId: namedUser.id,
            principalEmail: null,
            access: "edit",
            generation: 1,
            status: "active",
            createdAtMs: Date.now(),
            revokedAtMs: null,
            parentGrantId: null,
          },
        }),
      /** The relay storage the running relay opened. */
      get storage() {
        return storage;
      },
      /**
       * A phone sign-in of the owner, and what its page opens reach: the open
       * as the relay's account route runs it, the redemption its owner
       * connection makes, and a live edit through the binding it redeemed.
       */
      async phone() {
        const token = (await auth.api.signInEmail({ body: { email: ownerUser.email, password } }))
          .token;
        // Email sign-ins are browser sign-ins. Only an approved phone grant issues a phone one, which this proof skips.
        await pool.query(`UPDATE "session" SET "clientKind"='phone' WHERE token=$1`, [token]);
        const caller = await createPhoneCapableAccountSessionResolver(auth)(
          new Request(relayUrl, { headers: { authorization: `Bearer ${token}` } }),
        );
        expect(caller.clientKind).toBe("phone");
        const tickets = createLiveTickets({
          storage,
          audience,
          key: ticketKey,
          hostReports: createLiveHostReports({
            storage,
            captureNative: (...args: Parameters<ReturnType<typeof live>["captureNative"]>) =>
              live().captureNative(...args),
          }),
        });
        const pages = createPhonePages({
          storage,
          history,
          host: supervisor!,
          supported: () => true,
          tickets,
          sessions: createPostgresAccountSessions(pool),
          nowMs: Date.now,
          editorLimits: profile.editor,
        });
        const scope = {
          kind: "owner",
          workspaceId: "workspace",
          userId: ownerUser.id,
          sessionId: caller.sessionId,
          sessionExpiresAtMs: caller.expiresAtMs,
        } as const;
        return {
          open: (path: string) =>
            pages.open({
              caller,
              workspaceId: "workspace",
              args: { path },
              authorize: async () => {},
              signal: AbortSignal.timeout(30_000),
            }),
          redeem: (ticket: string) => tickets.redeem(ticket, scope),
          /** Submits a live edit through the redeemed binding, as the owner connection does, and answers its ACK. */
          async edit(
            binding: Parameters<ReturnType<typeof live>["captureNative"]>[0],
            key: string,
            value: string,
          ) {
            const host = captureOwnerLiveFrameHost({
              authenticatedUserId: ownerUser.id,
              storage,
              native: await live().captureNative(binding),
              bounds: profile.namedLive.host,
              validate,
            });
            const doc = new Y.Doc();
            try {
              const sync = await host.openSync(
                Y.encodeStateVector(doc),
                AbortSignal.timeout(30_000),
              );
              try {
                Y.applyUpdate(doc, sync.missingStateUpdate);
              } finally {
                sync.close();
              }
              const before = Y.encodeStateVector(doc);
              doc.getMap("frontmatter").set(key, value);
              const updateBytes = Y.encodeStateAsUpdate(doc, before);
              const submitted = await host.submit(
                { deliveryId: randomUUID(), updateDigest: hash(updateBytes), updateBytes },
                AbortSignal.timeout(30_000),
              );
              if (submitted.result !== "success")
                throw new Error(`The phone's edit was not accepted: ${JSON.stringify(submitted)}`);
              return submitted.ack;
            } finally {
              host.close();
              doc.destroy();
            }
          },
        };
      },
      /** Stops the running daemon, as when it loses an engine reply. The supervisor starts another. */
      retire: () => live().close(),
      restartRelay: async (nowMs?: number) => {
        await stopSupervisor();
        deployment!.storage.close();
        openRelay();
        restartTime = nowMs;
        await startSupervisor();
      },
      /** What browsers are told about live editing of the document, as the relay's `main.ts` decides it. */
      sessionHostBlocked: (document: { workspaceId: string; objectId: string }) =>
        storage.getLiveHostControl()?.configuredMode === "service"
          ? supervisor!.sessionBlock(document)
          : undefined,
      /**
       * Holds the reply to the next live application the engine completes.
       * `applied` resolves once the engine applied it; `release` lets the reply through.
       */
      holdApplication() {
        let applied!: () => void, release!: () => void;
        const done = new Promise<void>((resolve) => {
            applied = resolve;
          }),
          released = new Promise<void>((resolve) => {
            release = resolve;
          });
        harness.holdApplication = { applied, release: released };
        return { applied: done, release };
      },
      /** The session host's Markdown once a live edit sets `key`, without submitting it. */
      markdownWith: (key: string, value: string) =>
        frameHost(first.document, async (_host, doc) => {
          doc.getMap("frontmatter").set(key, value);
          return yDocToMarkdown(doc);
        }),
      /**
       * The journal cursor the relay recorded as the owner delivery tip of
       * docs/a.md, from its history once the activation that delivered it retired.
       */
      ownerTip: () => {
        const tips = relayRead
          .prepare(`SELECT tip_cursor FROM sync_relay_live_delivery_owners WHERE workspace_id='workspace' AND object_id=?1
          UNION ALL SELECT tip_cursor FROM sync_relay_live_delivery_owner_history WHERE workspace_id='workspace' AND object_id=?1`)
          .all(objectId) as { tip_cursor: number }[];
        if (tips.length !== 1)
          throw new Error(`Expected one owner delivery of docs/a.md, found ${tips.length}.`);
        return tips[0]!.tip_cursor;
      },
      /** A document's owner delivery tips: the current one, and those its retired activations kept. */
      ownerTips: (object = objectId) => ({
        current: relayRead
          .prepare(
            "SELECT tip_cursor FROM sync_relay_live_delivery_owners WHERE workspace_id='workspace' AND object_id=?",
          )
          .all(object),
        retired: relayRead
          .prepare(
            "SELECT activation_id,tip_cursor FROM sync_relay_live_delivery_owner_history WHERE workspace_id='workspace' AND object_id=? ORDER BY rowid",
          )
          .all(object),
      }),
      /** Each activation of a document the relay recorded, in the order it prepared them. */
      activations: (object = objectId) =>
        relayRead
          .prepare(`SELECT activation_id,predecessor_activation_id,state_digest,completion_json IS NOT NULL AS completed,
        retire_accepted_cursor,retired_at_ms IS NOT NULL AS retired,retired_boundary_json AS boundary,state_bytes IS NULL AS stateDropped
        FROM sync_relay_service_activations WHERE workspace_id='workspace' AND object_id=? ORDER BY rowid`)
          .all(object)
          .map((row) => ({
            ...row,
            boundary: row.boundary === null ? null : JSON.parse(String(row.boundary)),
          })),
      /** How the host lists a ready document: its current binding, through the activation that holds it. */
      ready: (path: string) => {
        const binding = activation(path)!.binding;
        return {
          path,
          objectId: activation(path)!.source.objectId,
          status: "ready",
          record: expect.objectContaining({ state: "live" }),
          actions: ["stop"],
          document: { binding, relayDatabaseNamespace: history.namespace },
          // The owner's list also gives the last journal position the relay accepted for the note.
          head: Number(
            (
              relayRead
                .prepare(`SELECT COALESCE(MAX(journal_cursor),0) AS head FROM sync_relay_live_update_journal
            WHERE workspace_id=? AND main_version_id=? AND object_id=? AND lineage_claim_id=?`)
                .get(
                  binding.workspaceId,
                  binding.mainVersionId,
                  binding.objectId,
                  binding.lineageClaimId,
                ) as { head: number }
            ).head,
          ),
        };
      },
      /** A document's rows in the relay's live journal. */
      journal: (object = objectId) =>
        relayRead
          .prepare(`SELECT journal_cursor,delivery_id,update_digest,principal_kind,grant_id
        FROM sync_relay_live_update_journal WHERE workspace_id='workspace' AND object_id=? ORDER BY journal_cursor`)
          .all(object),
      /** The delivery IDs at a journal cursor of docs/a.md: the one the relay accepted and the one the session host applied. */
      deliveryAt: (cursor: number) => ({
        accepted: (
          relayRead
            .prepare(
              "SELECT delivery_id FROM sync_relay_live_update_journal WHERE workspace_id='workspace' AND object_id=? AND journal_cursor=?",
            )
            .get(objectId, cursor) as { delivery_id: string } | undefined
        )?.delivery_id,
        applied: serviceRead(
          (engine) =>
            (
              engine
                .prepare(
                  "SELECT delivery_id FROM live_device_update_applications WHERE workspace_id='workspace' AND object_id=? AND journal_cursor=?",
                )
                .get(objectId, cursor) as { delivery_id: string } | undefined
            )?.delivery_id,
        ),
      }),
      /** A live edit the session host accepts. */
      liveEdit: (
        key: string,
        value: string,
        document = first.document,
        by: "owner" | "collaborator" = "owner",
      ) =>
        frameHost(
          document,
          async (host, doc) => {
            const before = Y.encodeStateVector(doc);
            doc.getMap("frontmatter").set(key, value);
            const updateBytes = Y.encodeStateAsUpdate(doc, before);
            const submitted = await host.submit(
              { deliveryId: randomUUID(), updateDigest: hash(updateBytes), updateBytes },
              AbortSignal.timeout(30_000),
            );
            if (submitted.result !== "success")
              throw new Error(`Live edit was not accepted: ${JSON.stringify(submitted)}`);
            return submitted.ack;
          },
          by,
        ),
      /** Opens the owner's live view of docs/a.md, runs `between`, then submits a live edit. Resolves to why it was refused, or "accepted". */
      liveEditAfter: (between: () => unknown) =>
        frameHost(first.document, async (host, doc) => {
          await between();
          const before = Y.encodeStateVector(doc);
          doc.getMap("frontmatter").set("afterwards", "live");
          const updateBytes = Y.encodeStateAsUpdate(doc, before);
          return host
            .submit(
              { deliveryId: randomUUID(), updateDigest: hash(updateBytes), updateBytes },
              AbortSignal.timeout(30_000),
            )
            .then(
              (submitted) =>
                submitted.result === "success" ? "accepted" : JSON.stringify(submitted),
              (error: Error) => error.message,
            );
        }),
      /** The session host's Y.Doc: the digest of its state as a fresh document encodes it, and its Markdown. */
      hostState: () =>
        frameHost(first.document, async (_host, doc) => ({
          digest: hash(Y.encodeStateAsUpdate(doc)),
          markdown: yDocToMarkdown(doc),
        })),
      documents: async () =>
        (await route("GET")).body.documents as {
          path: string;
          status: string;
          reason?: string;
          head?: number;
        }[],
      hosted: (object = objectId) =>
        serviceRead(
          (engine) =>
            engine
              .prepare(
                "SELECT state,held_reason AS reason FROM hosted_documents WHERE workspace_id='workspace' AND object_id=?",
              )
              .get(object) as { state: string; reason: string | null } | undefined,
        ),
      started: (method: string) =>
        harness.calls.filter((call) => call.method === method && call.status === "started").length,
      /**
       * Resolves after a new reconciliation and two idle passes, or once the workspace is detached.
       */
      async settled() {
        // The first reconciliation to end, and then the first pass, may have begun before.
        const from = reconciliations;
        await vi.waitFor(
          () => {
            supervisor!.reconcile();
            expect(reconciliations).toBeGreaterThanOrEqual(from + 2);
          },
          { timeout: 30000 },
        );
        idlePasses = -1;
        await vi.waitFor(
          () => expect(idlePasses >= 2 || live().automationLedger("workspace") === null).toBe(true),
          { timeout: 30000 },
        );
      },
      /** The rows the service host wrote that the relay does not have. */
      unpushed: () =>
        serviceRead(
          (engine) =>
            engine
              .prepare(
                "SELECT origin_id,origin_seq,op_kind,payload_json FROM replication_log WHERE workspace_id='workspace' AND imported=0",
              )
              .all() as {
              origin_id: string;
              origin_seq: number;
              op_kind: string;
              payload_json: string;
            }[],
        ).filter(
          (row) =>
            relayRead
              .prepare(
                "SELECT 1 FROM sync_relay_log WHERE workspace_id='workspace' AND origin_id=? AND origin_seq=?",
              )
              .get(row.origin_id, row.origin_seq) === undefined,
        ),
      /** The operation the relay's log holds at each row's coordinates. A refused row holds `relay.refused`. */
      relayed: (rows: readonly { origin_id: string; origin_seq: number }[]) =>
        rows.map(
          (row) =>
            (
              relayRead
                .prepare(
                  "SELECT op_kind FROM sync_relay_log WHERE workspace_id='workspace' AND origin_id=? AND origin_seq=?",
                )
                .get(row.origin_id, row.origin_seq) as { op_kind: string } | undefined
            )?.op_kind,
        ),
      /** The last journal cursor the session host applied of a document, and the last it settled into the file. */
      settlement: (object = objectId) =>
        serviceRead(
          (engine) =>
            engine
              .prepare(`SELECT
        (SELECT COALESCE(MAX(journal_cursor),0) FROM live_device_update_applications WHERE workspace_id='workspace' AND object_id=?1) AS applied,
        (SELECT COALESCE(MAX(terminal_cursor),0) FROM live_device_settlements WHERE workspace_id='workspace' AND object_id=?1) AS settled`)
              .get(object) as { applied: number; settled: number },
        ),
    };
    await vi.waitFor(
      async () =>
        expect(await proof.documents()).toEqual([
          expect.objectContaining({ path: "docs/a.md", status: "ready" }),
        ]),
      { timeout: 30000 },
    );
    return { proof, close };
  } catch (error) {
    await close().catch(() => undefined);
    throw error;
  }
}
type SelfHostProof = Awaited<ReturnType<typeof openSelfHostProof>>["proof"];
// Resolves once the supervisor reconciled and the service host then found nothing to do for two passes in a row.
// It waits on the reconciliation itself, since a recovery probe can cut an idle host's pause to 250 ms.
// A quiet workspace pulls only for a relay change, so a count of its pulls says nothing of how many passes ran.
const settledPasses = (proof: SelfHostProof) => proof.settled();

async function withoutSeedNames(request: Request): Promise<Request> {
  const body = (await request.json()) as { ops?: { payload?: Record<string, unknown> }[] };
  for (const op of body.ops ?? []) {
    delete op.payload?.seedMomentId;
    delete op.payload?.seedBlobSha256;
  }
  const headers = new Headers(request.headers);
  headers.delete("content-length");
  return new Request(request.url, { method: "POST", headers, body: JSON.stringify(body) });
}

async function withSelfHostProof(
  name: string,
  run: (proof: SelfHostProof) => Promise<Record<string, unknown>>,
  useBrowser = false,
) {
  const { proof, close } = await openSelfHostProof(name, useBrowser);
  try {
    const results = await run(proof);
    expect(hash(readFileSync(proof.executable))).toBe(proof.expectedHash);
    writeFileSync(
      join(proof.root, "result.json"),
      JSON.stringify(
        {
          verdict: "PASS",
          executable: proof.executable,
          sha256: proof.expectedHash,
          harness: { calls: harness.calls, captures: harness.captures },
          results,
        },
        null,
        2,
      ),
    );
  } catch (error) {
    writeFileSync(
      join(proof.root, "failure.json"),
      JSON.stringify(
        {
          error: String(error),
          pulls: harness.pulls,
          calls: harness.calls,
          reports: proof.reports,
        },
        null,
        2,
      ),
    );
    await close().catch(() => undefined);
    throw error;
  }
  await close();
}

it.each(["names it", "names none"] as const)(
  "refuses edits under the seed editor after ordinary activation of a base that %s",
  async (naming) => {
    vi.stubEnv("DOHC_RELAY_ENGINE_API_MIN", "2");
    harness.unnamedSeeds = naming === "names none";
    try {
      await withSelfHostProof(
        `self-host-ordinary-seed-${naming.replace(" ", "-")}`,
        async (proof) => {
          await proof.stopSupervisor();
          const page = await proof.ownerDocument("docs/seeded.md", "From a file\n", {
            seeded: false,
          });
          const seed = await page.open();
          await proof.startSupervisor();
          const clients = [...Y.parseUpdateMeta(seed).to.keys()];
          expect(clients).toHaveLength(1);
          const [seedClientId] = clients as [number];
          const activation = await vi.waitFor(
            () => {
              const current = proof.activation(page.path);
              expect(current?.completed).toBe(true);
              return current!;
            },
            { timeout: 30_000 },
          );
          const { workspaceId, mainVersionId, objectId, lineageClaimId } = activation.binding;
          const document = { workspaceId, mainVersionId, objectId, lineageClaimId };
          const relay = (proof.storage as unknown as StorageContext).db;
          const basis = readOrdinaryActivationBasis(relay, document);
          expect(basis).toBeDefined();
          const base = JSON.parse(
            String(
              relay
                .prepare(
                  "SELECT payload_json FROM sync_relay_log WHERE workspace_id=? AND relay_seq=?",
                )
                .get(workspaceId, basis!.base_relay_seq)!.payload_json,
            ),
          );
          expect([typeof base.seedMomentId, typeof base.seedBlobSha256]).toEqual(
            naming === "names it" ? ["string", "string"] : ["undefined", "undefined"],
          );
          const rooms = createLiveRooms({
            storage: proof.storage,
            openSaver: proof.ownerFrameHost,
            maxUpdateBytes: profile.namedLive.host.maxSubmissionBytes,
            maxNoteBytes: profile.namedLive.host.maxAdmissionBytes,
            maxAppliedBytes: profile.namedLive.host.maxAppliedUpdateBytes,
            policy: profile.validation,
            validate: proof.validate,
          });
          const doc = new Y.Doc();
          const signal = AbortSignal.timeout(30_000);
          try {
            const room = rooms.join(await proof.ownerFrameHost(document, signal));
            try {
              const sync = await room.openSync(Y.encodeStateVector(doc), signal);
              try {
                Y.applyUpdate(doc, sync.missingStateUpdate);
              } finally {
                sync.close();
              }
              expect(doc.getMap("meta").get("schemaVersion")).toBe(2);
              expect(yDocToMarkdown(doc)).toBe("From a file\n");
              expect(Y.decodeStateVector(Y.encodeStateVector(doc)).has(seedClientId)).toBe(true);
              const before = Y.encodeStateVector(doc);
              doc.clientID = seedClientId;
              doc.getMap("frontmatter").set("property", "new value");
              const updateBytes = Y.encodeStateAsUpdate(doc, before);
              const result = await room.submit(
                { deliveryId: randomUUID(), updateDigest: hash(updateBytes), updateBytes },
                signal,
              );
              expect(result).toEqual({ result: "refused", reason: "provenance-refused" });
              return { objectId: page.objectId, seedClientId, result };
            } finally {
              room.close();
            }
          } finally {
            doc.destroy();
            await rooms.close();
          }
        },
      );
    } finally {
      harness.unnamedSeeds = false;
      vi.unstubAllEnvs();
    }
  },
  120_000,
);

// The live journal row of an accepted edit, as `journal` reads it.
const journaled = (
  ack: { journalCursor: number; deliveryId: string; updateDigest: string },
  principal_kind = "owner",
  grant_id: string | null = null,
) => ({
  journal_cursor: ack.journalCursor,
  delivery_id: ack.deliveryId,
  update_digest: ack.updateDigest,
  principal_kind,
  grant_id,
});

// The owner stops live editing. The document's activation retires: what the
// host accepted settles and publishes, its replica parks the document, and
// the host releases its enrollment, keeping the store. `stopped` runs once
// Stop has answered, which resolves to Stop's answer.
async function stopLiveEditing(proof: SelfHostProof, stopped: () => unknown = () => {}) {
  const answer = (await proof.route("DELETE", { path: "docs/a.md", retire: true })).body;
  expect(answer).toMatchObject({ status: "retired" });
  await stopped();
  await vi.waitFor(
    () => {
      expect(proof.hosted()?.state).toBe("parked");
      expect(
        proof.storage.readServiceHostEnrollment("workspace", "docs/a.md")?.hostDrainedAtMs,
      ).not.toBeNull();
    },
    { timeout: 30000 },
  );
  return answer;
}

it(
  "parks a stopped document in its store and resumes it as a successor activation when it is shared again",
  () =>
    withSelfHostProof("self-host-park", async (proof) => {
      // The owner stops while the host holds a live edit it accepted and has neither settled nor pushed.
      harness.unreachable.add("sync.push");
      harness.unreachable.add("liveApplication.settle");
      const journal = proof.journal(),
        accepted = await proof.liveEdit("beforeStop", "live");
      const saved = proof.activation()!,
        before = await proof.hostState(),
        stores = readdirSync(proof.hostRoot);
      expect([...stores].sort()).toEqual([".recovery", basename(proof.store)].sort());
      expect(before.markdown).toBe(
        "---\nbeforeActivation: ordinary-owner\nbeforeStop: live\n---\n\nHello\n",
      );
      const waiting = proof.unpushed();
      expect(waiting.map((row) => row.op_kind)).toEqual(["ydoc.update", "live.audit.application"]);
      const unsettled = proof.settlement();
      expect(unsettled.applied).toBe(accepted.journalCursor);
      expect(unsettled.settled).toBeLessThan(accepted.journalCursor);
      const stop = await stopLiveEditing(proof, () => {
        harness.unreachable.delete("sync.push");
        harness.unreachable.delete("liveApplication.settle");
      });
      // Stop settled what the host accepted into the file before it parked.
      expect(proof.settlement()).toEqual({
        applied: accepted.journalCursor,
        settled: accepted.journalCursor,
      });
      expect(
        proof.serviceRead((engine) =>
          engine
            .prepare(
              "SELECT blob_sha256 FROM hosted_parked_snapshots WHERE workspace_id='workspace' AND object_id=?",
            )
            .all(saved.source.objectId),
        ),
      ).toEqual([{ blob_sha256: hash(Buffer.from(before.markdown)) }]);
      // Its retirement published that work as it was written before the document parked.
      expect(proof.relayed(waiting)).toEqual(["ydoc.update", "live.audit.application"]);
      // The relay's live journal still holds the edit, through the cursor Stop answered with.
      expect(stop.acceptedCursor).toBe(accepted.journalCursor);
      expect(
        proof.relayRead
          .prepare(
            "SELECT delivery_id,update_digest FROM sync_relay_live_update_journal WHERE workspace_id='workspace' AND object_id=? AND journal_cursor=?",
          )
          .get(saved.source.objectId, accepted.journalCursor),
      ).toEqual({ delivery_id: accepted.deliveryId, update_digest: accepted.updateDigest });
      const captures = harness.captures.length;
      expect((await proof.route("POST", { path: "docs/a.md" })).status).toBe(202);
      await vi.waitFor(
        async () => expect(await proof.documents()).toEqual([proof.ready("docs/a.md")]),
        { timeout: 30000 },
      );
      // It resumed as the successor of its retired activation, from one capture, in
      // the store it parked in, with its Y.Doc as it was.
      const successor = proof.activation()!;
      expect(successor.activationId).not.toBe(saved.activationId);
      expect(successor.source.predecessorActivationId).toBe(saved.activationId);
      expect(successor.source.fullStateDigest).toBe(before.digest);
      expect(harness.captures.slice(captures)).toEqual([
        {
          activationId: successor.activationId,
          requestedActivationId: undefined,
          source: successor.source,
        },
      ]);
      expect(readdirSync(proof.hostRoot)).toEqual(stores);
      expect(proof.hosted()).toEqual({ state: "ready", reason: null });
      const after = await proof.hostState();
      expect(after).toEqual(before);
      // Its state is the retired activation's boundary, so it journals no seed, and live editing continues at the next cursor.
      const continued = await proof.liveEdit("afterShare", "live");
      expect(proof.journal()).toEqual([...journal, journaled(accepted), journaled(continued)]);
      expect(continued.journalCursor).toBe(accepted.journalCursor + 1);
      return {
        activationId: saved.activationId,
        successor: successor.activationId,
        store: proof.store,
        ydoc: after,
      };
    }),
  120000,
);

// The edit at `cursor` settled into the file of a document that then parked:
// the session host applied and settled it, the relay recorded it as the owner
// tip, the relay's journal holds that same edit there, and the parked head is
// the Markdown with it.
function expectParkedWith(proof: SelfHostProof, cursor: number, markdown: string) {
  expect(proof.hosted()?.state).toBe("parked");
  expect(proof.settlement()).toEqual({ applied: cursor, settled: cursor });
  expect(proof.ownerTip()).toBe(cursor);
  const delivery = proof.deliveryAt(cursor);
  expect(delivery.accepted).toBeDefined();
  expect(delivery.accepted).toBe(delivery.applied);
  expect(
    proof.serviceRead((engine) =>
      engine
        .prepare(
          "SELECT blob_sha256 FROM hosted_parked_snapshots WHERE workspace_id='workspace' AND object_id=?",
        )
        .all(proof.objectId),
    ),
  ).toEqual([{ blob_sha256: hash(Buffer.from(markdown)) }]);
}

// The engine applies a live edit, and its reply carrying the ACK has not
// reached the relay when the owner stops. Stop delivers before it fences, so
// it waits for that reply, which arrives once Stop reaches the daemon. A reply
// that arrives after the fence, too late to be recorded, is no longer covered.
it(
  "settles a live edit whose application reply was held when Stop reached the host, then parks (no reply after the fence)",
  () =>
    withSelfHostProof("self-host-stop-held", async (proof) => {
      const markdown = await proof.markdownWith("heldAtStop", "live");
      const held = proof.holdApplication();
      const edit = proof.liveEdit("heldAtStop", "live").then(
        () => "accepted",
        () => "refused",
      );
      await held.applied;
      const cursor = proof.settlement().applied;
      expect(proof.ownerTip()).toBeLessThan(cursor);
      // The running daemon's Stop reads the retirable activation first, before it waits for the held delivery.
      let reached!: () => void;
      const reachedHost = new Promise<void>((resolve) => {
        reached = resolve;
      });
      const retirable = proof.storage.retirableServiceActivation.bind(proof.storage);
      vi.spyOn(proof.storage, "retirableServiceActivation").mockImplementation((document) => {
        reached();
        return retirable(document);
      });
      const stopping = stopLiveEditing(proof);
      await reachedHost;
      held.release();
      const stop = await stopping;
      await edit;
      expect(stop.acceptedCursor).toBe(cursor);
      expectParkedWith(proof, cursor, markdown);
      return { cursor, acceptedCursor: stop.acceptedCursor };
    }),
  120000,
);

it(
  "settles a live edit its daemon applied before it went, after a refused Stop no daemon saw and a retry, then parks (no Stop accepted without a daemon)",
  () =>
    withSelfHostProof("self-host-stop-restart", async (proof) => {
      const markdown = await proof.markdownWith("beforeRestart", "live");
      const held = proof.holdApplication();
      const edit = proof.liveEdit("beforeRestart", "live").then(
        () => "accepted",
        () => "refused",
      );
      await held.applied;
      const cursor = proof.settlement().applied;
      await proof.stopSupervisor();
      expect(await edit).toBe("refused");
      expect(proof.ownerTip()).toBeLessThan(cursor);
      expect(proof.settlement().settled).toBeLessThan(cursor);
      const refused = await proof.route("DELETE", { path: "docs/a.md", retire: true });
      expect(refused.status).toBe(409);
      expect(refused.body).toMatchObject({
        ok: false,
        code: "host-not-loaded",
        sessionHost: "starting",
      });
      expect(proof.storage.readServiceHostEnrollment("workspace", "docs/a.md")).toMatchObject({
        enabled: true,
        retired: false,
      });
      await proof.startSupervisor();
      await vi.waitFor(
        async () =>
          expect(await proof.documents()).toEqual([
            expect.objectContaining({ path: "docs/a.md", status: "ready" }),
          ]),
        { timeout: 30000 },
      );
      const stop = await stopLiveEditing(proof);
      expect(stop.acceptedCursor).toBe(cursor);
      expectParkedWith(proof, cursor, markdown);
      return { cursor, acceptedCursor: stop.acceptedCursor };
    }),
  120000,
);

it(
  "settles a live edit its daemon applied before it went, after the share was deleted, then parks",
  () =>
    withSelfHostProof("self-host-share-deleted", async (proof) => {
      const markdown = await proof.markdownWith("beforeDeletion", "live");
      const held = proof.holdApplication();
      const edit = proof.liveEdit("beforeDeletion", "live").then(
        () => "accepted",
        () => "refused",
      );
      await held.applied;
      const cursor = proof.settlement().applied;
      await proof.stopSupervisor();
      expect(await edit).toBe("refused");
      expect(proof.ownerTip()).toBeLessThan(cursor);
      expect(proof.storage.revokeShare("share", Date.now())).toBe(true);
      expect(proof.storage.readServiceHostEnrollment("workspace", "docs/a.md")).toMatchObject({
        enabled: true,
        retired: false,
      });
      const captures = harness.captures.length;
      await proof.startSupervisor();
      await vi.waitFor(
        () => {
          expect(proof.hosted()?.state).toBe("parked");
          expect(proof.storage.readServiceHostEnrollment("workspace", "docs/a.md")).toMatchObject({
            retired: true,
            hostDrainedAtMs: expect.any(Number),
          });
        },
        { timeout: 30000 },
      );
      expectParkedWith(proof, cursor, markdown);
      // The replacement settled from durable state, loading no session that could deliver.
      expect(harness.captures.length).toBe(captures);
      return { cursor };
    }),
  120000,
);

it(
  "refuses a live edit after the share was deleted, and parks with the edit accepted before it",
  () =>
    withSelfHostProof("self-host-share-deleted-open", async (proof) => {
      const markdown = await proof.markdownWith("beforeDeletion", "live");
      const accepted = await proof.liveEdit("beforeDeletion", "live");
      const document = { workspaceId: "workspace", objectId: proof.activation()!.source.objectId };
      const refused = await proof.liveEditAfter(() => {
        expect(proof.storage.revokeShare("share", Date.now())).toBe(true);
        expect(proof.storage.readServiceHostEnrollment("workspace", "docs/a.md")).toMatchObject({
          enabled: true,
          retired: false,
        });
        expect(proof.storage.serviceHostDocumentEnabled(document)).toBe(false);
      });
      expect(refused).toBe("Named host standing changed.");
      await vi.waitFor(
        () => {
          expect(proof.hosted()?.state).toBe("parked");
          expect(proof.storage.readServiceHostEnrollment("workspace", "docs/a.md")).toMatchObject({
            retired: true,
            hostDrainedAtMs: expect.any(Number),
          });
        },
        { timeout: 30000 },
      );
      expectParkedWith(proof, accepted.journalCursor, markdown);
      expect(proof.deliveryAt(accepted.journalCursor + 1).accepted).toBeUndefined();
      return { cursor: accepted.journalCursor, refused };
    }),
  120000,
);

it(
  "keeps collaborators editing a live note while the owner's other device edits it through sync",
  () =>
    withSelfHostProof("self-host-owner-device-edit", async (proof) => {
      const { workspaceId, mainVersionId, objectId, lineageClaimId } = proof.activation()!.binding;
      const document = { workspaceId, mainVersionId, objectId, lineageClaimId };
      const activations = proof.activations().length,
        captures = proof.started("captureOwnerActivation"),
        registrations = proof.started("liveApplication.register");
      const rooms = createLiveRooms({
        storage: proof.storage,
        openSaver: proof.ownerFrameHost,
        maxUpdateBytes: profile.namedLive.host.maxSubmissionBytes,
        maxNoteBytes: profile.namedLive.host.maxAdmissionBytes,
        maxAppliedBytes: profile.namedLive.host.maxAppliedUpdateBytes,
        policy: profile.validation,
        validate: proof.validate,
      });
      const roomDoc = new Y.Doc();
      const signal = AbortSignal.timeout(90_000);
      const submitTo =
        (
          doc: Y.Doc,
          send: (submission: {
            deliveryId: string;
            updateDigest: string;
            updateBytes: Uint8Array;
          }) => Promise<{ result: string }>,
        ) =>
        (key: string) => {
          const before = Y.encodeStateVector(doc);
          doc.getMap("frontmatter").set(key, "collaborator");
          const updateBytes = Y.encodeStateAsUpdate(doc, before);
          return send({
            deliveryId: randomUUID(),
            updateDigest: hash(updateBytes),
            updateBytes,
          }).then(
            (submitted) =>
              submitted.result === "success" ? "accepted" : JSON.stringify(submitted),
            (error: Error) => error.message,
          );
        };
      let session: unknown;
      try {
        const room = rooms.join(await proof.collaboratorFrameHost(document));
        try {
          const sync = await room.openSync(Y.encodeStateVector(roomDoc), signal);
          const feed = new AbortController();
          let feedError: unknown;
          try {
            Y.applyUpdate(roomDoc, sync.missingStateUpdate);
            void (async () => {
              for (;;) {
                const lease = await sync.nextApplied(AbortSignal.any([signal, feed.signal]));
                try {
                  Y.applyUpdate(roomDoc, lease.value.updateBytes);
                } finally {
                  lease.release();
                }
              }
            })().catch((error: unknown) => {
              if (!feed.signal.aborted) feedError = error;
            });
            const inRoom = submitTo(roomDoc, (submission) => room.submit(submission, signal));
            session = await proof.frameHost(
              document,
              async (host, doc) => {
                const direct = submitTo(doc, (submission) => host.submit(submission, signal));
                const beforeDevice = [await direct("beforeDevice"), await inRoom("roomBefore")];
                await proof.ownerEdit((owner) =>
                  owner.getMap("frontmatter").set("ownerDevice", "ordinary"),
                );
                await proof.settled();
                const hosted = proof.hosted();
                const afterDevice = [await direct("afterDevice"), await inRoom("roomAfter")];
                return { beforeDevice, hosted, afterDevice };
              },
              "collaborator",
            );
            expect(session).toEqual({
              beforeDevice: ["accepted", "accepted"],
              hosted: { state: "ready", reason: null },
              afterDevice: ["accepted", "accepted"],
            });
            await vi.waitFor(
              () => {
                expect(feedError).toBeUndefined();
                expect(yDocToMarkdown(roomDoc)).toContain("\nownerDevice: ordinary\n");
              },
              { timeout: 30000 },
            );
          } finally {
            feed.abort();
            sync.close();
          }
        } finally {
          room.close();
        }
      } finally {
        roomDoc.destroy();
        await rooms.close();
      }
      const reopened = await proof.liveEdit("reopened", "collaborator", document, "collaborator");
      await vi.waitFor(
        async () => {
          const { markdown } = await proof.hostState();
          for (const line of [
            "beforeDevice: collaborator",
            "roomBefore: collaborator",
            "ownerDevice: ordinary",
            "afterDevice: collaborator",
            "roomAfter: collaborator",
            "reopened: collaborator",
          ])
            expect(markdown).toContain(`\n${line}\n`);
        },
        { timeout: 30000 },
      );
      expect(proof.activations()).toHaveLength(activations);
      expect(proof.started("captureOwnerActivation")).toBe(captures);
      expect(proof.started("liveApplication.register")).toBe(registrations);
      const viewer = {
        kind: "named" as const,
        workspaceId: "workspace",
        shareId: "share",
        grantId: "grant",
      };
      expect(await proof.ticketFor({ ...viewer, userId: "stranger" })).toBeUndefined();
      expect(
        await proof.ticketFor({ ...viewer, grantId: "grant-unknown", userId: "stranger" }),
      ).toBeUndefined();
      return { session, reopened };
    }),
  120000,
);

const bothReady = (proof: SelfHostProof) =>
  vi.waitFor(
    async () =>
      expect(await proof.documents()).toEqual([proof.ready("docs/a.md"), proof.ready("docs/b.md")]),
    { timeout: 30000 },
  );

// A stopped document's own output is pushed before it parks, so the write
// here is its sibling's.
it(
  "pushes a write the host accepted before it reconnected, while another document resumes as a successor",
  () =>
    withSelfHostProof("self-host-reconnect", async (proof) => {
      const second = await proof.ownerDocument("docs/b.md", "Second\n");
      await bothReady(proof);
      const saved = proof.activation()!;
      await stopLiveEditing(proof);
      // While docs/a.md is stopped its owner edits it on their device, where no session host admits the edit.
      await proof.ownerEdit((doc) =>
        doc.getMap("frontmatter").set("whileStopped", "ordinary-owner"),
      );
      // The host accepts and settles a live edit of docs/b.md. Its pushes fail before they reach the engine, so the write waits in its store.
      harness.unreachable.add("sync.push");
      const accepted = await proof.liveEdit("beforeReconnect", "accepted", second.document);
      await vi.waitFor(
        () =>
          expect(proof.settlement(second.objectId)).toEqual({
            applied: accepted.journalCursor,
            settled: accepted.journalCursor,
          }),
        { timeout: 30000 },
      );
      const waiting = proof.unpushed();
      expect(
        waiting.map((row) => [row.op_kind, JSON.parse(row.payload_json).objectId ?? null]),
      ).toEqual([
        ["ydoc.update", second.objectId],
        ["live.audit.application", second.objectId],
        ["live.audit.settlement", null],
        ["moment.append", second.objectId],
      ]);
      expect((await proof.route("POST", { path: "docs/a.md" })).status).toBe(202);
      // The daemon goes, and the supervisor reconnects with another. docs/a.md resumes as a successor holding the owner's edit.
      const before = proof.live().coordinate.connectionId;
      await proof.retire();
      await vi.waitFor(
        async () => {
          expect(proof.live().coordinate.connectionId).not.toBe(before);
          expect(await proof.documents()).toEqual([
            proof.ready("docs/a.md"),
            proof.ready("docs/b.md"),
          ]);
        },
        { timeout: 30000 },
      );
      expect(proof.activation()!.source.predecessorActivationId).toBe(saved.activationId);
      expect((await proof.hostState()).markdown).toBe(
        "---\nbeforeActivation: ordinary-owner\nwhileStopped: ordinary-owner\n---\n\nHello\n",
      );
      expect(proof.hosted()).toEqual({ state: "ready", reason: null });
      // The write still waits, as it was written.
      expect(proof.unpushed()).toEqual(expect.arrayContaining(waiting));
      // Once pushes reach the engine again, the accepted write reaches the relay as it was written, not as refusals.
      harness.unreachable.delete("sync.push");
      await vi.waitFor(() => expect(proof.unpushed()).toEqual([]), { timeout: 30000 });
      expect(proof.relayed(waiting)).toEqual([
        "ydoc.update",
        "live.audit.application",
        "live.audit.settlement",
        "moment.append",
      ]);
      expect(proof.hosted()).toEqual({ state: "ready", reason: null });
      expect(proof.hosted(second.objectId)).toEqual({ state: "ready", reason: null });
      return {
        accepted,
        waiting: waiting.map(({ origin_id, origin_seq, op_kind }) => ({
          origin_id,
          origin_seq,
          op_kind,
        })),
        reconnected: proof.live().coordinate.connectionId,
      };
    }),
  120000,
);

it(
  "retires a stopped document while another stays live, then resumes it as a successor",
  () =>
    withSelfHostProof("self-host-successor", async (proof) => {
      const second = await proof.ownerDocument("docs/b.md", "Second\n");
      await bothReady(proof);
      const predecessor = proof.activation()!,
        P = predecessor.activationId,
        journal = proof.journal(),
        secondJournal = proof.journal(second.objectId);
      const enrollment = (hostDrainedAtMs: unknown) => ({
        workspaceId: "workspace",
        objectId: proof.objectId,
        path: "docs/a.md",
        ownerUserId: proof.ownerUserId,
        shareId: "share",
        replicationEpoch: predecessor.source.replicationEpoch,
        streamIdentity: predecessor.source.streamIdentity,
        ownerStop: "retire",
        enabled: false,
        retired: true,
        runToken: expect.any(Number),
        updatedAtMs: expect.any(Number),
        hostDrainedAtMs,
        // The share enrolled it and Stop leaves demand as it is, so nothing asked for it.
        ownerDemand: false,
        demandAtMs: null,
        note: {
          generation: 1,
          state: "off",
          reason: "stopped",
          cause: null,
          sinceMs: expect.any(Number),
          changedBy: `person:${proof.ownerUserId}`,
        },
      });
      const parking = { status: "pending", reason: "parking" },
        onlyParking = () => expect(harness.releases).toEqual(harness.releases.map(() => parking));
      const sibling = () => ({
        tip: proof.ownerTips(second.objectId).current,
        ...proof.settlement(second.objectId),
      });
      expect(proof.activations()).toEqual([
        {
          activation_id: P,
          predecessor_activation_id: null,
          state_digest: predecessor.source.fullStateDigest,
          completed: 1,
          retire_accepted_cursor: null,
          retired: 0,
          boundary: null,
          stateDropped: 0,
        },
      ]);

      // From here each push answers that nothing is left, and none reaches the engine.
      harness.unpublished = true;
      const accepted = await proof.liveEdit("beforeStop", "live");
      expect((await proof.route("DELETE", { path: "docs/a.md", retire: true })).body).toEqual({
        ok: true,
        path: "docs/a.md",
        objectId: proof.objectId,
        status: "retired",
        acceptedCursor: accepted.journalCursor,
        changed: true,
        record: expect.objectContaining({ state: "off", reason: "stopped" }),
        actions: expect.any(Array),
      });
      const retiring = {
        activation_id: P,
        predecessor_activation_id: null,
        state_digest: predecessor.source.fullStateDigest,
        completed: 1,
        retire_accepted_cursor: accepted.journalCursor,
        retired: 0,
        boundary: null,
        stateDropped: 0,
      };
      // Retirement settled the edit and its replica confirmed the document left. The engine still will not release it:
      // its replica cannot park it while that output has not reached the relay.
      await vi.waitFor(() => expect(harness.releases).toContainEqual(parking), { timeout: 30000 });
      onlyParking();
      expect(
        proof.unpushed().map((row) => [row.op_kind, JSON.parse(row.payload_json).objectId ?? null]),
      ).toEqual([
        ["ydoc.update", proof.objectId],
        ["live.audit.application", proof.objectId],
        ["live.audit.settlement", null],
        ["moment.append", proof.objectId],
      ]);
      expect(proof.settlement()).toEqual({
        applied: accepted.journalCursor,
        settled: accepted.journalCursor,
      });
      expect(proof.hosted()).toEqual({ state: "ready", reason: null });
      expect(proof.activations()).toEqual([retiring]);
      expect(proof.ownerTips()).toEqual({
        current: [{ tip_cursor: accepted.journalCursor }],
        retired: [],
      });
      expect(proof.storage.readServiceHostEnrollment("workspace", "docs/a.md")).toEqual(
        enrollment(null),
      );
      expect(await proof.documents()).toEqual([proof.ready("docs/b.md")]);

      // Meanwhile docs/b.md accepts a live edit, and the host delivers it.
      const during = await proof.liveEdit("duringRetirement", "live", second.document);
      await vi.waitFor(
        () =>
          expect(sibling()).toEqual({
            tip: [{ tip_cursor: during.journalCursor }],
            applied: during.journalCursor,
            settled: during.journalCursor,
          }),
        { timeout: 30000 },
      );
      expect(proof.journal(second.objectId)).toEqual([...secondJournal, journaled(during)]);
      onlyParking();
      expect(proof.activations()).toEqual([retiring]);

      // The relay restarts inside the retirement and reopens its storage from its durable files. The retirement is still open,
      // the daemon after it reaches the same barrier, and docs/b.md stays live.
      const beforeRestart = harness.releases.length,
        relayBefore = proof.storage;
      await proof.restartRelay();
      expect(() => relayBefore.readServiceHostEnrollment("workspace", "docs/a.md")).toThrow(
        "Relay storage is unavailable.",
      );
      expect(proof.storage.readServiceHostEnrollment("workspace", "docs/a.md")).toEqual(
        enrollment(null),
      );
      expect(proof.activations()).toEqual([retiring]);
      await vi.waitFor(() => expect(harness.releases.length).toBeGreaterThan(beforeRestart), {
        timeout: 30000,
      });
      onlyParking();
      const afterRestart = await proof.liveEdit("afterRestart", "live", second.document);
      await vi.waitFor(
        () =>
          expect(sibling()).toEqual({
            tip: [{ tip_cursor: afterRestart.journalCursor }],
            applied: afterRestart.journalCursor,
            settled: afterRestart.journalCursor,
          }),
        { timeout: 30000 },
      );
      expect(proof.journal(second.objectId)).toEqual([
        ...secondJournal,
        journaled(during),
        journaled(afterRestart),
      ]);
      const secondMarkdown =
        "---\nafterRestart: live\nbeforeActivation: ordinary-owner\nduringRetirement: live\n---\n\nSecond\n";
      // The settlement commits before the engine writes the file.
      await vi.waitFor(
        () => expect(readFileSync(join(proof.store, "docs/b.md"), "utf8")).toBe(secondMarkdown),
        { timeout: 10000 },
      );
      expect(proof.activations()).toEqual([retiring]);

      // Pushes reach the engine again. Its replica parks the document and the engine releases it, and that reply is lost.
      let lost: Record<string, any> | undefined;
      harness.withhold = {
        method: "liveApplication.releaseActivation",
        when: (result) => result.status === "released",
        held: (result) => {
          lost = result;
        },
      };
      const waiting = proof.unpushed();
      harness.unpublished = false;
      await vi.waitFor(() => expect(lost).toBeDefined(), { timeout: 30000 });
      const receipt = {
        deliveryId: accepted.deliveryId,
        updateDigest: accepted.updateDigest,
        journalCursor: accepted.journalCursor,
        acceptingHostEpoch: accepted.acceptingHostEpoch,
      };
      // Its boundary is its last receipt, after two events: its seed and the live edit.
      expect(lost).toEqual({
        status: "released",
        replayed: false,
        boundary: {
          terminalReceipt: receipt,
          eventCount: 2,
          historyEvidenceDigest: expect.stringMatching(/^[0-9a-f]{64}$/),
        },
      });
      expect(proof.hosted()).toEqual({ state: "parked", reason: null });
      expect(proof.activations()).toEqual([retiring]);
      expect(proof.ownerTips()).toEqual({
        current: [{ tip_cursor: accepted.journalCursor }],
        retired: [],
      });
      // Without the reply the daemon goes, and the next one's release replays it.
      await proof.retire();
      await vi.waitFor(
        () => {
          expect(proof.activations()).toEqual([
            { ...retiring, retired: 1, boundary: lost!.boundary, stateDropped: 1 },
          ]);
          expect(proof.storage.readServiceHostEnrollment("workspace", "docs/a.md")).toEqual(
            enrollment(expect.any(Number)),
          );
        },
        { timeout: 30000 },
      );
      expect(harness.releases.slice(-2)).toEqual([lost, { ...lost, replayed: true }]);
      expect(harness.releases.slice(0, -2)).toEqual(
        harness.releases.slice(0, -2).map(() => parking),
      );
      expect(harness.releases.length).toBeGreaterThan(beforeRestart + 2);
      // The relay keeps its owner delivery in history, holds what was waiting as it was written, and the store holds the edit.
      expect(proof.ownerTips()).toEqual({
        current: [],
        retired: [{ activation_id: P, tip_cursor: accepted.journalCursor }],
      });
      expect(proof.unpushed()).toEqual([]);
      expect(proof.relayed(waiting)).toEqual(waiting.map((row) => row.op_kind));
      expect(proof.journal()).toEqual([...journal, journaled(accepted)]);
      const stopped = "---\nbeforeActivation: ordinary-owner\nbeforeStop: live\n---\n\nHello\n";
      expect(readdirSync(join(proof.store, "docs"))).toEqual(["b.md"]);
      expect(
        proof.serviceRead((engine) =>
          engine
            .prepare(
              "SELECT blob_sha256 FROM hosted_parked_snapshots WHERE workspace_id='workspace' AND object_id=?",
            )
            .all(proof.objectId),
        ),
      ).toEqual([{ blob_sha256: hash(Buffer.from(stopped)) }]);
      expect(await proof.documents()).toEqual([proof.ready("docs/b.md")]);

      // Its owner edits it on their device while it is stopped, so its state differs from the relay's journal. Resume activates a successor.
      await proof.ownerEdit((doc) =>
        doc.getMap("frontmatter").set("whileStopped", "ordinary-owner"),
      );
      const captures = harness.captures.length;
      expect((await proof.route("POST", { path: "docs/a.md" })).status).toBe(202);
      await vi.waitFor(
        async () =>
          expect(await proof.documents()).toEqual([
            proof.ready("docs/a.md"),
            proof.ready("docs/b.md"),
          ]),
        { timeout: 30000 },
      );
      const successor = proof.activation()!,
        S = successor.activationId,
        resumed = await proof.hostState();
      const markdown =
        "---\nbeforeActivation: ordinary-owner\nbeforeStop: live\nwhileStopped: ordinary-owner\n---\n\nHello\n";
      expect(resumed).toEqual({ digest: successor.source.fullStateDigest, markdown });
      expect(S).not.toBe(P);
      expect(successor.completed).toBe(true);
      expect(successor.source).toEqual({
        ...predecessor.source,
        committedCursor: expect.any(Number),
        sourceMomentId: expect.stringMatching(/^moment-ydoc-apply-[0-9a-f]{64}$/),
        sourceDigest: hash(Buffer.from(markdown)),
        sourceByteLength: Buffer.byteLength(markdown),
        nativeHeadSequence: expect.any(Number),
        fullStateDigest: resumed.digest,
        fullStateByteLength: successor.fullState.byteLength,
        predecessorActivationId: P,
      });
      expect(harness.captures.slice(captures)).toEqual([
        { activationId: S, requestedActivationId: undefined, source: successor.source },
      ]);
      const retired = { ...retiring, retired: 1, boundary: lost!.boundary, stateDropped: 1 };
      const current = {
        activation_id: S,
        predecessor_activation_id: P,
        state_digest: resumed.digest,
        completed: 1,
        retire_accepted_cursor: null,
        retired: 0,
        boundary: null,
        stateDropped: 0,
      };
      expect(proof.activations()).toEqual([retired, current]);
      // Its seed is the next row of the relay's journal: the owner's full state, which the session host applied and settled.
      const seed = afterRestart.journalCursor + 1,
        seeded = proof.deliveryAt(seed);
      expect(seeded.accepted).toMatch(/^owner-delivery-[0-9a-f]{64}$/);
      expect(seeded.applied).toBe(seeded.accepted);
      const seedRow = journaled({
        journalCursor: seed,
        deliveryId: seeded.accepted!,
        updateDigest: resumed.digest,
      });
      expect(proof.journal()).toEqual([...journal, journaled(accepted), seedRow]);
      expect(proof.ownerTips()).toEqual({
        current: [{ tip_cursor: seed }],
        retired: [{ activation_id: P, tip_cursor: accepted.journalCursor }],
      });
      expect(proof.settlement()).toEqual({ applied: seed, settled: seed });
      expect(proof.hosted()).toEqual({ state: "ready", reason: null });
      // The settlement commits before the engine writes the file.
      await vi.waitFor(
        () => expect(readFileSync(join(proof.store, "docs/a.md"), "utf8")).toBe(markdown),
        { timeout: 10000 },
      );
      expect(readdirSync(proof.hostRoot).sort()).toEqual(
        [".recovery", basename(proof.store)].sort(),
      );
      expect(readdirSync(join(proof.store, "docs"))).toEqual(["a.md", "b.md"]);

      // The collaborator edits it live through the successor.
      const collaborated = await proof.liveEdit("collaborator", "named", undefined, "collaborator");
      expect(proof.journal()).toEqual([
        ...journal,
        journaled(accepted),
        seedRow,
        journaled(collaborated, "named", "grant"),
      ]);
      await vi.waitFor(
        () => {
          expect(proof.ownerTips()).toEqual({
            current: [{ tip_cursor: collaborated.journalCursor }],
            retired: [{ activation_id: P, tip_cursor: accepted.journalCursor }],
          });
          expect(proof.settlement()).toEqual({
            applied: collaborated.journalCursor,
            settled: collaborated.journalCursor,
          });
        },
        { timeout: 30000 },
      );
      const edited =
        "---\nbeforeActivation: ordinary-owner\nbeforeStop: live\ncollaborator: named\nwhileStopped: ordinary-owner\n---\n\nHello\n";
      expect((await proof.hostState()).markdown).toBe(edited);
      await vi.waitFor(
        () => expect(readFileSync(join(proof.store, "docs/a.md"), "utf8")).toBe(edited),
        { timeout: 10000 },
      );
      expect(proof.activations()).toEqual([retired, current]);
      const listed = await proof.documents();
      expect(listed).toEqual([proof.ready("docs/a.md"), proof.ready("docs/b.md")]);
      // Each note's `head` is the position its last live edit was given, not only what a query says.
      expect(listed.map((row) => row.head)).toEqual([
        collaborated.journalCursor,
        afterRestart.journalCursor,
      ]);
      // docs/b.md holds exactly its own live edits.
      expect(proof.journal(second.objectId)).toEqual([
        ...secondJournal,
        journaled(during),
        journaled(afterRestart),
      ]);
      expect(readFileSync(join(proof.store, "docs/b.md"), "utf8")).toBe(secondMarkdown);
      return {
        predecessor: P,
        successor: S,
        releases: harness.releases,
        accepted,
        seed,
        collaborated,
      };
    }),
  180000,
);

it(
  "converges on the next pull after the reply to a hosted commit is lost, and applies nothing twice",
  () =>
    withSelfHostProof("self-host-commit", async (proof) => {
      // The host pulls docs/b.md only once its owner wrote all of it.
      harness.unreachable.add("sync.pullHosted");
      const second = await proof.ownerDocument("docs/b.md", "Second\n"),
        objectId = second.objectId;
      let commit: Record<string, any> | undefined;
      // The engine commits the pass that writes docs/b.md, and the reply never arrives.
      harness.withhold = {
        method: "sync.commitCursor",
        held: (result) => {
          commit = result;
        },
        when: () =>
          harness.pulls
            .at(-1)
            ?.changedPaths.some((row: { path: string }) => row.path === "docs/b.md") === true,
      };
      harness.unreachable.delete("sync.pullHosted");
      await vi.waitFor(() => expect(commit).toBeDefined(), { timeout: 30000 });
      expect(commit!.committed).toBe(true);
      // The owner's rows of docs/b.md, and what the replica made of them: its moments, and the Y.Doc updates it imported.
      const rows = `SELECT origin_id,origin_seq,op_kind FROM %s WHERE workspace_id='workspace' AND json_extract(payload_json,'$.objectId')=? AND origin_id NOT LIKE 'service-host:%' ORDER BY origin_id,origin_seq`;
      const relayed = proof.relayRead.prepare(rows.replace("%s", "sync_relay_log")).all(objectId);
      const applied = () =>
        proof.serviceRead((engine) => ({
          rows: engine.prepare(rows.replace("%s", "replication_log")).all(objectId),
          moments: engine
            .prepare(
              "SELECT moment_id FROM moments WHERE workspace_id='workspace' AND object_id=? ORDER BY moment_order",
            )
            .all(objectId)
            .map((row) => row.moment_id),
          updates: engine
            .prepare(`SELECT u.update_blob_sha256 FROM ydoc_updates u WHERE u.workspace_id='workspace' AND u.object_id=? AND EXISTS(SELECT 1 FROM replication_log l
      WHERE l.workspace_id=u.workspace_id AND l.imported=1 AND json_extract(l.payload_json,'$.updateBlobSha256')=u.update_blob_sha256) ORDER BY u.seq`)
            .all(objectId)
            .map((row) => row.update_blob_sha256),
        }));
      const committed = applied();
      expect(relayed.map((row) => row.op_kind)).toEqual(
        expect.arrayContaining(["moment.append", "ydoc.update"]),
      );
      expect(committed.rows).toEqual(relayed);
      // Without the reply the daemon goes, as after its deadline, and the supervisor starts another.
      const pulls = harness.pulls.length;
      await proof.retire();
      await bothReady(proof);
      expect(harness.pulls.length).toBeGreaterThan(pulls);
      const converged = applied();
      expect(converged.rows).toEqual(relayed);
      expect(converged.updates).toEqual(committed.updates);
      // Any moment after the commit is the host's own settlement, never one applied again.
      expect(converged.moments.slice(0, committed.moments.length)).toEqual(committed.moments);
      expect(new Set(converged.moments).size).toBe(converged.moments.length);
      expect(proof.hosted(objectId)?.state).toBe("ready");
      // The settlement commits before the engine writes the file.
      await vi.waitFor(
        () => expect(readFileSync(join(proof.store, "docs/b.md"), "utf8")).toBe(second.markdown()),
        { timeout: 10000 },
      );
      return {
        commit,
        relayed,
        committed,
        converged,
        pullsAfterReconnect: harness.pulls.slice(pulls),
      };
    }),
  120000,
);

it(
  "resumes a document its owner edited while live editing was stopped as a successor that holds the edit",
  () =>
    withSelfHostProof("self-host-refused", async (proof) => {
      const saved = proof.activation()!;
      await stopLiveEditing(proof);
      // The owner keeps editing on their device, where no session host admits the edit.
      await proof.ownerEdit((doc) =>
        doc.getMap("frontmatter").set("whileStopped", "ordinary-owner"),
      );
      const attempts = () => proof.started("captureOwnerActivation"),
        before = attempts();
      expect((await proof.route("POST", { path: "docs/a.md" })).status).toBe(202);
      await vi.waitFor(
        async () => expect(await proof.documents()).toEqual([proof.ready("docs/a.md")]),
        { timeout: 30000 },
      );
      // One capture, in the store it parked in, starts a successor holding the edit.
      expect(attempts()).toBe(before + 1);
      expect(proof.activation()!.source.predecessorActivationId).toBe(saved.activationId);
      const markdown =
        "---\nbeforeActivation: ordinary-owner\nwhileStopped: ordinary-owner\n---\n\nHello\n";
      expect((await proof.hostState()).markdown).toBe(markdown);
      // The settlement commits before the engine writes the file.
      await vi.waitFor(
        () => expect(readFileSync(join(proof.store, "docs/a.md"), "utf8")).toBe(markdown),
        { timeout: 10000 },
      );
      expect(proof.hosted()).toEqual({ state: "ready", reason: null });
      expect(readdirSync(proof.hostRoot).sort()).toEqual(
        [".recovery", basename(proof.store)].sort(),
      );
      // Later passes capture nothing more.
      await settledPasses(proof);
      expect(attempts()).toBe(before + 1);
      // The operator is told of nothing they need to do.
      expect(
        proof.reports.filter((report) =>
          report.startsWith(`Live editing of object ${proof.objectId} `),
        ),
      ).toEqual([]);
      return { attemptsBeforeResume: before, reports: proof.reports };
    }),
  120000,
);

it(
  "keeps a document retired without a Stop parked until an owner open reaches the route, which enrolls it as owner demand and starts a successor holding the edit made meanwhile",
  () =>
    withSelfHostProof("self-host-owner-open", async (proof) => {
      const saved = proof.activation()!;
      const second = await proof.ownerDocument("docs/b.md", "Second\n");
      await bothReady(proof);
      // The owner opens docs/b.md, so their demand keeps it hosted once the share goes. Only the share keeps docs/a.md.
      expect(await proof.route("POST", { path: "docs/b.md", open: true })).toMatchObject({
        status: 200,
        body: {
          ok: true,
          path: "docs/b.md",
          objectId: second.objectId,
          status: "ready",
          changed: false,
        },
      });
      expect(proof.storage.readServiceHostEnrollment("workspace", "docs/b.md")).toMatchObject({
        enabled: true,
        retired: false,
        ownerDemand: true,
      });
      expect(proof.storage.readServiceHostEnrollment("workspace", "docs/a.md")).toMatchObject({
        enabled: true,
        retired: false,
        ownerDemand: false,
        demandAtMs: null,
      });
      expect(proof.storage.revokeShare("share", Date.now())).toBe(true);
      await vi.waitFor(
        () => {
          expect(proof.hosted()?.state).toBe("parked");
          expect(proof.storage.readServiceHostEnrollment("workspace", "docs/a.md")).toMatchObject({
            retired: true,
            ownerStop: null,
            hostDrainedAtMs: expect.any(Number),
          });
        },
        { timeout: 30000 },
      );
      expect(proof.storage.readServiceHostEnrollment("workspace", "docs/b.md")).toMatchObject({
        enabled: true,
        retired: false,
      });
      // The owner keeps editing on their device, where no session host admits the edit.
      await proof.ownerEdit((doc) =>
        doc.getMap("frontmatter").set("whileRetired", "ordinary-owner"),
      );
      const attempts = () => proof.started("captureOwnerActivation"),
        before = attempts();
      // Until asked, passes capture nothing while docs/b.md keeps its workspace attached.
      await settledPasses(proof);
      expect(attempts()).toBe(before);
      expect(await proof.documents()).toEqual([proof.ready("docs/b.md")]);
      expect(proof.hosted()?.state).toBe("parked");
      // The desktop's owner open enrolls it again, as the owner's demand.
      expect(await proof.route("POST", { path: "docs/a.md", open: true })).toMatchObject({
        status: 202,
        body: {
          ok: true,
          path: "docs/a.md",
          objectId: proof.objectId,
          status: "preparing",
          changed: true,
        },
      });
      expect(proof.storage.readServiceHostEnrollment("workspace", "docs/a.md")).toMatchObject({
        enabled: true,
        retired: false,
        ownerStop: null,
        ownerDemand: true,
      });
      await vi.waitFor(
        async () =>
          expect(await proof.documents()).toEqual([
            proof.ready("docs/a.md"),
            proof.ready("docs/b.md"),
          ]),
        { timeout: 30000 },
      );
      // One capture starts a successor holding the edit.
      expect(attempts()).toBe(before + 1);
      expect(proof.activation()!.source.predecessorActivationId).toBe(saved.activationId);
      const markdown =
        "---\nbeforeActivation: ordinary-owner\nwhileRetired: ordinary-owner\n---\n\nHello\n";
      expect((await proof.hostState()).markdown).toBe(markdown);
      // The settlement commits before the engine writes the file.
      await vi.waitFor(
        () => expect(readFileSync(join(proof.store, "docs/a.md"), "utf8")).toBe(markdown),
        { timeout: 10000 },
      );
      expect(proof.hosted()).toEqual({ state: "ready", reason: null });
      return { attemptsBeforeOpen: before, reports: proof.reports };
    }),
  120000,
);

it(
  "reclaims a document only its owner's open keeps once idle past retention, and their next open starts a successor holding the edit made meanwhile",
  () =>
    withSelfHostProof("self-host-reclaim", async (proof) => {
      const saved = proof.activation()!;
      expect(await proof.route("POST", { path: "docs/a.md", open: true })).toMatchObject({
        status: 200,
        body: {
          ok: true,
          path: "docs/a.md",
          objectId: proof.objectId,
          status: "ready",
          changed: false,
        },
      });
      expect(proof.storage.revokeShare("share", Date.now())).toBe(true);
      // Within retention the sweep keeps it.
      expect(proof.storage.reclaimIdleLiveDocuments(Date.now())).toEqual([]);
      expect(proof.storage.readServiceHostEnrollment("workspace", "docs/a.md")).toMatchObject({
        enabled: true,
        retired: false,
        ownerDemand: true,
      });
      expect(
        proof.storage
          .reclaimIdleLiveDocuments(Date.now() + RECLAIM_RETENTION_MS + 1)
          .map((row) => row.path),
      ).toEqual(["docs/a.md"]);
      await vi.waitFor(
        () => {
          expect(proof.hosted()?.state).toBe("parked");
          expect(proof.storage.readServiceHostEnrollment("workspace", "docs/a.md")).toMatchObject({
            enabled: false,
            retired: true,
            ownerStop: null,
            ownerDemand: false,
            demandAtMs: null,
            hostDrainedAtMs: expect.any(Number),
          });
          expect(proof.activations()).toEqual([
            expect.objectContaining({ activation_id: saved.activationId, retired: 1 }),
          ]);
        },
        { timeout: 30000 },
      );
      // The owner keeps editing on their device, where no session host admits the edit.
      await proof.ownerEdit((doc) =>
        doc.getMap("frontmatter").set("whileReclaimed", "ordinary-owner"),
      );
      const attempts = () => proof.started("captureOwnerActivation"),
        before = attempts();
      // The desktop's owner open enrolls it again, as the owner's demand.
      expect(await proof.route("POST", { path: "docs/a.md", open: true })).toMatchObject({
        status: 202,
        body: {
          ok: true,
          path: "docs/a.md",
          objectId: proof.objectId,
          status: "preparing",
          changed: true,
        },
      });
      expect(proof.storage.readServiceHostEnrollment("workspace", "docs/a.md")).toMatchObject({
        enabled: true,
        retired: false,
        ownerStop: null,
        ownerDemand: true,
      });
      await vi.waitFor(
        async () => expect(await proof.documents()).toEqual([proof.ready("docs/a.md")]),
        { timeout: 30000 },
      );
      // One capture, in the store it parked in, starts a successor holding the edit.
      expect(attempts()).toBe(before + 1);
      expect(proof.activation()!.source.predecessorActivationId).toBe(saved.activationId);
      const markdown =
        "---\nbeforeActivation: ordinary-owner\nwhileReclaimed: ordinary-owner\n---\n\nHello\n";
      expect((await proof.hostState()).markdown).toBe(markdown);
      // The settlement commits before the engine writes the file.
      await vi.waitFor(
        () => expect(readFileSync(join(proof.store, "docs/a.md"), "utf8")).toBe(markdown),
        { timeout: 10000 },
      );
      expect(proof.hosted()).toEqual({ state: "ready", reason: null });
      return { attemptsBeforeOpen: before, reports: proof.reports };
    }),
  120000,
);

it(
  "keeps a reclaimed document departing when its owner's open enrolls it again before the host drains it, then starts a successor holding the edit made meanwhile",
  () =>
    withSelfHostProof("self-host-reclaim-reopen", async (proof) => {
      const saved = proof.activation()!;
      expect(await proof.route("POST", { path: "docs/a.md", open: true })).toMatchObject({
        status: 200,
        body: {
          ok: true,
          path: "docs/a.md",
          objectId: proof.objectId,
          status: "ready",
          changed: false,
        },
      });
      expect(proof.storage.revokeShare("share", Date.now())).toBe(true);
      harness.unreachable.add("liveApplication.releaseActivation");
      const releases = () => proof.started("liveApplication.releaseActivation"),
        replies = harness.releases.length;
      expect(
        proof.storage
          .reclaimIdleLiveDocuments(Date.now() + RECLAIM_RETENTION_MS + 1)
          .map((row) => row.path),
      ).toEqual(["docs/a.md"]);
      // The host asks to release the activation only once its replica confirmed the document left.
      await vi.waitFor(
        () => {
          expect(proof.hosted()?.state).toBe("parked");
          expect(releases()).toBeGreaterThan(0);
        },
        { timeout: 30000 },
      );
      // No release reached the engine, so the retirement is open and the host has not drained the document.
      expect(harness.releases.length).toBe(replies);
      const retiring = expect.objectContaining({
        activation_id: saved.activationId,
        retire_accepted_cursor: expect.any(Number),
        retired: 0,
      });
      expect(proof.activations()).toEqual([retiring]);
      expect(proof.storage.readServiceHostEnrollment("workspace", "docs/a.md")).toMatchObject({
        enabled: false,
        retired: true,
        ownerStop: null,
        ownerDemand: false,
        demandAtMs: null,
        hostDrainedAtMs: null,
      });
      // The owner keeps editing on their device, where no session host admits the edit.
      await proof.ownerEdit((doc) =>
        doc.getMap("frontmatter").set("whileReclaimed", "ordinary-owner"),
      );
      const attempts = () => proof.started("captureOwnerActivation"),
        before = attempts(),
        held = releases();
      // The desktop's owner open enrolls it again before the drain, as the owner's demand. Its retirement stays open.
      expect(await proof.route("POST", { path: "docs/a.md", open: true })).toMatchObject({
        status: 202,
        body: {
          ok: true,
          path: "docs/a.md",
          objectId: proof.objectId,
          status: "preparing",
          changed: true,
        },
      });
      expect(proof.storage.readServiceHostEnrollment("workspace", "docs/a.md")).toMatchObject({
        enabled: true,
        retired: false,
        ownerStop: null,
        ownerDemand: true,
        hostDrainedAtMs: null,
      });
      expect(proof.activations()).toEqual([retiring]);
      expect(proof.hosted()?.state).toBe("parked");
      // Releases reach the engine again. The activation retires, and the successor follows it.
      harness.unreachable.delete("liveApplication.releaseActivation");
      await vi.waitFor(
        async () => expect(await proof.documents()).toEqual([proof.ready("docs/a.md")]),
        { timeout: 30000 },
      );
      expect(harness.releases.at(-1)).toMatchObject({ status: "released" });
      // One capture, in the store it parked in, starts a successor holding the edit.
      expect(attempts()).toBe(before + 1);
      expect(proof.activation()!.source.predecessorActivationId).toBe(saved.activationId);
      expect(proof.activations()).toEqual([
        expect.objectContaining({ activation_id: saved.activationId, retired: 1 }),
        expect.objectContaining({
          predecessor_activation_id: saved.activationId,
          completed: 1,
          retired: 0,
        }),
      ]);
      // The host never drained the document.
      expect(proof.storage.readServiceHostEnrollment("workspace", "docs/a.md")).toMatchObject({
        enabled: true,
        retired: false,
        ownerStop: null,
        ownerDemand: true,
        hostDrainedAtMs: null,
      });
      const markdown =
        "---\nbeforeActivation: ordinary-owner\nwhileReclaimed: ordinary-owner\n---\n\nHello\n";
      expect((await proof.hostState()).markdown).toBe(markdown);
      // The settlement commits before the engine writes the file.
      await vi.waitFor(
        () => expect(readFileSync(join(proof.store, "docs/a.md"), "utf8")).toBe(markdown),
        { timeout: 10000 },
      );
      expect(proof.hosted()).toEqual({ state: "ready", reason: null });
      return {
        attemptsBeforeOpen: before,
        releasesHeld: held,
        releases: harness.releases,
        reports: proof.reports,
      };
    }),
  120000,
);

it(
  "retires a paused document's activation at once, and Resume starts a successor that holds the edit its owner made while paused",
  () =>
    withSelfHostProof("self-host-paused", async (proof) => {
      const saved = proof.activation()!,
        P = saved.activationId,
        [seed] = proof.journal() as {
          journal_cursor: number;
          delivery_id: string;
          update_digest: string;
        }[];
      expect(proof.journal()).toEqual([
        journaled({
          journalCursor: seed!.journal_cursor,
          deliveryId: seed!.delivery_id,
          updateDigest: seed!.update_digest,
        }),
      ]);
      const completed = {
        activation_id: P,
        predecessor_activation_id: null,
        state_digest: saved.source.fullStateDigest,
        completed: 1,
        retire_accepted_cursor: null,
        retired: 0,
        boundary: null,
        stateDropped: 0,
      };
      expect(proof.activations()).toEqual([completed]);
      // The owner's ordinary Y.Doc updates of docs/a.md the relay holds.
      const ownerUpdates = () =>
        proof.relayRead
          .prepare(`SELECT origin_id,origin_seq,json_extract(payload_json,'$.updateBlobSha256') AS update_sha256 FROM sync_relay_log
    WHERE workspace_id='workspace' AND op_kind='ydoc.update' AND json_extract(payload_json,'$.objectId')=? AND origin_id NOT LIKE 'service-host:%' ORDER BY origin_id,origin_seq`)
          .all(proof.objectId);
      const refused = () =>
        proof.serviceRead((engine) =>
          engine
            .prepare(
              "SELECT origin_id,origin_seq,update_sha256 FROM replication_refused_ydoc_blobs ORDER BY origin_id,origin_seq",
            )
            .all(),
        );
      // The Y.Doc updates the replica keeps queued, with the feed each arrived on.
      const queued = () =>
        proof.serviceRead((engine) =>
          engine
            .prepare(`SELECT u.origin_id,u.origin_seq,json_extract(l.payload_json,'$.updateBlobSha256') AS update_sha256,u.ingress_kind
    FROM ydoc_deferred_updates u JOIN replication_log l USING (workspace_id,origin_id,origin_seq) ORDER BY u.origin_id,u.origin_seq`)
            .all(),
        );
      const attempts = () => proof.started("captureOwnerActivation");

      // Pause: the activation retires at its seed, and the relay keeps its owner delivery in history.
      expect(await proof.route("DELETE", { path: "docs/a.md" })).toEqual({
        status: 200,
        body: {
          ok: true,
          path: "docs/a.md",
          objectId: proof.objectId,
          status: "paused",
          record: expect.objectContaining({ state: "off", reason: "paused" }),
          actions: expect.any(Array),
        },
      });
      await vi.waitFor(
        () => {
          expect(proof.hosted()).toEqual({ state: "parked", reason: null });
          expect(proof.storage.readServiceHostEnrollment("workspace", "docs/a.md")).toMatchObject({
            ownerStop: "pause",
            enabled: false,
            retired: false,
            hostDrainedAtMs: expect.any(Number),
          });
        },
        { timeout: 30000 },
      );
      const epoch = (
        proof.relayRead
          .prepare(
            "SELECT accepting_host_epoch FROM sync_relay_live_update_journal WHERE workspace_id='workspace' AND object_id=? AND journal_cursor=?",
          )
          .get(proof.objectId, seed!.journal_cursor) as { accepting_host_epoch: number }
      ).accepting_host_epoch;
      const boundary = {
        terminalReceipt: {
          deliveryId: seed!.delivery_id,
          updateDigest: seed!.update_digest,
          journalCursor: seed!.journal_cursor,
          acceptingHostEpoch: epoch,
        },
        eventCount: 1,
        historyEvidenceDigest: expect.stringMatching(/^[0-9a-f]{64}$/),
      };
      const retired = {
        ...completed,
        retire_accepted_cursor: seed!.journal_cursor,
        retired: 1,
        boundary,
        stateDropped: 1,
      };
      expect(proof.activations()).toEqual([retired]);
      const before = ownerUpdates();
      await proof.ownerEdit((doc) =>
        doc.getMap("frontmatter").set("whilePaused", "ordinary-owner"),
      );
      const edit = ownerUpdates().slice(before.length);
      expect(edit).toHaveLength(1);

      // Resume: one capture starts a successor of the retired activation, which holds the edit. Nothing holds the document.
      const captured = attempts();
      expect(await proof.route("POST", { path: "docs/a.md" })).toEqual({
        status: 202,
        body: {
          ok: true,
          path: "docs/a.md",
          objectId: proof.objectId,
          status: "preparing",
          changed: true,
          record: expect.objectContaining({ state: "starting" }),
          actions: ["stop"],
        },
      });
      await vi.waitFor(
        async () => {
          expect(await proof.documents()).toEqual([proof.ready("docs/a.md")]);
          expect(proof.activations()).toEqual([
            retired,
            expect.objectContaining({ predecessor_activation_id: P, completed: 1 }),
          ]);
        },
        { timeout: 30000 },
      );
      expect(attempts()).toBe(captured + 1);
      // Later passes capture nothing more, and the operator is told of nothing they need to do.
      await settledPasses(proof);
      expect(attempts()).toBe(captured + 1);
      expect(
        proof.reports.filter((report) =>
          report.startsWith(`Live editing of object ${proof.objectId} `),
        ),
      ).toEqual([]);
      expect(proof.storage.readServiceHostEnrollment("workspace", "docs/a.md")).toMatchObject({
        ownerStop: null,
        enabled: true,
        retired: false,
      });
      const successor = proof.activation()!,
        S = successor.activationId,
        resumed = await proof.hostState();
      const markdown =
        "---\nbeforeActivation: ordinary-owner\nwhilePaused: ordinary-owner\n---\n\nHello\n";
      expect(resumed).toEqual({ digest: successor.source.fullStateDigest, markdown });
      expect(S).not.toBe(P);
      expect(successor.completed).toBe(true);
      expect(successor.source.predecessorActivationId).toBe(P);
      const full = new Y.Doc();
      try {
        Y.applyUpdate(full, successor.fullState);
        expect(full.getMap("frontmatter").toJSON()).toEqual({
          beforeActivation: "ordinary-owner",
          whilePaused: "ordinary-owner",
        });
      } finally {
        full.destroy();
      }
      const current = {
        activation_id: S,
        predecessor_activation_id: P,
        state_digest: resumed.digest,
        completed: 1,
        retire_accepted_cursor: null,
        retired: 0,
        boundary: null,
        stateDropped: 0,
      };
      expect(proof.activations()).toEqual([retired, current]);
      // Its seed is the next row of the relay's journal: the owner's full state, which the session host applied and settled.
      const next = seed!.journal_cursor + 1,
        seeded = proof.deliveryAt(next);
      expect(seeded.accepted).toMatch(/^owner-delivery-[0-9a-f]{64}$/);
      expect(seeded.applied).toBe(seeded.accepted);
      const first = journaled({
        journalCursor: seed!.journal_cursor,
        deliveryId: seed!.delivery_id,
        updateDigest: seed!.update_digest,
      });
      const seedRow = journaled({
        journalCursor: next,
        deliveryId: seeded.accepted!,
        updateDigest: resumed.digest,
      });
      expect(proof.journal()).toEqual([first, seedRow]);
      expect(proof.ownerTips()).toEqual({
        current: [{ tip_cursor: next }],
        retired: [{ activation_id: P, tip_cursor: seed!.journal_cursor }],
      });
      expect(proof.settlement()).toEqual({ applied: next, settled: next });
      expect(proof.hosted()).toEqual({ state: "ready", reason: null });
      expect(queued()).toEqual([]);
      expect(refused()).toEqual([]);
      // The settlement commits before the engine writes the file.
      await vi.waitFor(
        () => expect(readFileSync(join(proof.store, "docs/a.md"), "utf8")).toBe(markdown),
        { timeout: 10000 },
      );

      // A later live edit settles through the successor.
      const later = await proof.liveEdit("afterResume", "live");
      await vi.waitFor(
        () =>
          expect(proof.settlement()).toEqual({
            applied: later.journalCursor,
            settled: later.journalCursor,
          }),
        { timeout: 30000 },
      );
      const settled =
        "---\nafterResume: live\nbeforeActivation: ordinary-owner\nwhilePaused: ordinary-owner\n---\n\nHello\n";
      expect((await proof.hostState()).markdown).toBe(settled);
      // The settlement commits before the engine writes the file.
      await vi.waitFor(
        () => expect(readFileSync(join(proof.store, "docs/a.md"), "utf8")).toBe(settled),
        { timeout: 10000 },
      );
      expect(proof.journal()).toEqual([first, seedRow, journaled(later)]);

      // The service host restarts, and the successor comes back holding the same content.
      const captures = attempts();
      await proof.stopSupervisor();
      await proof.startSupervisor();
      await vi.waitFor(
        async () => expect(await proof.documents()).toEqual([proof.ready("docs/a.md")]),
        { timeout: 30000 },
      );
      expect((await proof.hostState()).markdown).toBe(settled);
      expect(readFileSync(join(proof.store, "docs/a.md"), "utf8")).toBe(settled);
      expect(proof.hosted()).toEqual({ state: "ready", reason: null });
      expect(proof.activations()).toEqual([retired, current]);
      expect(proof.journal()).toEqual([first, seedRow, journaled(later)]);
      expect(proof.settlement()).toEqual({
        applied: later.journalCursor,
        settled: later.journalCursor,
      });
      return {
        activationId: P,
        successor: S,
        editWhilePaused: edit,
        capturesBeforeResume: captured,
        capturesBeforeRestart: captures,
      };
    }),
  180000,
);

const admittedBases = (proof: SelfHostProof, objectId: string) =>
  proof.relayRead
    .prepare(
      `SELECT payload_json AS payload, blob.content AS bytes
       FROM sync_relay_log row JOIN sync_relay_blobs blob ON blob.workspace_id=row.workspace_id
         AND blob.sha256=json_extract(row.payload_json,'$.updateBlobSha256')
      WHERE row.workspace_id='workspace' AND row.op_kind='ydoc.update' AND row.relay_admission IS NULL
        AND json_extract(row.payload_json,'$.objectId')=? AND json_extract(row.payload_json,'$.isBaseState')=1`,
    )
    .all(objectId) as { payload: string; bytes: Uint8Array }[];

const ordinaryHead = (proof: SelfHostProof, objectId: string) =>
  proof.storage.objectMoment({ workspaceId: "workspace", versionId: "main", objectId });

const refusedBases = (proof: SelfHostProof) =>
  proof.relayRead
    .prepare(
      "SELECT COUNT(*) AS count FROM sync_relay_log WHERE op_kind='relay.refused' AND json_extract(payload_json,'$.opKind')='ydoc.update' AND origin_id LIKE 'service-host:%'",
    )
    .get()?.count;

const readyFirstSeed = (proof: SelfHostProof, path: string) =>
  vi.waitFor(
    () => {
      const ready = proof.activation(path);
      expect(ready?.completed).toBe(true);
      return ready!;
    },
    { timeout: 30_000 },
  );

it(
  "opens an agent-written file in two Chromium Edit shares with the desktop offline",
  { tags: ["chromium"], timeout: 120_000 },
  () =>
    withSelfHostProof(
      "self-host-browser-first-seed",
      async (proof) => {
        await proof.stopSupervisor();
        const text = "Written as text";
        const plain = await proof.ownerDocument("docs/plain.md", text, {
          seeded: false,
          agent: true,
        });
        const moment = ordinaryHead(proof, plain.objectId);
        expect(moment?.blobSha256).toBe(hash(Buffer.from(text)));
        expect(admittedBases(proof, plain.objectId)).toEqual([]);
        await proof.closeOwner();
        const open = await proof.browserShare();
        await proof.startSupervisor();
        const [first, second] = await Promise.all([open(plain.path), open(plain.path)]);
        await browserExpect(first.editor).toHaveText(text);
        await browserExpect(second.editor).toHaveText(text);
        const bases = admittedBases(proof, plain.objectId);
        expect(bases).toHaveLength(1);
        const base = new Y.Doc();
        try {
          Y.applyUpdate(base, bases[0]!.bytes);
          expect(base.getMap("meta").get("schemaVersion")).toBe(2);
        } finally {
          base.destroy();
        }
        expect(JSON.parse(bases[0]!.payload)).toMatchObject({
          seedMomentId: moment!.momentId,
          seedBlobSha256: moment!.blobSha256,
        });
        expect(ordinaryHead(proof, plain.objectId)).toEqual(moment);
        expect(readFileSync(join(proof.store, plain.path), "utf8")).toBe(text);
        await first.editor.getByText(text, { exact: true }).click();
        await first.page.keyboard.press(process.platform === "darwin" ? "Meta+ArrowRight" : "End");
        await first.page.keyboard.insertText(" and edited in a browser");
        await browserExpect(first.page.getByRole("status")).toContainText("Changes saved");
        await browserExpect(second.editor).toHaveText(text + " and edited in a browser");
        await first.context.close();
        await second.context.close();
        const reopened = await open(plain.path);
        await browserExpect(reopened.editor).toHaveText(text + " and edited in a browser");
        await reopened.context.close();
        const { workspaceId, mainVersionId, objectId, lineageClaimId } = (
          await readyFirstSeed(proof, plain.path)
        ).binding;
        expect(
          await proof.live().settle({ workspaceId, mainVersionId, objectId, lineageClaimId }),
        ).toMatchObject({ materialized: true });
        await vi.waitFor(
          () => {
            const file = readFileSync(join(proof.store, plain.path));
            expect(file.toString()).toContain("edited in a browser");
            expect(ordinaryHead(proof, plain.objectId)?.blobSha256).toBe(hash(file));
          },
          { timeout: 30_000 },
        );
        expect(admittedBases(proof, plain.objectId)).toHaveLength(1);
        return { path: plain.path, moment, admittedBases: 1, editor: "Chromium" };
      },
      true,
    ),
);

it(
  "keeps a fidelity-refused file ordinary across the startup deadline and restart",
  () =>
    withSelfHostProof("self-host-seed-fidelity", async (proof) => {
      const path = "docs/fidelity.md";
      // A note writes these angle brackets as `&lt;` and `&gt;`, so this file can't seed exactly.
      const source = "See <www.e.example> for details.\n";
      const note = await proof.ownerDocument(path, source, { seeded: false });
      const original = ordinaryHead(proof, note.objectId);
      const expectRefused = () =>
        vi.waitFor(
          async () =>
            expect(await proof.documents()).toContainEqual(
              expect.objectContaining({
                path,
                status: "unavailable",
                reason: "live-seed-fidelity-refused",
                actions: ["stop", "resume"],
              }),
            ),
          { timeout: 30_000 },
        );
      await expectRefused();
      expect(admittedBases(proof, note.objectId)).toHaveLength(0);
      expect(ordinaryHead(proof, note.objectId)).toEqual(original);
      expect(readFileSync(join(proof.store, path), "utf8")).toBe(source);
      const attempts = proof.started("ydoc.recordUpdate");
      await settledPasses(proof);
      expect(proof.started("ydoc.recordUpdate")).toBe(attempts);
      await proof.restartRelay(Date.now() + LIVE_NOTE_START_MAX_MS + 1);
      await expectRefused();
      expect(admittedBases(proof, note.objectId)).toHaveLength(0);
      await proof.ownerDocument(path, "Rewritten as ordinary text\n", { seeded: false });
      const rewritten = ordinaryHead(proof, note.objectId);
      expect(rewritten?.momentId).not.toBe(original?.momentId);
      await readyFirstSeed(proof, path);
      const bases = admittedBases(proof, note.objectId);
      expect(bases).toHaveLength(1);
      expect(JSON.parse(bases[0]!.payload).seedMomentId).toBe(rewritten?.momentId);
      return { refusedMoment: original, admittedMoment: rewritten };
    }),
  120_000,
);

it.each(["while starting", "after the deadline"] as const)(
  "seeds an owner-opened file first shared for Edit %s",
  (when) =>
    withSelfHostProof(`self-host-seed-new-share-${when.replaceAll(" ", "-")}`, async (proof) => {
      const path = "later/note.md";
      const note = await proof.ownerDocument(path, "Ready when shared\n", {
        seeded: false,
        agent: true,
      });
      await proof.closeOwner();
      expect(await proof.route("POST", { path, open: true })).toMatchObject({ status: 202 });
      await vi.waitFor(
        async () => {
          expect(await proof.documents()).toContainEqual(
            expect.objectContaining({ path, reason: "live-document-without-lineage" }),
          );
        },
        { timeout: 30_000 },
      );
      expect(admittedBases(proof, note.objectId)).toHaveLength(0);
      if (when === "after the deadline") {
        await proof.restartRelay(Date.now() + LIVE_NOTE_START_MAX_MS + 1);
        await vi.waitFor(
          () => {
            expect(proof.storage.readServiceHostEnrollment("workspace", path)?.note).toMatchObject({
              state: "off",
              cause: "no-lineage",
            });
          },
          { timeout: 30_000 },
        );
      }
      proof.shareFolder("later");
      await readyFirstSeed(proof, path);
      expect(admittedBases(proof, note.objectId)).toHaveLength(1);
      return { path, when };
    }),
  120_000,
);

it(
  "keeps files above the live seed size limit ordinary until they are shortened",
  () =>
    withSelfHostProof("self-host-seed-too-large", async (proof) => {
      const path = "docs/large.md";
      const objectId = await proof.writeOrdinary(
        path,
        "a".repeat(LIVE_MARKDOWN_SEED_MAX_BYTES + 1),
      );
      const source = ordinaryHead(proof, objectId);
      await vi.waitFor(
        async () => {
          expect(await proof.documents()).toContainEqual(
            expect.objectContaining({ path, reason: "live-document-without-lineage" }),
          );
        },
        { timeout: 30_000 },
      );
      expect(admittedBases(proof, objectId)).toHaveLength(0);
      expect(ordinaryHead(proof, objectId)).toEqual(source);
      expect(await proof.writeOrdinary(path, "Within the size limit\n")).toBe(objectId);
      await readyFirstSeed(proof, path);
      expect(admittedBases(proof, objectId)).toHaveLength(1);
      return { path, source };
    }),
  120_000,
);

it.each(["rewrite", "rename"] as const)(
  "refuses an outdated local base when an ordinary %s wins before publication",
  (change) =>
    withSelfHostProof(`self-host-seed-stale-${change}`, async (proof) => {
      await proof.stopSupervisor();
      const path = "docs/racing.md",
        nextPath = change === "rename" ? "docs/moved.md" : path,
        before = "First file revision\n",
        after = change === "rewrite" ? "Second file revision\n" : before;
      const page = await proof.ownerDocument(path, before, { seeded: false });
      const old = ordinaryHead(proof, page.objectId);
      let changed = false;
      harness.onRequest = async (method) => {
        if (method !== "ydoc.recordUpdate" || changed) return;
        changed = true;
        if (change === "rename") await proof.ownerRename(path, nextPath);
        else {
          const current = await proof.ownerDocument(path, after, { seeded: false });
          expect(current.objectId).toBe(page.objectId);
        }
      };
      await proof.startSupervisor();
      await vi.waitFor(() => expect(refusedBases(proof)).toBe(1), { timeout: 30_000 });
      const now = ordinaryHead(proof, page.objectId);
      expect(changed).toBe(true);
      expect(now?.momentId).not.toBe(old?.momentId);
      if (change === "rename") {
        expect(now).toMatchObject({ path: nextPath, blobSha256: old?.blobSha256 });
        expect(admittedBases(proof, page.objectId)).toHaveLength(0);
        return { change, old, now };
      }
      await readyFirstSeed(proof, nextPath);
      const bases = admittedBases(proof, page.objectId);
      expect(bases).toHaveLength(1);
      expect(JSON.parse(bases[0]!.payload)).toMatchObject({
        seedMomentId: now?.momentId,
        path: nextPath,
      });
      expect(readFileSync(join(proof.store, nextPath), "utf8")).toBe(after);
      return { change, old, now };
    }),
  120_000,
);

it(
  "activates the desktop's different base when it publishes before the hosted seed",
  () =>
    withSelfHostProof("self-host-seed-desktop-wins", async (proof) => {
      await proof.stopSupervisor();
      const path = "docs/desktop-wins.md",
        text = "One file, two seeds\n";
      const note = await proof.ownerDocument(path, text, { seeded: false });
      const source = ordinaryHead(proof, note.objectId);
      let desktopClaim: string | undefined;
      harness.onReply = async (method) => {
        if (method !== "ydoc.recordUpdate" || desktopClaim !== undefined) return;
        expect(admittedBases(proof, note.objectId)).toHaveLength(0);
        const hostedClaim = proof.serviceRead((engine) =>
          engine.prepare("SELECT lineage_claim_id FROM ydoc_docs WHERE path=?").get(path),
        )?.lineage_claim_id;
        expect(typeof hostedClaim).toBe("string");
        await note.publishDesktopSeed();
        desktopClaim = JSON.parse(admittedBases(proof, note.objectId)[0]!.payload).lineageClaimId;
        expect(desktopClaim).not.toBe(hostedClaim);
      };
      await proof.startSupervisor();
      const ready = await readyFirstSeed(proof, path);
      expect(refusedBases(proof)).toBe(1);
      expect(admittedBases(proof, note.objectId)).toHaveLength(1);
      expect(ready.source.lineageClaimId).toBe(desktopClaim);
      expect(ordinaryHead(proof, note.objectId)).toEqual(source);
      return { source, desktopClaim };
    }),
  120_000,
);

it(
  "activates a technical Markdown file without changing its bytes",
  () =>
    withSelfHostProof("self-host-seed-technical", async (proof) => {
      const path = "docs/technical.md";
      const text = [
        "[Spec](https://example.com/spec)",
        "",
        "| Key | Value |",
        "| --- | --- |",
        "| A | B |",
        "",
        "```text",
        "<node> & ]:",
        "```",
        "",
      ].join("\n");
      const note = await proof.ownerDocument(path, text, { seeded: false });
      const source = ordinaryHead(proof, note.objectId);
      await readyFirstSeed(proof, path);
      expect(admittedBases(proof, note.objectId)).toHaveLength(1);
      expect(ordinaryHead(proof, note.objectId)).toEqual(source);
      expect(readFileSync(join(proof.store, path), "utf8")).toBe(text);
      return { path, source };
    }),
  120_000,
);

it.each(["stop", "revoke"] as const)(
  "blocks a background push of a journaled first seed after %s",
  (end) =>
    withSelfHostProof(`self-host-seed-${end}`, async (proof) => {
      await proof.stopSupervisor();
      const path = "ending/a.md",
        workspaceId = "workspace";
      const page = await proof.ownerDocument(path, "Still an ordinary file\n", { seeded: false });
      proof.shareFolder("ending");
      const source = ordinaryHead(proof, page.objectId);
      let ended = false;
      harness.onReply = (method) => {
        if (method !== "ydoc.recordUpdate" || ended) return;
        ended = true;
        expect(admittedBases(proof, page.objectId)).toHaveLength(0);
        const standing = {
          workspaceId,
          path,
          ownerUserId: proof.ownerUserId,
          nowMs: Date.now(),
          guard() {},
        };
        if (end === "stop") {
          proof.storage.setServiceHostEnrollmentEnabled({
            ...standing,
            enabled: false,
            retire: true,
          });
        } else {
          proof.storage.ensureOwnedLiveDocument({ ...standing, intent: "owner-resume" });
          expect(
            proof.storage.revokeShareGrant({
              shareId: "share-ending",
              grantId: "grant-ending",
              revokedAtMs: Date.now(),
            }).ok,
          ).toBe(true);
          const scope = proof.storage.readServiceHostFeedScope(workspaceId)!;
          expect(scope.shared.has(page.objectId)).toBe(true);
          expect(scope.editShared.has(page.objectId)).toBe(false);
        }
      };
      await proof.startSupervisor();
      await vi.waitFor(() => expect(refusedBases(proof)).toBe(1), { timeout: 30_000 });
      expect(ended).toBe(true);
      expect(admittedBases(proof, page.objectId)).toHaveLength(0);
      expect(ordinaryHead(proof, page.objectId)).toEqual(source);
      await proof.restartRelay();
      expect(admittedBases(proof, page.objectId)).toHaveLength(0);
      return { end, source };
    }),
  120_000,
);

it.each(["append", "admission"] as const)(
  "recovers a first seed after a relay restart following local %s",
  (stage) =>
    withSelfHostProof(`self-host-seed-restart-${stage}`, async (proof) => {
      await proof.stopSupervisor();
      const path = "docs/restart-seed.md";
      const page = await proof.ownerDocument(path, "A seed survives restart\n", { seeded: false });
      const source = ordinaryHead(proof, page.objectId);
      const pause = Promise.withResolvers<void>();
      if (stage === "append") {
        harness.unpublished = true;
        harness.onReply = (method) => {
          if (method === "ydoc.recordUpdate") pause.resolve();
        };
      } else {
        harness.withhold = {
          method: "sync.push",
          when: (result) => result.pushed > 0,
          held: () => pause.resolve(),
        };
      }
      await proof.startSupervisor();
      await pause.promise;
      expect(proof.activation(path)).toBeNull();
      expect(admittedBases(proof, page.objectId)).toHaveLength(stage === "append" ? 0 : 1);
      if (stage === "append") {
        await proof.stopSupervisor();
        harness.unpublished = false;
      }
      await proof.restartRelay();
      await readyFirstSeed(proof, path);
      expect(admittedBases(proof, page.objectId)).toHaveLength(1);
      expect(ordinaryHead(proof, page.objectId)).toEqual(source);
      return { path, source, stage };
    }),
  120_000,
);

it(
  "never settles a hosted seed after losing its no-settlement close reply",
  () =>
    withSelfHostProof("self-host-seed-lost-close", async (proof) => {
      await proof.stopSupervisor();
      const path = "docs/lost-close.md";
      const page = await proof.ownerDocument(path, "Keep my file bytes", { seeded: false });
      const source = ordinaryHead(proof, page.objectId);
      let lost = false;
      const closes: unknown[] = [];
      harness.onRequest = (method, params) => {
        if (method === "ydoc.close") closes.push((params as { settle?: boolean }).settle);
      };
      harness.onReply = (method) => {
        if (method !== "ydoc.close" || lost) return;
        lost = true;
        throw new Error("Lost the committed no-settlement close reply.");
      };
      await proof.startSupervisor();
      await readyFirstSeed(proof, path);
      expect(lost).toBe(true);
      expect(closes.length).toBeGreaterThan(0);
      expect(closes.every((settle) => settle === false)).toBe(true);
      expect(admittedBases(proof, page.objectId)).toHaveLength(1);
      expect(ordinaryHead(proof, page.objectId)).toEqual(source);
      expect(readFileSync(join(proof.store, path), "utf8")).toBe("Keep my file bytes");
      return { closes, source };
    }),
  120_000,
);

// The file writes a note's Y.Doc projections queued in the host's replica, counted by status.
const projectionWrites = (proof: SelfHostProof, path: string) =>
  proof.serviceRead(
    (engine) =>
      engine
        .prepare(
          "SELECT status, COUNT(*) AS count FROM materialization_jobs WHERE target_path=? AND job_id GLOB 'ydoc-mat_*' GROUP BY status ORDER BY status",
        )
        .all(path) as { status: string; count: number }[],
  );
// None of a note's queued writes waits and none conflicted: each is complete, or cancelled as a state the
// note's head replaced. `count` is how many there are, when the case knows.
function expectProjectionWritesEnded(proof: SelfHostProof, path: string, count?: number) {
  const writes = projectionWrites(proof, path);
  expect(writes.filter((row) => row.status !== "complete" && row.status !== "cancelled")).toEqual(
    [],
  );
  const total = writes.reduce((sum, row) => sum + row.count, 0);
  if (count === undefined) expect(total).toBeGreaterThan(0);
  else expect(total).toBe(count);
}
// The names in a folder of the host's copy, or none when the folder is gone.
const hostFolder = (proof: SelfHostProof, folder: string) =>
  existsSync(join(proof.store, folder)) ? readdirSync(join(proof.store, folder)).sort() : [];
// The name the engine gives the conflict file of a queued write: the file's name, then the job's id with
// every character that is not a letter or a digit as a hyphen. An id of up to 96 characters is kept whole.
const conflictFileName = (path: string, jobId: string) =>
  `${basename(path)}.${jobId.replace(/[^A-Za-z0-9]/g, "-")}.conflict`;

it(
  "takes a note with several past versions live without replaying their file writes",
  () =>
    withSelfHostProof("self-host-long-history", async (proof) => {
      const from = harness.calls.length,
        path = "notes/long.md";
      // Its owner types it before anyone shares it: five versions reach the relay.
      const note = await proof.ownerDocument(path, "Typed\n");
      for (const edit of ["second", "third", "fourth", "fifth"])
        await note.edit((doc) => doc.getMap("frontmatter").set(edit, "typed"));
      proof.shareFolder("notes");
      await vi.waitFor(
        async () =>
          expect(await proof.documents()).toContainEqual(
            expect.objectContaining({ path, status: "ready" }),
          ),
        { timeout: 60000 },
      );
      const refusedSettles = harness.calls
        .slice(from)
        .filter((call) => call.method === "liveApplication.settle" && call.status === "failed")
        .map((call) => call.message);
      expect(refusedSettles).toEqual([]);
      // The host's copy holds the note as its owner typed it, and no past version beside it.
      expect(hostFolder(proof, "notes")).toEqual(["long.md"]);
      expect(readFileSync(join(proof.store, path), "utf8")).toContain("fifth: typed");
      expectProjectionWritesEnded(proof, path);
      // Live editing works: the host accepts an edit of the note and settles it into the file.
      const accepted = await proof.liveEdit("live", "edit", note.document);
      await vi.waitFor(
        () =>
          expect(proof.settlement(note.objectId)).toEqual({
            applied: accepted.journalCursor,
            settled: accepted.journalCursor,
          }),
        { timeout: 30000 },
      );
      // The engine records the settle before it writes the file, so wait for the file too.
      await vi.waitFor(
        () => expect(readFileSync(join(proof.store, path), "utf8")).toContain("live: edit"),
        { timeout: 30000 },
      );
      expect(hostFolder(proof, "notes")).toEqual(["long.md"]);
      return { path, refusedSettles };
    }),
  120000,
);

// A store may hold a hosted note's queued writes. Replaying every one on open would leave a conflict
// file for each write of a past version. Such a store also holds writes an earlier replay already
// conflicted, each with its conflict file. The engine refuses this note's capture, as in the case
// below, so nothing else ends its writes before the restart.
it(
  "writes no conflict file for a hosted note's queued writes when the engine restarts",
  () =>
    withSelfHostProof("self-host-queued-restart", async (proof) => {
      const from = harness.calls.length,
        path = "docs/queued.md";
      const note = await proof.ownerDocument(path, "Typed\n", {
        firstVersion: (doc) => {
          doc.getMap("meta").set("unknownSetting", true);
        },
      });
      await vi.waitFor(
        () =>
          expect(
            harness.calls
              .slice(from)
              .filter(
                (call) => call.method === "captureOwnerActivation" && call.status === "failed",
              )
              .map((call) => call.code),
          ).toContain("INVALID_PARAMS"),
        { timeout: 30000 },
      );
      // The note's first version in the host's copy, before any later edit is pulled: the one write queued so
      // far is a write of these bytes.
      let first: { job: string; bytes: Uint8Array } = { job: "", bytes: new Uint8Array() };
      await vi.waitFor(
        () => {
          const bytes = readFileSync(join(proof.store, path));
          const writes = proof.serviceRead(
            (engine) =>
              engine
                .prepare(
                  "SELECT job_id AS job, content_sha256 AS sha FROM materialization_jobs WHERE target_path=? AND job_id GLOB 'ydoc-mat_*'",
                )
                .all(path) as { job: string; sha: string }[],
          );
          expect(writes.map((write) => write.sha)).toEqual([hash(bytes)]);
          first = { job: writes[0]!.job, bytes };
        },
        { timeout: 30000 },
      );
      for (const edit of ["second", "third", "fourth", "fifth"]) {
        await note.edit((doc) => doc.getMap("frontmatter").set(edit, "pulled"));
        await vi.waitFor(
          () => expect(readFileSync(join(proof.store, path), "utf8")).toContain(`${edit}: pulled`),
          { timeout: 30000 },
        );
      }
      const pulled = readFileSync(join(proof.store, path), "utf8");
      // With the engine stopped, put the note's five writes in the state a store from before the fix holds them.
      // The write of its first version already conflicted in an earlier replay: its job is `conflict` with the
      // time that ended it, and its content stands beside the note as a conflict file. The four later writes wait.
      await proof.stopSupervisor();
      const conflictedAt = Date.now(),
        conflictFile = conflictFileName(path, first.job);
      const engine = new DatabaseSync(
        toNamespacedPath(join(proof.store, ".dohc/engine/engine.db")),
      );
      try {
        engine
          .prepare(
            "UPDATE materialization_jobs SET status='pending', completed_at_ms=NULL WHERE target_path=? AND job_id GLOB 'ydoc-mat_*'",
          )
          .run(path);
        engine
          .prepare(
            "UPDATE materialization_jobs SET status='conflict', completed_at_ms=? WHERE job_id=?",
          )
          .run(conflictedAt, first.job);
      } finally {
        engine.close();
      }
      writeFileSync(join(proof.store, "docs", conflictFile), first.bytes);
      const conflictRow = () =>
        proof.serviceRead((engine) =>
          engine
            .prepare(
              "SELECT status, completed_at_ms AS at FROM materialization_jobs WHERE job_id=?",
            )
            .get(first.job),
        );
      expect(projectionWrites(proof, path)).toEqual([
        { status: "conflict", count: 1 },
        { status: "pending", count: 4 },
      ]);
      await proof.startSupervisor();
      await vi.waitFor(
        () =>
          expect(projectionWrites(proof, path).map((row) => row.status)).not.toContain("pending"),
        { timeout: 30000 },
      );
      // The three waiting writes of past versions are cancelled and the write of the newest is complete.
      // The conflicted write and its file stand as they were. Nothing was written.
      expect(projectionWrites(proof, path)).toEqual([
        { status: "cancelled", count: 3 },
        { status: "complete", count: 1 },
        { status: "conflict", count: 1 },
      ]);
      expect(conflictRow()).toEqual({ status: "conflict", at: conflictedAt });
      expect(hostFolder(proof, "docs")).toEqual(["a.md", "queued.md", conflictFile]);
      expect(readFileSync(join(proof.store, "docs", conflictFile)).equals(first.bytes)).toBe(true);
      expect(readFileSync(join(proof.store, path), "utf8")).toBe(pulled);
      return { path };
    }),
  120000,
);

for (const ending of ["its owner stops live editing", "its last link ends"] as const) {
  it(
    `lets a note go whose capture the engine refuses, once ${ending}`,
    () =>
      withSelfHostProof("self-host-refused-capture", async (proof) => {
        const from = harness.calls.length,
          path = "docs/refused.md";
        const note = await proof.ownerDocument(path, "Typed\n", {
          firstVersion: (doc) => {
            doc.getMap("meta").set("unknownSetting", true);
          },
        });
        const refusals = () =>
          harness.calls
            .slice(from)
            .filter((call) => call.method === "captureOwnerActivation" && call.status === "failed")
            .map((call) => call.code);
        await vi.waitFor(() => expect(refusals()).toContain("INVALID_PARAMS"), { timeout: 30000 });
        // While the note is enrolled, its owner sees that live editing has not started.
        expect(await proof.documents()).toContainEqual(
          expect.objectContaining({ path, status: "preparing" }),
        );
        // The host pulls four later edits of the owner's, one at a time. Each pull queues a write of the note's file
        // in its replica and writes the file itself. The pull ends the write it queued, so none waits when
        // live editing ends.
        for (const edit of ["second", "third", "fourth", "fifth"]) {
          await note.edit((doc) => doc.getMap("frontmatter").set(edit, "pulled"));
          await vi.waitFor(
            () =>
              expect(readFileSync(join(proof.store, path), "utf8")).toContain(`${edit}: pulled`),
            { timeout: 30000 },
          );
        }
        // A pull writes the file before it ends the queued writes, so wait for them to end.
        await vi.waitFor(() => expectProjectionWritesEnded(proof, path, 5), { timeout: 30000 });
        if (ending === "its owner stops live editing")
          expect((await proof.route("DELETE", { path, retire: true })).body).toMatchObject({
            status: "retired",
          });
        else expect(proof.storage.revokeShare("share", Date.now())).toBe(true);
        await vi.waitFor(
          () =>
            expect(proof.storage.readServiceHostEnrollment("workspace", path)).toMatchObject({
              retired: true,
              hostDrainedAtMs: expect.any(Number),
            }),
          { timeout: 30000 },
        );
        // Its replica parked the note and removed its file, with no conflict file left beside it.
        expect(proof.hosted(note.objectId)).toEqual({ state: "parked", reason: null });
        const folder = join(proof.store, "docs");
        expect(existsSync(folder) ? readdirSync(folder) : []).toEqual(
          ending === "its owner stops live editing" ? ["a.md"] : [],
        );
        expectProjectionWritesEnded(proof, path, 5);
        // The host accepted no live edit of it, and its owner's list no longer shows it.
        expect(proof.journal(note.objectId)).toEqual([]);
        expect(await proof.documents()).not.toContainEqual(expect.objectContaining({ path }));
        // Later passes do nothing more for it: no pull for unfinished work, no departure left waiting, no capture.
        // The host first finds nothing to do after a reconciliation. Another reconciliation and the passes after it
        // then add none of the three.
        await settledPasses(proof);
        const work = () => ({
          pulls: proof.live().hostedPulls("workspace").reasons.pending ?? 0,
          waiting: proof.live().passCounts().lifecycleRetries,
          captures: proof.started("captureOwnerActivation"),
        });
        const settled = work();
        await settledPasses(proof);
        expect(work()).toEqual(settled);
        return { refusals: refusals(), ...settled };
      }),
    120000,
  );
}

// The operator puts back an older copy of the session host's store,
// which lost live edits the host already pushed. The next attach finds that
// before anyone edits: the workspace detaches, no capture runs, and the relay
// keeps exactly what the host pushed.
it(
  "detaches a store restored from an older copy before anyone edits it",
  () =>
    withSelfHostProof("self-host-restored", async (proof) => {
      const objectId = proof.activation()!.source.objectId;
      // A link holder with Edit, asking the relay to open docs/a.md live.
      const linkKey = Buffer.alloc(32, 7),
        bearer = Buffer.alloc(32, 1).toString("base64url"),
        now = Date.now();
      expect(
        proof.storage.createLinkGrant({
          grant: {
            grantId: "link-grant",
            shareId: "share",
            principalKind: "link",
            principalUserId: null,
            principalEmail: null,
            access: "edit",
            generation: 1,
            status: "active",
            createdAtMs: now,
            revokedAtMs: null,
            parentGrantId: null,
          },
          credential: {
            credentialId: "link-credential",
            grantId: "link-grant",
            secretSealed: null,
            secretHash: "s".repeat(64),
            generation: 1,
            mintedAtMs: now,
            retiredAtMs: null,
          },
        }),
      ).toBe(true);
      expect(
        proof.storage.mintLinkSession({
          session: {
            sessionId: "link-session",
            capabilityHash: hashLinkBearer(bearer, linkKey),
            grantId: "link-grant",
            generation: 1,
            mintedAtMs: now,
            expiresAtMs: now + 600_000,
          },
        }),
      ).toBe(true);
      const linkHttp = createLinkLiveHttp({
        publicEditRelease: { version: 1 },
        storage: proof.storage,
        linkKey,
        hosts: new Set(["relay.test"]),
        publicOrigin: audience,
        exchangeKey,
        limits: routeLimits,
        sessionHostBlocked: proof.sessionHostBlocked,
        linkAuthority: holderLinkAuthority(proof.storage, linkKey, exchangeKey),
      });
      const openLive = async () => {
        const response = await linkHttp(
          new Request("https://relay.test/sync/live/link-document", {
            method: "POST",
            body: JSON.stringify({ discriminator: "abcdefghijkl", path: "docs/a.md" }),
            headers: {
              host: "relay.test",
              origin: audience,
              "content-type": "application/json",
              "x-dohc-relay-exchange-key": exchangeKey,
              authorization: `LinkCapability ${bearer}`,
              "x-dohc-link-profile-secret": Buffer.alloc(32, 2).toString("base64url"),
            },
          }),
        );
        return { status: response.status, body: (await response.json()) as unknown };
      };
      expect(await openLive()).toEqual({ status: 200, body: { objectId } });

      const [origin, numbered] = proof.serviceRead(
        (engine) =>
          [
            (
              engine
                .prepare("SELECT origin_id FROM sync_identity WHERE workspace_id='workspace'")
                .get() as { origin_id: string }
            ).origin_id,
            (
              engine
                .prepare(
                  "SELECT (SELECT last_outbound_seq+1 FROM hosted_replicas WHERE workspace_id='workspace')+(SELECT COALESCE(SUM(last_outbound_seq+1),0) FROM hosted_document_lines WHERE workspace_id='workspace') AS numbered",
                )
                .get() as { numbered: number }
            ).numbered,
          ] as const,
      );
      const relayRows = () =>
        proof.relayRead
          .prepare(
            "SELECT origin_id,origin_seq,op_kind,payload_json FROM sync_relay_log WHERE workspace_id='workspace' AND (origin_id=? OR origin_id GLOB ?||'/*') ORDER BY origin_id,origin_seq",
          )
          .all(origin, origin);
      // The operator's older copy, taken while the daemon is stopped.
      await proof.stopSupervisor();
      const saved = join(proof.root, "older-store");
      cpSync(proof.store, saved, { recursive: true });
      await proof.startSupervisor();
      await vi.waitFor(
        async () =>
          expect(await proof.documents()).toEqual([
            expect.objectContaining({ path: "docs/a.md", status: "ready" }),
          ]),
        { timeout: 30000 },
      );
      // Live edits the host accepts and pushes after the copy.
      for (const value of ["one", "two"]) await proof.liveEdit(`afterCopy-${value}`, "live");
      await vi.waitFor(
        () => {
          expect(proof.unpushed()).toEqual([]);
          expect(relayRows().length).toBeGreaterThan(numbered);
        },
        { timeout: 30000 },
      );
      await proof.stopSupervisor();
      const pushed = relayRows();

      // The operator puts the older copy back, and the relay starts again.
      rmSync(proof.store, { recursive: true, force: true });
      cpSync(saved, proof.store, { recursive: true });
      expect(
        proof.serviceRead(
          (engine) =>
            (
              engine
                .prepare(
                  "SELECT (SELECT last_outbound_seq+1 FROM hosted_replicas WHERE workspace_id='workspace')+(SELECT COALESCE(SUM(last_outbound_seq+1),0) FROM hosted_document_lines WHERE workspace_id='workspace') AS numbered",
                )
                .get() as { numbered: number }
            ).numbered,
        ),
      ).toBe(numbered);
      const marker = `${proof.store}.diverged`,
        from = harness.calls.length,
        seen: string[] = [];
      expect(existsSync(marker)).toBe(false);
      await proof.startSupervisor();
      await vi.waitFor(
        async () => {
          const answer = (await proof.route("GET")).body;
          seen.push(...(answer.documents as { status: string }[]).map((row) => row.status));
          expect(answer).toMatchObject({
            diverged: true,
            documents: [
              { path: "docs/a.md", status: "unavailable", reason: "session-host-diverged" },
            ],
          });
          expect(existsSync(marker)).toBe(true);
        },
        { timeout: 30000 },
      );
      expect(seen).not.toContain("ready");
      expect(proof.reports).toContainEqual(
        expect.stringContaining(
          "The live editing copy of workspace workspace diverged from the relay.",
        ),
      );
      const calls = harness.calls.slice(from);
      expect(calls).toContainEqual(
        expect.objectContaining({
          method: "sync.createHostedReplica",
          status: "failed",
          message: expect.stringContaining("relay-origin-diverged"),
        }),
      );
      for (const method of ["sync.pullHosted", "sync.push", "captureOwnerActivation"])
        expect(calls.filter((call) => call.method === method)).toEqual([]);
      expect(await openLive()).toEqual({
        status: 503,
        body: linkRefusalBody("link_live_unavailable"),
      });
      expect(relayRows()).toEqual(pushed);
      return { origin, numbered, pushed: pushed.map((row) => row.origin_seq), calls };
    }),
  120000,
);

it(
  "opens a page with live history for the owner's phone, redeems its ticket once, and acknowledges its edit only after the host applied it, and refuses a page with none without enrolling it",
  () =>
    withSelfHostProof("self-host-phone-open", async (proof) => {
      const phone = await proof.phone();
      // Outside the shared folder, so only the phone's open enrolls it.
      const page = await proof.ownerDocument("notes/phone.md", "From the phone\n");
      expect(proof.storage.readServiceHostEnrollment("workspace", "notes/phone.md")).toBeNull();
      let opened!: Awaited<ReturnType<typeof phone.open>>;
      await vi.waitFor(
        async () => {
          opened = await phone.open("notes/phone.md");
          expect(opened.status).toBe("ready");
        },
        { timeout: 60_000 },
      );
      if (opened.status !== "ready") throw new Error("The phone's page did not become ready.");
      const activated = proof.activation("notes/phone.md")!;
      expect(opened).toMatchObject({
        objectId: page.objectId,
        lineageClaimId: activated.binding.lineageClaimId,
      });
      expect(proof.storage.readServiceHostEnrollment("workspace", "notes/phone.md")).toMatchObject({
        enabled: true,
        shareId: null,
        ownerDemand: true,
      });
      const redeemed = await phone.redeem(opened.ticket);
      expect(redeemed?.binding).toEqual(activated.binding);
      expect(await phone.redeem(opened.ticket)).toBeNull();
      const ack = await phone.edit(redeemed!.binding, "fromPhone", "typed");
      expect(proof.journal(page.objectId)).toContainEqual(journaled(ack));
      // The ACK came after the session host applied the edit.
      expect(proof.settlement(page.objectId).applied).toBeGreaterThanOrEqual(ack.journalCursor);

      // A bounded Markdown page no computer opened live is seeded server-side when opened from a phone.
      const untouched = await proof.ownerDocument("notes/untouched.md", "Never live\n", {
        seeded: false,
      });
      const seededOpen = await vi.waitFor(
        async () => {
          const answer = await phone.open("notes/untouched.md");
          expect(answer.status).toBe("ready");
          return answer;
        },
        { timeout: 30000 },
      );
      if (seededOpen.status !== "ready")
        throw new Error("The phone's unopened page did not seed and become ready.");
      expect(seededOpen.objectId).toBe(untouched.objectId);
      const seededRedeemed = await phone.redeem(seededOpen.ticket);
      const seededAck = await phone.edit(seededRedeemed!.binding, "fromPhoneSeed", "seeded edit");
      expect(proof.journal(untouched.objectId)).toContainEqual(journaled(seededAck));
      expect(proof.settlement(untouched.objectId).applied).toBeGreaterThanOrEqual(
        seededAck.journalCursor,
      );
      return {
        objectId: page.objectId,
        lineageClaimId: opened.lineageClaimId,
        ack,
        untouched: untouched.objectId,
      };
    }),
  120000,
);

it(
  "resumes a stopped, renamed live note directly at its new path for owner and collaborator edits",
  () =>
    withSelfHostProof("self-host-resume-moved-note", async (proof) => {
      await vi.waitFor(
        async () => expect(await proof.documents()).toEqual([proof.ready("docs/a.md")]),
        { timeout: 30000 },
      );
      const beforeStop = await proof.liveEdit("beforeStop", "live");
      await vi.waitFor(
        () =>
          expect(proof.settlement()).toEqual({
            applied: beforeStop.journalCursor,
            settled: beforeStop.journalCursor,
          }),
        { timeout: 30000 },
      );

      await stopLiveEditing(proof);

      await proof.ownerRename("docs/a.md", "docs/b.md");
      await vi.waitFor(
        async () => {
          const { body } = await proof.route("GET", undefined, "?retired=1");
          expect(body.documents).toContainEqual(
            expect.objectContaining({
              path: "docs/a.md",
              movedTo: "docs/b.md",
              actions: ["resume"],
            }),
          );
        },
        { timeout: 30000 },
      );

      expect(await proof.route("POST", { path: "docs/b.md" })).toMatchObject({
        status: 202,
        body: {
          ok: true,
          path: "docs/b.md",
          objectId: proof.objectId,
          status: "preparing",
          changed: true,
        },
      });
      await vi.waitFor(
        async () => expect(await proof.documents()).toEqual([proof.ready("docs/b.md")]),
        { timeout: 30000 },
      );
      const movedActivation = proof.activation("docs/b.md")!;
      expect(movedActivation.binding.currentPath).toBe("docs/b.md");
      expect(movedActivation.binding.selectorPaths).toEqual(["docs/b.md"]);

      const ownerAfter = await proof.liveEdit("afterMoveOwner", "live");
      const collabAfter = await proof.liveEdit(
        "afterMoveCollaborator",
        "named",
        undefined,
        "collaborator",
      );
      await vi.waitFor(
        () =>
          expect(proof.settlement()).toEqual({
            applied: collabAfter.journalCursor,
            settled: collabAfter.journalCursor,
          }),
        { timeout: 30000 },
      );
      await vi.waitFor(
        () => {
          const text = readFileSync(join(proof.store, "docs/b.md"), "utf8");
          expect(text).toContain("beforeActivation: ordinary-owner");
          expect(text).toContain("beforeStop: live");
          expect(text).toContain("afterMoveOwner: live");
          expect(text).toContain("afterMoveCollaborator: named");
        },
        { timeout: 15000 },
      );

      await proof.stopSupervisor();
      await proof.startSupervisor();
      await vi.waitFor(
        async () => expect(await proof.documents()).toEqual([proof.ready("docs/b.md")]),
        { timeout: 30000 },
      );
      return {
        beforeStop: beforeStop.journalCursor,
        ownerAfter: ownerAfter.journalCursor,
        collabAfter: collabAfter.journalCursor,
      };
    }),
  180000,
);

it(
  "settles, stops, and resumes a note renamed twice before its first live activation",
  () =>
    withSelfHostProof("self-host-renamed-before-first-live", async (proof) => {
      const note = await proof.ownerDocument("notes/first.md", "Initial\n");
      await proof.ownerRename("notes/first.md", "notes/second.md");
      await note.edit(
        (doc) => doc.getMap("frontmatter").set("atSecondName", "ordinary-owner"),
        "notes/second.md",
      );
      await proof.ownerRename("notes/second.md", "notes/third.md");

      expect(await proof.route("POST", { path: "notes/third.md", open: true })).toMatchObject({
        status: 202,
        body: {
          ok: true,
          path: "notes/third.md",
          objectId: note.objectId,
          status: "preparing",
          changed: true,
        },
      });
      await vi.waitFor(
        async () => expect(await proof.documents()).toContainEqual(proof.ready("notes/third.md")),
        { timeout: 30000 },
      );

      const acceptedSettlements = () =>
        proof.relayRead
          .prepare(
            "SELECT payload_json,settlement_admission_json FROM sync_relay_log WHERE workspace_id='workspace' AND op_kind='moment.append'",
          )
          .all()
          .flatMap((row) => {
            const payload = JSON.parse(String(row.payload_json)) as Record<string, any>;
            if (payload.objectId !== note.objectId || !payload.settlementReference) return [];
            const admission =
              row.settlement_admission_json === null
                ? null
                : (JSON.parse(String(row.settlement_admission_json)) as { status?: string });
            return [
              {
                path: payload.payloadAfterPath as string,
                previousCursor: payload.settlementReference.record.previousCursor as number,
                terminalCursor: payload.settlementReference.record.terminalCursor as number,
                status: admission?.status ?? null,
              },
            ];
          });

      const firstLive = await proof.liveEdit("firstLiveEdit", "live", note.document);
      await vi.waitFor(
        () => {
          expect(proof.settlement(note.objectId)).toEqual({
            applied: firstLive.journalCursor,
            settled: firstLive.journalCursor,
          });
          expect(proof.unpushed()).toEqual([]);
          const accepted = acceptedSettlements();
          expect(accepted.every((row) => row.status === "accepted")).toBe(true);
          expect(accepted).toContainEqual(
            expect.objectContaining({
              path: "notes/third.md",
              previousCursor: 0,
              status: "accepted",
            }),
          );
          expect(accepted).toContainEqual(
            expect.objectContaining({
              path: "notes/third.md",
              terminalCursor: firstLive.journalCursor,
              status: "accepted",
            }),
          );
        },
        { timeout: 30000 },
      );
      await vi.waitFor(
        () => {
          const text = readFileSync(join(proof.store, "notes/third.md"), "utf8");
          expect(text).toContain("beforeActivation: ordinary-owner");
          expect(text).toContain("atSecondName: ordinary-owner");
          expect(text).toContain("firstLiveEdit: live");
        },
        { timeout: 15000 },
      );
      expect(proof.reports).toEqual([]);

      expect(
        (await proof.route("DELETE", { path: "notes/third.md", retire: true })).body,
      ).toMatchObject({ status: "retired" });
      await vi.waitFor(
        () => {
          expect(proof.hosted(note.objectId)?.state).toBe("parked");
          expect(
            proof.storage.readServiceHostEnrollment("workspace", "notes/third.md")?.hostDrainedAtMs,
          ).toEqual(expect.any(Number));
        },
        { timeout: 30000 },
      );

      await proof.ownerRename("notes/third.md", "notes/second.md");
      await vi.waitFor(
        async () => {
          const { body } = await proof.route("GET", undefined, "?retired=1");
          expect(body.documents).toContainEqual(
            expect.objectContaining({
              path: "notes/third.md",
              movedTo: "notes/second.md",
              actions: ["resume"],
            }),
          );
        },
        { timeout: 30000 },
      );

      expect(await proof.route("POST", { path: "notes/second.md" })).toMatchObject({
        status: 202,
        body: {
          ok: true,
          path: "notes/second.md",
          objectId: note.objectId,
          status: "preparing",
          changed: true,
        },
      });
      await vi.waitFor(
        async () => expect(await proof.documents()).toContainEqual(proof.ready("notes/second.md")),
        { timeout: 30000 },
      );

      const afterRenameBack = await proof.liveEdit("afterRenameBack", "live", note.document);
      await vi.waitFor(
        () => {
          expect(proof.settlement(note.objectId)).toEqual({
            applied: afterRenameBack.journalCursor,
            settled: afterRenameBack.journalCursor,
          });
          expect(proof.unpushed()).toEqual([]);
          const accepted = acceptedSettlements();
          expect(accepted.every((row) => row.status === "accepted")).toBe(true);
          expect(accepted).toContainEqual(
            expect.objectContaining({
              path: "notes/second.md",
              terminalCursor: afterRenameBack.journalCursor,
              status: "accepted",
            }),
          );
        },
        { timeout: 30000 },
      );
      await vi.waitFor(
        () => {
          const text = readFileSync(join(proof.store, "notes/second.md"), "utf8");
          expect(text).toContain("beforeActivation: ordinary-owner");
          expect(text).toContain("atSecondName: ordinary-owner");
          expect(text).toContain("firstLiveEdit: live");
          expect(text).toContain("afterRenameBack: live");
        },
        { timeout: 15000 },
      );
      expect(proof.reports).toEqual([]);
      return {
        firstLive: firstLive.journalCursor,
        afterRenameBack: afterRenameBack.journalCursor,
      };
    }),
  180000,
);
