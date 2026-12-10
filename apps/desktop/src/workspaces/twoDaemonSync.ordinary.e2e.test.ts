import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { access, readFile, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { VersionedLiveAdapter } from "@dohc/workspace-engine-client";
import { openLiveDaemonWorkspace } from "../../e2e/helpers/daemonSeed";
import { spawnSyncRelay } from "../../e2e/helpers/syncRelay";
import { REAL_DAEMON_DEADLINE_MS } from "../testing/realDaemonWorkspaceSessions";
import { createBackgroundLiveStart, syncedNotePaths, writtenOnlyBy } from "./backgroundLiveStart";
import { CAPTURE_MOMENT_RECORDED_EVENT, scopeOf } from "./captureActivityBridge";
import { createRelaySyncEngine } from "./relaySyncEngine";
import {
  createWorkspaceEngineCapture,
  type WorkspaceEngineCapture,
} from "./workspaceEngineCapture";
import { waitForPathMoments } from "./waitForPathMoments";
import { createSuiteTestScratchSync, createTestScratch } from "./testTemp";
import { SECRET_FILE_STORE_RELATIVE_PATH } from "./workspaceDataKey";
import {
  engine,
  compiledRelayMain,
  openJoinedDaemonCapture,
  openLiveDaemonCapture,
  pullAndExpect,
  pullCaptured,
  pushUntilDrained,
  writeAndCapture,
  type LiveDaemonCapture,
} from "./twoDaemonSync.fixture";

describe.skipIf(engine.missing)("ordinary relay scenarios", () => {
  let relayServer: Awaited<ReturnType<typeof spawnSyncRelay>>;
  let starting: Promise<typeof relayServer> | undefined;

  // Cover the helper's 120 s startup guard and its shutdown drain.
  beforeAll(async () => {
    // Per-test scratch is removed after each case; this store belongs to the suite.
    const relayRoot = createSuiteTestScratchSync("dohc-ordinary-relay-");
    starting = spawnSyncRelay({
      dbPath: join(relayRoot, "relay", "relay.sqlite"),
      compiledMain: compiledRelayMain,
    });
    relayServer = await starting;
  }, 150_000);

  afterAll(async () => {
    await (await starting?.catch(() => undefined))?.stop();
  }, 30_000);

  it(
    "names the person on their restore in local History after a reopen, and never sends them to the relay",
    async () => {
      const workspaceId = `two-daemon-person-restore-${randomUUID()}`;
      const root = await createTestScratch("dohc-person-restore-");
      const relayConnection = { baseUrl: relayServer.baseUrl, token: "test:" + workspaceId };
      const person = { kind: "human", humanId: "local-person" } as const;
      let owner: Awaited<ReturnType<typeof openLiveDaemonWorkspace>> | undefined;
      let capture: WorkspaceEngineCapture | undefined;
      const restoreMoment = async (momentId: string) =>
        (await capture!.listMoments({ limit: 100 })).moments.find(
          (moment) => moment.id === momentId,
        );
      try {
        owner = await openLiveDaemonWorkspace({ workspaceId, rootPath: root }, { maxRestarts: 0 });
        capture = createWorkspaceEngineCapture({
          ...owner.workspace,
          rustEngineSessions: owner.sessions,
        });
        const relay = owner.relay.bind({ ...owner.workspace, relay: relayConnection });
        await relay.claim();
        await owner.chats.ensureGeneralChannel({ workspaceId });
        await capture.writeAuthoredFile(join(root, "plan.md"), "first\n", person, {
          createOnly: true,
        });
        await capture.writeAuthoredFile(join(root, "plan.md"), "second\n", person);
        const [edit] = await waitForPathMoments(capture, "plan.md", 2);
        const { restoredMomentId } = await capture.restoreFileToBeforeMoment(edit!.id, person);
        expect(await readFile(join(root, "plan.md"), "utf8")).toBe("first\n");
        expect(await restoreMoment(restoredMomentId)).toMatchObject({
          metadata: { origin: "restore" },
          authors: [person],
        });

        expect((await pushUntilDrained(relay)).pushed).toBeGreaterThan(0);
        const relayDb = new DatabaseSync(relayServer.dbPath, { readOnly: true });
        try {
          const sent = relayDb
            .prepare(
              "SELECT payload_json FROM sync_relay_log WHERE workspace_id=? AND op_kind='moment.append' AND json_extract(payload_json, '$.momentId')=?",
            )
            .get(workspaceId, restoredMomentId) as { payload_json: string } | undefined;
          expect(JSON.parse(sent!.payload_json)).toMatchObject({ metadata: { origin: "restore" } });
          expect(JSON.parse(sent!.payload_json).authors).toBeUndefined();
          expect(JSON.parse(sent!.payload_json).attributionUnavailable).toBeUndefined();
          expect(sent!.payload_json).not.toContain(person.humanId);
        } finally {
          relayDb.close();
        }

        await capture.stop();
        await owner.close();
        owner = await openLiveDaemonWorkspace({ workspaceId, rootPath: root }, { maxRestarts: 0 });
        capture = createWorkspaceEngineCapture({
          ...owner.workspace,
          rustEngineSessions: owner.sessions,
        });
        expect(await restoreMoment(restoredMomentId)).toMatchObject({
          metadata: { origin: "restore" },
          authors: [person],
        });
      } finally {
        await capture?.stop();
        await owner?.close();
      }
    },
    3 * REAL_DAEMON_DEADLINE_MS,
  );

  it(
    "drops a page from the other computer when it is deleted in a file manager, whoever wrote it",
    async () => {
      const workspaceId = `two-daemon-outside-delete-${randomUUID()}`;
      const relay = { baseUrl: relayServer.baseUrl, token: "test:" + workspaceId };
      const rootA = await createTestScratch("dohc-outside-delete-a-");
      const rootB = await createTestScratch("dohc-outside-delete-b-");
      const agent = { kind: "agent", agentId: "helper", onBehalfOf: "local:person" } as const;
      const deletedOutside = async (daemon: LiveDaemonCapture, root: string, path: string) => {
        await daemon.reconcileCapture();
        await rm(join(root, path));
        const [latest] = (await waitForPathMoments(daemon.capture, path, 2)).sort(
          (a, b) => b.momentOrder - a.momentOrder,
        );
        expect(latest?.operation, `${path} is recorded as deleted`).toBe("delete");
      };
      const onDisk = (root: string, path: string) =>
        access(join(root, path)).then(
          () => true,
          () => false,
        );
      let a: LiveDaemonCapture | undefined;
      let b: LiveDaemonCapture | undefined;
      try {
        a = await openLiveDaemonCapture({ workspaceId, rootPath: rootA, relay });
        await a.relay.claim();
        await a.chats.ensureGeneralChannel({ workspaceId });
        await pushUntilDrained(a.relay);
        await a.capture.writeAuthoredFile(join(rootA, "by-agent.md"), "from an agent\n", agent, {
          createOnly: true,
        });
        await waitForPathMoments(a.capture, "by-agent.md", 1);
        await writeAndCapture(a, rootA, "synced.md", "from the other computer\n");
        expect((await pushUntilDrained(a.relay)).pushed).toBeGreaterThan(0);

        b = await openJoinedDaemonCapture({ workspaceId, rootPath: rootB, relay });
        await pullAndExpect(b, rootB, "by-agent.md", "from an agent\n");
        expect(await readFile(join(rootB, "synced.md"), "utf8")).toBe("from the other computer\n");

        await deletedOutside(a, rootA, "by-agent.md");
        await deletedOutside(b, rootB, "synced.md");
        expect((await pushUntilDrained(a.relay)).pushed).toBeGreaterThan(0);
        expect((await pushUntilDrained(b.relay)).pushed).toBeGreaterThan(0);
        await pullCaptured(b.relay, b.capture);
        await pullCaptured(a.relay, a.capture);
        expect(await onDisk(rootB, "by-agent.md"), "the agent's page leaves B").toBe(false);
        expect(await onDisk(rootA, "synced.md"), "the synced page leaves A").toBe(false);
      } finally {
        await Promise.allSettled([b?.close(), a?.close()]);
      }
    },
    3 * REAL_DAEMON_DEADLINE_MS,
  );

  it(
    "leaves a pulled note the owner wrote for the owner's desktop to seed, so the joiner takes the owner's claim",
    async () => {
      const workspaceId = `two-daemon-own-note-${randomUUID()}`;
      const relay = { baseUrl: relayServer.baseUrl, token: "test:" + workspaceId };
      const rootA = await createTestScratch("dohc-own-note-a-");
      const rootB = await createTestScratch("dohc-own-note-b-");
      const claimOf = (root: string, objectId: string) => {
        const db = new DatabaseSync(join(root, SECRET_FILE_STORE_RELATIVE_PATH), {
          readOnly: true,
        });
        try {
          return db
            .prepare(
              "SELECT lineage_claim_id AS claim, base_relay_seq AS baseSeq FROM ydoc_docs WHERE workspace_id=? AND version_id='main' AND object_id=?",
            )
            .get(workspaceId, objectId) as
            | { claim: string | null; baseSeq: number | null }
            | undefined;
        } finally {
          db.close();
        }
      };
      let a: LiveDaemonCapture | undefined;
      let b: LiveDaemonCapture | undefined;
      let syncB: ReturnType<typeof createRelaySyncEngine> | undefined;
      let backgroundLiveStart: ReturnType<typeof createBackgroundLiveStart> | undefined;
      let stopCapturing: (() => void) | undefined;
      try {
        a = await openLiveDaemonCapture({ workspaceId, rootPath: rootA, relay });
        await a.relay.claim();
        await a.chats.ensureGeneralChannel({ workspaceId });
        expect((await pushUntilDrained(a.relay)).pushed).toBeGreaterThan(0);
        const relayDb = new DatabaseSync(relayServer.dbPath, { readOnly: true });
        const { owner_user_id: ownerUserId } = relayDb
          .prepare("SELECT owner_user_id FROM sync_relay_workspaces WHERE workspace_id=?")
          .get(workspaceId) as { owner_user_id: string };
        relayDb.close();

        b = await openJoinedDaemonCapture({ workspaceId, rootPath: rootB, relay });
        await pullCaptured(b.relay, b.capture);

        await writeAndCapture(a, rootA, "own.md", "# Mine\n");
        await a.sessions.run(a.workspace, async ({ client, workspace: handle }) => {
          await new VersionedLiveAdapter(client, handle, { workspaceId }).writeTextFile({
            workspaceId,
            versionId: "main",
            path: "helper.md",
            text: "# From a helper\n",
            publish: true,
            metadata: { origin: "api" },
            author: { kind: "agent", agentId: "helper", onBehalfOf: "teammate" },
          });
        });
        const ownObjectId = (await a.capture.fileObjectIdForPath("own.md"))!;
        expect(ownObjectId).toBeTruthy();
        expect((await pushUntilDrained(a.relay)).pushed).toBeGreaterThan(0);

        const answers = new Map<string, boolean>();
        const outcomes = new Map<string, "existing" | "absent">();
        const errors: unknown[] = [];
        backgroundLiveStart = createBackgroundLiveStart({
          eligible: () => true,
          noteIdentity: async (_targetWorkspaceId, path) => {
            const objectId = await b!.capture.fileObjectIdForPath(path);
            return objectId ? { versionId: "main", objectId } : null;
          },
          showsOnPhone: async () => true,
          catchUp: async (_targetWorkspaceId, signal) => {
            await syncB!.catchUp({ signal });
            return !signal.aborted && syncB!.snapshot().syncFailure === null;
          },
          relayLiveNotes: async () => new Set(),
          noteBytes: async (_targetWorkspaceId, path) =>
            await stat(join(rootB, path)).then(
              (entry) => entry.size,
              () => null,
            ),
          isLossyNote: async () => false,
          writtenOnlyByThisAccount: async (_targetWorkspaceId, objectId) => {
            const { moments } = await b!.capture.listMoments({
              versionId: "main",
              objectId,
              limit: 1,
            });
            const answer = !moments[0] || writtenOnlyBy(moments[0].authors, ownerUserId);
            answers.set(objectId, answer);
            return answer;
          },
          start: async (_targetWorkspaceId, path) => {
            const session = await b!.capture.openYDocSession({
              path,
              contentKind: "richdoc",
              onRemoteUpdate: () => undefined,
            });
            await session.close();
            outcomes.set(path, session.lineageAtOpen);
          },
          onError: (_message, error) => errors.push(error),
          quietMs: 50,
          gapMs: 50,
          maxWaitMs: 500,
        });
        syncB = createRelaySyncEngine({
          rootDir: rootB,
          relay,
          operations: b.relay,
          capture: b.capture,
          onChange: () => undefined,
          debounceMs: 50,
          pagePulled: (paths) => {
            const notes = syncedNotePaths(paths);
            if (notes.length > 0) backgroundLiveStart!.pulled(workspaceId, notes);
          },
          afterSuccessfulPull: async () => {
            backgroundLiveStart!.retry(workspaceId);
          },
        });
        const captured: string[] = [];
        const unsubscribe = b.onEvent((event) => {
          if (event.name !== CAPTURE_MOMENT_RECORDED_EVENT) return;
          const scope = scopeOf(event.payload);
          if (scope?.workspaceId !== workspaceId || !scope.paths) return;
          captured.push(...scope.paths);
          backgroundLiveStart!.note(workspaceId, scope.paths);
        });
        stopCapturing = unsubscribe;
        await syncB.start();

        await vi.waitFor(
          () => {
            expect(captured).toContain("own.md");
            expect(answers.get(ownObjectId)).toBe(true);
            expect(outcomes.get("helper.md")).toBe("absent");
          },
          { timeout: REAL_DAEMON_DEADLINE_MS, interval: 50 },
        );
        expect(outcomes.has("own.md")).toBe(false);
        expect(claimOf(rootB, ownObjectId)?.claim ?? null).toBeNull();
        expect(errors).toEqual([]);

        const ownerSeed = await a.capture.openYDocSession({
          path: "own.md",
          contentKind: "richdoc",
          onRemoteUpdate: () => undefined,
        });
        await ownerSeed.close();
        expect(ownerSeed.lineageAtOpen).toBe("absent");
        await vi.waitFor(
          async () => {
            await pushUntilDrained(a!.relay);
            await pullCaptured(a!.relay, a!.capture);
            expect(claimOf(rootA, ownObjectId)?.baseSeq ?? null).not.toBeNull();
          },
          { timeout: REAL_DAEMON_DEADLINE_MS, interval: 100 },
        );
        const ownerClaim = claimOf(rootA, ownObjectId)!.claim;
        expect(ownerClaim).toMatch(/^[0-9a-f]{64}$/);
        await vi.waitFor(
          () => {
            syncB!.queuePull();
            expect(claimOf(rootB, ownObjectId)?.baseSeq ?? null).not.toBeNull();
          },
          { timeout: REAL_DAEMON_DEADLINE_MS, interval: 100 },
        );
        expect(claimOf(rootB, ownObjectId)!.claim).toBe(ownerClaim);
      } finally {
        stopCapturing?.();
        await backgroundLiveStart?.stop();
        await syncB?.stop();
        await Promise.allSettled([b?.close(), a?.close()]);
      }
    },
    3 * REAL_DAEMON_DEADLINE_MS,
  );
});
