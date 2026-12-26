import { existsSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { listRosterGrants, rosterResponse } from "@dohc/automation-executor/roster-listing";
import { canvasFolder } from "@dohc/workspace-contracts/canvas";
import { VersionedLiveAdapter } from "@dohc/workspace-engine-client";
import { expect, it } from "vitest";
import { spawnSyncRelay } from "../../e2e/helpers/syncRelay";
import { createDescribeWorkReferencesHandler } from "../ipc/workLinksIpc";
import { createCanvasFileMoves } from "./canvasFileMoves";
import { createShareChangeGate } from "./shareChangeGate";
import { createTestScratch } from "./testTemp";
import {
  compiledRelayMain,
  engine,
  openLiveDaemonCapture,
  pushUntilDrained,
  writeAndCapture,
  type LiveDaemonCapture,
} from "./twoDaemonSync.fixture";
import { createWorkspaceFileMutationOwner } from "./workspaceFileMutationOwner";

const CANVAS = "11111111-2222-4333-8444-555555555555";
const folder = canvasFolder(CANVAS);

// The engine names the file and records its move, and the relay lists the shares.
it.skipIf(engine.missing)(
  "leaves a file outside a canvas while an earlier share still opens the path it would land on",
  async () => {
    const workspaceId = "canvas-file-moves";
    const token = `test:${workspaceId}`;
    const rootPath = await createTestScratch("canvas-file-moves-home-");
    const relay = await spawnSyncRelay({
      dbPath: join(await createTestScratch("canvas-file-moves-relay-"), "relay", "relay.sqlite"),
      compiledMain: compiledRelayMain,
    });
    const ask = async (path: string, body?: object) =>
      rosterResponse(
        await fetch(relay.baseUrl + path, {
          method: body ? "POST" : "GET",
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
          ...(body && { body: JSON.stringify(body) }),
        }),
      );
    let daemon: LiveDaemonCapture | null = null;
    try {
      daemon = await openLiveDaemonCapture({
        workspaceId,
        rootPath,
        relay: { baseUrl: relay.baseUrl, token },
      });
      const live = daemon;
      await live.relay.claim();
      await live.chats.ensureGeneralChannel({ workspaceId });
      const landing = `${folder}/Menu.md`;
      await writeAndCapture(live, rootPath, `${folder}/Plan.md`, "Bring the float.\n");
      await writeAndCapture(live, rootPath, landing, "An older menu.\n");
      await writeAndCapture(live, rootPath, "Trips/Menu.md", "Soup at noon.\n");
      await pushUntilDrained(live.relay);
      const shared = await ask(`/sync/${workspaceId}/shares`, {
        recipientEmail: "ben@dohc.test",
        access: "view",
        paths: [landing],
      });
      expect(shared.status).toBe(200);
      const { shareId, grantId } = shared.body as { shareId: string; grantId: string };
      await rm(join(rootPath, landing));
      await live.reconcileCapture();

      const inEngine = <T>(work: (adapter: VersionedLiveAdapter) => Promise<T>) =>
        live.sessions.run(live.workspace, async ({ client, workspace }) =>
          work(new VersionedLiveAdapter(client, workspace, { workspaceId })),
        );
      const describe = createDescribeWorkReferencesHandler({
        withEngineAdapter: (_workspace: unknown, work) => inEngine(work),
      });
      const workspace = { ...live.workspace, workspaceId, rootPath };
      const owner = createWorkspaceFileMutationOwner<object, typeof workspace>({
        historyFor: () => ({}) as never,
        assertTrustedSender: () => undefined,
        withRendererWorkspaceOperation: async (_event, _id, work) =>
          work({
            authorityId: Symbol("attachment"),
            workspace,
            signal: new AbortController().signal,
            capture: live.capture,
            yDocSessions: {
              withDocumentUnowned: async (_id, _path, work) => work(),
              markDeletedUnderPath: () => undefined,
            },
            assertCurrent: () => undefined,
          }),
        shareViewFiles: {} as never,
        trashItem: async () => undefined,
        localPerson: async () => ({ kind: "human", humanId: "local-person" }),
        notifyRenderer: () => undefined,
        shareViewEdited: () => undefined,
        logError: () => undefined,
      });
      const moves = createCanvasFileMoves<object, typeof workspace>({
        describe: async (_workspace, references) =>
          (
            await describe(
              { workspaceId, references },
              { operation: { workspace, signal: new AbortController().signal } },
            )
          ).links,
        openVersion: () =>
          inEngine(
            async (adapter) => (await adapter.getActiveVersion({ workspaceId }))?.id ?? null,
          ),
        sharesNow: async () => {
          const answer = await listRosterGrants(workspaceId, (path) => ask(path));
          return answer.kind === "answered" ? answer.listing : null;
        },
        holdShares: createShareChangeGate(fetch).hold,
        draftsSaved: async () => true,
        movePath: owner.movePath,
      });
      const { reference } = await inEngine((adapter) =>
        adapter.makeWorkReference({ workspaceId, target: { kind: "file", path: "Trips/Menu.md" } }),
      );
      const file = { reference, path: "Trips/Menu.md" };
      await writeAndCapture(
        live,
        rootPath,
        `${folder}/canvas.dohc.json`,
        JSON.stringify({
          version: 1,
          id: CANVAS,
          title: "Print fair",
          channelName: "print-fair",
          roomId: null,
          cards: [
            {
              id: "00000000-0000-4000-8000-000000000001",
              reference,
              z: 0,
              bounds: { x: 0, y: 0, width: 320, height: 240 },
            },
          ],
        }),
      );
      const move = (moved: Parameters<typeof moves.move>[1]["file"], people: string[] = []) =>
        moves.move({}, { workspaceId, canvasId: CANVAS, moveId: "m", file: moved, people });

      const check = () => moves.check(workspace, { canvasId: CANVAS, files: [file] });
      expect(await check()).toEqual({ stays: ["shared-there"], people: [[]] });
      expect(await move(file)).toEqual({ stays: "shared-there" });
      expect(existsSync(join(rootPath, landing))).toBe(false);

      const ended = await ask(`/sync/shares/${shareId}/grants/${grantId}/revoke`, { workspaceId });
      expect(ended.status).toBe(200);
      expect(await move(file)).toEqual({ path: landing });
      expect(await readFile(join(rootPath, landing), "utf8")).toBe("Soup at noon.\n");
      // The widget's reference follows the file, so the same one takes it back.
      expect(await move({ reference, path: landing, backTo: "Trips/Menu.md" })).toEqual({
        path: "Trips/Menu.md",
      });

      // Someone gets the canvas. The same click then needs their name.
      const given = await ask(`/sync/${workspaceId}/shares`, {
        recipientEmail: "ana@dohc.test",
        access: "edit",
        paths: [folder],
      });
      expect(given.status).toBe(200);
      const [people] = (await check()).people;
      expect(people!.map(({ name }) => name)).toEqual(["ana@dohc.test"]);
      const ids = people!.map(({ id }) => id);
      expect(await move(file)).toEqual({ stays: "people-changed" });
      expect(await move(file, ids)).toEqual({ path: landing });
      const back = { reference, path: landing, backTo: "Trips/Menu.md" };
      expect(await move(back, ids)).toEqual({ path: "Trips/Menu.md" });
      const { shareId: canvasShare, grantId: canvasGrant } = given.body as typeof shared.body & {
        shareId: string;
        grantId: string;
      };
      await ask(`/sync/shares/${canvasShare}/grants/${canvasGrant}/revoke`, { workspaceId });

      // The server remembers a list that was at the canvas's top, and leaves its files out for good.
      const definition = `${folder}/collection.yaml`;
      await writeAndCapture(live, rootPath, definition, "name: Leads\n");
      await pushUntilDrained(live.relay);
      expect(await move(file)).toEqual({ stays: "was-list" });
      await rm(join(rootPath, definition));
      await live.reconcileCapture();
      await pushUntilDrained(live.relay);
      expect(await move(file)).toEqual({ stays: "was-list" });

      // Another file at the path isn't the one the widget shows.
      await rm(join(rootPath, "Trips/Menu.md"));
      await live.reconcileCapture();
      await mkdir(join(rootPath, "Trips/Menu.md"));
      await writeFile(join(rootPath, "Trips/Menu.md/Private.md"), "Private.\n");
      await live.reconcileCapture();
      expect(await move(file)).toEqual({ stays: "changed" });
    } finally {
      await daemon?.close();
      await relay.stop();
    }
  },
  60_000,
);
