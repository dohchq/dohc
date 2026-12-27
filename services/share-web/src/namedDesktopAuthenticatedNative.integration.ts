import { listenLoopback } from "./testing/nativeLoopback.js";
import { createNamedDesktopLive as createDesktopAdmission } from "../../sync-relay/src/namedDesktopLive.js";
import { createLiveTickets } from "../../sync-relay/src/liveTickets.js";
import { createLiveHostReports } from "../../sync-relay/src/namedLiveHostReports.js";
import { createNamedDesktopLiveCapture } from "../../../apps/desktop/src/workspaces/namedDesktopLive.js";
import { preserveLiveDraft } from "../../../apps/desktop/src/workspaces/liveDraftRecovery.js";
import { createEngineYDocSessionIpc } from "../../../apps/desktop/src/workspaces/engineYDocSessionIpc.js";
import {
  bindEngineYDoc,
  EngineYDocDeliveryRefusedError,
} from "../../../apps/desktop/src/renderer/collab/engineYDocProvider.js";
import { CHANNELS } from "../../../apps/desktop/src/ipc/channels.js";
import {
  EngineYDocRemoteUpdateEvent,
  EngineYDocSaveStateEvent,
} from "../../../apps/desktop/src/ipc/bridgeContract.js";
import { declareBodySequence } from "@dohc/ydoc-projection/body-sequence-yjs";
import { createNamedLiveRoutes } from "../../sync-relay/src/namedLiveRoutes.js";
import { EventEmitter } from "node:events";
import { createServer as createHttpsServer } from "node:https";
import { sha256Hex as hash } from "@dohc/workspace-core/hash";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { nativeProofDatabase } from "./testing/nativeProofDatabase.js";
import { expect, it } from "vitest";
import * as Y from "yjs";
import { markdownToYDoc, yDocToMarkdown } from "@dohc/ydoc-projection";
import { createLiveValidationExecutor } from "../../sync-relay/src/liveValidation.js";
import { serveFetchHandler } from "@dohc/service-http";
import { createSessionActorResolver } from "@dohc/workspace-auth/session";
import {
  validationPolicy,
  frames,
  browserLimits,
  routeLimits,
  namedProofInputs,
  createProofAccounts,
  seedProofWorkspace,
  createProofDeployment,
  provisionProofWorkspace,
  registerProofDocument,
  grantProofShares,
} from "./testing/namedProof.js";
import { startServiceLiveHost } from "../../sync-relay/src/serviceLiveHost.js";
import { createSyncRelayHandler } from "../../sync-relay/src/server.js";
import { createNamedFrameChanges } from "../../sync-relay/src/liveHostChanges.js";
import { ensureLocalhostTls } from "./testing/device-control/localhostTls.js";

const exchangeKey = "native-network-exchange-".repeat(2);
// Selected explicitly by the sealed proof runner. Never skipped for missing prerequisites.
it("edits and pauses through the desktop capture, IPC, renderer mirror and a real native host over TLS", async () => {
  const { executable, expectedHash, output, connectionString } = namedProofInputs("owner");
  const root = mkdtempSync(join(resolve(output), "desktop-named-")),
    workspace = join(root, "workspace");
  mkdirSync(workspace);
  const database = nativeProofDatabase(connectionString, "desktop_named", 5000);
  const tls = await ensureLocalhostTls();
  if (resolve(process.env.NODE_EXTRA_CA_CERTS ?? "") !== tls.certificate)
    throw new Error("Launch the proof child with its fixture CA in NODE_EXTRA_CA_CERTS.");
  const publicHttps = createHttpsServer({
    key: readFileSync(tls.key),
    cert: readFileSync(tls.certificate),
  });
  const publicHttpsPort = await listenLoopback(publicHttps);
  const audience = `https://127.0.0.1:${publicHttpsPort}`;
  try {
    const pool = await database.open();
    const { auth, relayAuth, ownerUser, password, users } = await createProofAccounts(
      pool,
      audience,
    );
    const mainVersionId = await seedProofWorkspace(executable, workspace, "owner");
    const { deployment, serviceConfig } = createProofDeployment(root, workspace, executable);
    const ownerDoc = markdownToYDoc("Hello"),
      frameChanges = createNamedFrameChanges(16);
    let active: Awaited<ReturnType<typeof startServiceLiveHost>> | undefined;
    const closes: (() => Promise<void>)[] = [],
      upgrades: Promise<void>[] = [];

    const results: Record<string, unknown> = {};
    try {
      const validationExecutor = createLiveValidationExecutor();
      closes.push(() => validationExecutor.close());
      const validate = validationExecutor.validator(validationPolicy);
      const { storage } = deployment;
      provisionProofWorkspace(storage, ownerUser.id);
      active = await startServiceLiveHost({
        trustedAccount: (accountId: string) => ({ accountId, name: accountId }),
        configPath: serviceConfig,
        ...deployment,
        frameChanges,
      });
      const { document } = registerProofDocument(
        storage,
        active.coordinate,
        ownerDoc,
        mainVersionId,
        "markdown-and-ydoc",
      );
      grantProofShares(storage, ownerUser, users);
      const resolveActor = createSessionActorResolver(relayAuth);
      const relayApp = createSyncRelayHandler({
        storage,
        shareWebOrigin: audience,
        relayExchangeKey: exchangeKey,
        namedBrowserSessionLimits: { ...browserLimits, maxSessions: 16, retentionMs: 120000 },
        resolveActor,
      });
      const captureNative: Parameters<typeof createLiveHostReports>[0]["captureNative"] = async (
        binding,
      ) => {
        if (!active) throw new Error("The native host is offline.");
        return active.captureNative(binding);
      };
      const tickets = createLiveTickets({
        storage,
        audience,
        key: "desktop-proof-ticket-key-".repeat(2),
        hostReports: createLiveHostReports({ storage, captureNative }),
      });
      const hosts = new Set([new URL(audience).host]);
      const admission = createDesktopAdmission({
        storage,
        resolveActor,
        publicOrigin: audience,
        hosts,
        tickets,
        changes: frameChanges,
        hostsMemberDocuments: () => true,
        diverged: () => false,
        readinessLimits: { maxPendingRequests: 8, maxPendingPerUser: 4, timeoutMs: 30000 },
        limits: { ...browserLimits, maxSessions: 16, retentionMs: 120000 },
        editorLimits: {
          provider: {
            frames,
            maxPendingUpdateBytes: 2000000,
            maxPendingUpdates: 4,
            maxDeliveryAttempts: 3,
          },
          maxHttpResponseBytes: 8192,
          maxSocketBufferedBytes: 2000000,
          connectTimeoutMs: 30000,
          sendTimeoutMs: 30000,
          drainPollMs: 10,
        },
      });
      const routes = createNamedLiveRoutes({
        kind: "named",
        desktopBearer: true,
        storage,
        hosts,
        publicOrigin: audience,
        exchangeKey,
        frames,
        limits: routeLimits,
        bounds: {
          maxClientVectorBytes: 100000,
          maxSyncOutputBytes: 1000000,
          maxAppliedUpdateBytes: 1000000,
          maxSubmissionBytes: 1000000,
          maxAdmissionBytes: 4000000,
        },
        validate,
        sessions: { resolve: admission.resolve },
        tickets,
        captureNative,
      });
      closes.push(async () => routes.close());
      const httpAdapter = serveFetchHandler({
        handler: (request) => {
          const path = new URL(request.url).pathname;
          return path === "/sync/live/desktop-open"
            ? admission.handle(request)
            : path.startsWith("/sync/live/desktop")
              ? routes.handle(request)
              : relayApp(request);
        },
        maxBodyBytes: () => 8192,
        oversized: () => new Response(null, { status: 404 }),
        failure: () => new Response(null, { status: 500 }),
      });
      publicHttps.on("request", (request, response) =>
        httpAdapter.emit("request", request, response),
      );
      publicHttps.on("upgrade", (request, socket, head) => {
        upgrades.push(routes.handleUpgrade(request, socket, head));
      });
      const tokens = await Promise.all(
        users.map(
          async (user) =>
            (await auth.api.signInEmail({ body: { email: user.email, password } })).token,
        ),
      );
      let nextSenderId = 1;
      let ordinaryCaptureCalls = 0;
      async function desktop(
        index: number,
        suffix: string,
        overrides: { token?: string; current?: boolean } = {},
      ) {
        const localWorkspaceId = `local-${index}-${suffix}`,
          localRoot = join(root, localWorkspaceId);
        mkdirSync(join(localRoot, "docs"), { recursive: true });
        writeFileSync(join(localRoot, "docs/a.md"), "Hello");
        const events = new EventEmitter();
        const sender = Object.assign(events, {
          id: nextSenderId++,
          isDestroyed: () => false,
          send(channel: string, payload: unknown) {
            events.emit(channel, payload);
          },
        });
        const current = overrides.current ?? true;
        let sequence = 0;
        const assertCurrent = () => {
          if (!current) throw new Error("Workspace selection changed.");
        };
        const credentials = new AbortController();
        const capture = createNamedDesktopLiveCapture({
          shareId: `share-${index}`,
          selector: { access: "edit", versionId: null, paths: ["docs"] },
          accessEnded: () => false,
          credentials: {
            relayUrl: audience,
            token: overrides.token ?? tokens[index]!,
            userId: users[index]!.id,
            signal: credentials.signal,
          },
          assertCurrent,
          preserveDraft: async (draft) => {
            await preserveLiveDraft(join(root, "profile"), localWorkspaceId, draft);
          },
        });
        const ipc = createEngineYDocSessionIpc({
          sessionFor: () => ({
            workspaceId: localWorkspaceId,
            attachmentId: Symbol.for(localWorkspaceId),
            generation: 1,
            isCurrent: () => current,
          }),
          authorities: { isCurrentAttachment: () => true },
          acquireWorkspace: () => ({
            workspace: {
              workspaceId: localWorkspaceId,
              rootPath: localRoot,
              attachmentId: Symbol.for(localWorkspaceId),
            },
            assertCurrent,
            release() {},
          }),
          captureFor: () => {
            ordinaryCaptureCalls++;
            throw new Error("Ordinary capture must not handle shared live editing.");
          },
          ensureCaptureFor: async () => {
            ordinaryCaptureCalls++;
            throw new Error("Ordinary capture must not handle shared live editing.");
          },
          isSharedView: () => true,
          sharedCaptureFor: async () => capture,
          resolveDocumentPath: async (_workspace, path) => path,
          localPersonId: () => "person-local",
          onError: () => {},
        });
        const sessionId = `${localWorkspaceId}-session`;
        const states: EngineYDocSaveStateEvent[] = [];
        sender.on(CHANNELS.engineYDocSaveState, (payload) =>
          states.push(EngineYDocSaveStateEvent.parse(payload)),
        );
        const mirror = await bindEngineYDoc({
          initializeDoc(doc) {
            declareBodySequence(doc);
            doc.getMap("frontmatter");
          },
          open: () =>
            ipc.open(sender, { workspaceId: localWorkspaceId, sessionId, path: "docs/a.md" }),
          stageLocalUpdate: () => (current ? ++sequence : null),
          applyLocalUpdate(update, seq, lineageGeneration, requestId) {
            const result = ipc.applyUpdate(sender, {
              sessionId,
              update,
              seq,
              lineageGeneration,
              requestId,
            });
            if (!result.accepted) throw new EngineYDocDeliveryRefusedError(result.reason);
          },
          onRemoteUpdate(listener) {
            const receive = (payload: unknown) => {
              const value = EngineYDocRemoteUpdateEvent.parse(payload);
              listener(value.update, value.lineageGeneration, value.head);
            };
            sender.on(CHANNELS.engineYDocRemoteUpdate, receive);
            return () => {
              sender.off(CHANNELS.engineYDocRemoteUpdate, receive);
            };
          },
          onLineageReplacement: () => () => {},
          acknowledgeLineageReplacement: async () => [],
          close: () => ipc.close(sender, { sessionId }),
        });
        const client = {
          mirror,
          sender,
          states,
          localRoot,
          close: async () => {
            await mirror.destroy();
            await ipc.shutdown();
            credentials.abort();
          },
        };
        closes.push(client.close);
        return client;
      }
      function saveWhen(
        client: Awaited<ReturnType<typeof desktop>>,
        state: EngineYDocSaveStateEvent["state"]["kind"] | "read-only",
      ) {
        const previous = client.states.find((event) =>
          state === "read-only" ? event.access === state : event.state.kind === state,
        );
        if (previous) return Promise.resolve(previous);
        return new Promise<EngineYDocSaveStateEvent>((resolve, reject) => {
          const timer = setTimeout(() => {
            client.sender.off(CHANNELS.engineYDocSaveState, receive);
            reject(new Error(`Missing ${state} save event.`));
          }, 30000);
          const receive = (payload: unknown) => {
            const event = EngineYDocSaveStateEvent.parse(payload);
            if (state === "read-only" ? event.access !== state : event.state.kind !== state) return;
            clearTimeout(timer);
            client.sender.off(CHANNELS.engineYDocSaveState, receive);
            resolve(event);
          };
          client.sender.on(CHANNELS.engineYDocSaveState, receive);
        });
      }
      function fieldWhen(doc: Y.Doc, name: string, value: string) {
        const fields = doc.getMap("frontmatter");
        if (fields.get(name) === value) return Promise.resolve();
        return new Promise<void>((resolve, reject) => {
          const timer = setTimeout(() => {
            fields.unobserve(check);
            reject(new Error(`Missing peer field ${name}.`));
          }, 30000);
          const check = () => {
            if (fields.get(name) !== value) return;
            clearTimeout(timer);
            fields.unobserve(check);
            resolve();
          };
          fields.observe(check);
        });
      }
      const first = await desktop(0, "first"),
        peer = await desktop(1, "peer");
      expect(first.mirror.available).toBe(true);
      expect(peer.mirror.available).toBe(true);
      if (!first.mirror.doc || !peer.mirror.doc) throw new Error("Missing live renderer mirrors.");
      expect(yDocToMarkdown(first.mirror.doc)).toBe("Hello\n");
      expect(yDocToMarkdown(peer.mirror.doc)).toBe("Hello\n");
      const peerSeen = fieldWhen(peer.mirror.doc, "title", "desktop-over-tls"),
        saved = saveWhen(first, "saved-to-host");
      let localUpdate!: Uint8Array;
      first.mirror.doc.once("update", (update) => {
        localUpdate = update.slice();
      });
      first.mirror.doc.getMap("frontmatter").set("title", "desktop-over-tls");
      await first.mirror.flushPendingLocalUpdates();
      const saveEvent = await saved;
      await peerSeen;
      expect(saveEvent.seq).toBe(1);
      expect(readFileSync(join(first.localRoot, "docs/a.md"), "utf8")).toBe("Hello");
      expect(readFileSync(join(peer.localRoot, "docs/a.md"), "utf8")).toBe("Hello");
      expect(ordinaryCaptureCalls).toBe(0);
      const actor = { kind: "owner", userId: ownerUser.id } as const;
      const binding = storage.resolveCurrentLiveDocumentBinding({ document, actor });
      if (binding.kind !== "current") throw new Error("Missing current binding.");
      const native = await active.captureNative(binding.binding);
      const engine = new DatabaseSync(join(workspace, ".dohc", "engine", "engine.db"), {
        readOnly: true,
      });
      try {
        const application = engine
          .prepare(
            "SELECT delivery_id, update_digest FROM live_device_update_applications WHERE update_digest = ?",
          )
          .get(hash(localUpdate));
        expect(application).toBeDefined();
        const ack = await native.client.readLiveApplicationAck(
          {
            id: native.nextRequestId(),
            workspace: native.workspace,
            registrationId: native.registrationId,
            deadlineMs: native.deadlineMs,
          },
          { deliveryId: application!.delivery_id as string, updateDigest: hash(localUpdate) },
        );
        expect(ack).toMatchObject({
          deliveryId: application!.delivery_id,
          updateDigest: hash(localUpdate),
        });
        results.nativeAck = ack;
      } finally {
        engine.close();
      }
      const settlement = await active.settle(document);
      expect(settlement).toMatchObject({ materialized: true });
      expect(readFileSync(join(workspace, "docs/a.md"), "utf8")).toBe(
        yDocToMarkdown(first.mirror.doc),
      );
      results.edit = {
        saveEvent,
        peerMarkdown: yDocToMarkdown(peer.mirror.doc),
        ordinaryCaptureCalls,
        localMarkdown: "Hello",
        settlement,
      };
      const wrong = await desktop(0, "wrong-bearer", { token: tokens[1] });
      const failedOpen = {
        state: "failed",
        message: "dohc could not open this file for editing.",
        reason: "The server did not start live editing for this page.",
        relayNotReady: true,
      };
      expect(wrong.mirror.available).toBe(false);
      expect(wrong.mirror.doc).toBeNull();
      expect(wrong.mirror.liveHostUnavailable).toBe(false);
      expect(wrong.mirror.sharedWaiting).toEqual(failedOpen);
      const stale = await desktop(0, "stale", { current: false });
      expect(stale.mirror.available).toBe(false);
      const paused = [saveWhen(first, "read-only"), saveWhen(peer, "read-only")];
      await active.close();
      active = undefined;
      const pausedEvents = await Promise.all(paused);
      expect(pausedEvents.map((event) => event.readOnlyCause)).toEqual([
        "reconnecting",
        "reconnecting",
      ]);
      const unavailable = await desktop(0, "offline");
      expect(unavailable.mirror.available).toBe(false);
      expect(unavailable.mirror.doc).toBeNull();
      expect(unavailable.mirror.liveHostUnavailable).toBe(false);
      expect(unavailable.mirror.sharedWaiting).toEqual(failedOpen);
      expect(readFileSync(join(unavailable.localRoot, "docs/a.md"), "utf8")).toBe("Hello");
      active = await startServiceLiveHost({
        trustedAccount: (accountId: string) => ({ accountId, name: accountId }),
        configPath: serviceConfig,
        ...deployment,
        frameChanges,
      });
      const reopened = await desktop(0, "reopened");
      expect(reopened.mirror.available).toBe(true);
      if (!reopened.mirror.doc) throw new Error("Missing reopened live renderer mirror.");
      expect(yDocToMarkdown(reopened.mirror.doc)).toBe(yDocToMarkdown(first.mirror.doc));
      expect(ordinaryCaptureCalls).toBe(0);
      results.lifecycle = {
        wrongBearerRefused: true,
        staleSelectionRefused: true,
        hostLossReadOnly: true,
        offlineOpenReadOnly: true,
        freshOpenAfterRestart: true,
      };
      expect(hash(readFileSync(executable))).toBe(expectedHash);
      writeFileSync(
        join(root, "result.json"),
        JSON.stringify(
          {
            verdict: "PASS",
            executable,
            sha256: expectedHash,
            scope:
              "Real BetterAuth bearer admission, production desktop capture, IPC session and renderer Y.Doc mirror, TLS/WSS, two named principals, native application ACK and service settlement, host-loss and explicit reopen",
            omissions: [
              "Electron window and UI rendering",
              "Pending-draft write failure and recovery UI",
              "Configured ordinary-import activation",
              "Admitted-load matrix",
            ],
            results,
          },
          null,
          2,
        ),
      );
    } finally {
      for (const close of closes.reverse()) await close();
      await Promise.allSettled(upgrades);
      await active?.close();
      deployment.storage.close();
      ownerDoc.destroy();
    }
  } finally {
    publicHttps.closeAllConnections();
    await new Promise<void>((done) => publicHttps.close(() => done()));
    await database.close();
  }
}, 180000);
