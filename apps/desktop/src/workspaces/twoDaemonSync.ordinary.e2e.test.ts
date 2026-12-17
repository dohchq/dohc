import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { access, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { openLiveDaemonWorkspace } from "../../e2e/helpers/daemonSeed";
import { spawnSyncRelay } from "../../e2e/helpers/syncRelay";
import { REAL_DAEMON_DEADLINE_MS } from "../testing/realDaemonWorkspaceSessions";
import {
  createWorkspaceEngineCapture,
  type WorkspaceEngineCapture,
} from "./workspaceEngineCapture";
import { waitForPathMoments } from "./waitForPathMoments";
import { createSuiteTestScratchSync, createTestScratch } from "./testTemp";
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
});
