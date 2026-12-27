import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { insertElementRevision } from "@dohc/excalidraw-scene";
import {
  openEngineYdocProviderSession,
  VersionedLiveAdapter,
  type EngineTransport,
} from "@dohc/workspace-engine-client";
import { expect, it } from "vitest";
import * as Y from "yjs";
import { mark } from "../renderer/canvas/drawingScene.fixture";
import { requireEngineBinaryOrSkip } from "../testing/engineBinary";
import {
  createRealDaemonLifecycle,
  createRealDaemonWorkspaceSessions,
} from "../testing/realDaemonWorkspaceSessions";
import { createTestScratch } from "./testTemp";
import { waitForPathMoments } from "./waitForPathMoments";
import { createWorkspaceEngineCapture } from "./workspaceEngineCapture";

const engine = requireEngineBinaryOrSkip();
const PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

const sketchElement = { width: 10, height: 10, versionNonce: 1, updated: 1_700_000_000_000 };

// "Plan" sorts before "assets/", so in path order the sketch would bring its picture back first.
it.skipIf(engine.missing)(
  "undoes an agent run that deleted a sketch and its picture without reporting a failure",
  async () => {
    const rootPath = await createTestScratch("dohc-agent-run-undo-sketch-");
    const path = "Plan.excalidraw";
    await writeFile(
      join(rootPath, path),
      JSON.stringify({
        type: "excalidraw",
        version: 2,
        elements: [
          mark("image", {
            ...sketchElement,
            id: "image",
            index: "a0",
            fileId: "picture",
            status: "saved",
            scale: [1, 1],
          }),
        ],
        appState: {},
        files: {
          picture: {
            id: "picture",
            mimeType: "image/png",
            dataURL: `data:image/png;base64,${PNG}`,
            created: 1_700_000_000_000,
          },
        },
      }),
    );
    const workspace = {
      workspaceId: "agent-run-undo-sketch",
      rootPath,
      attachmentId: Symbol("agent-run-undo-sketch"),
    };
    const lifecycle = createRealDaemonLifecycle({ command: engine.require(), maxRestarts: 0 });
    const sessions = createRealDaemonWorkspaceSessions(lifecycle);
    const capture = createWorkspaceEngineCapture({ ...workspace, rustEngineSessions: sessions });
    await lifecycle.start();
    try {
      capture.start();
      await capture.flush();
      await waitForPathMoments(capture, path, 1);
      await sessions.run(workspace, async (binding) => {
        const files = new VersionedLiveAdapter(binding.client, binding.workspace, {
          workspaceId: workspace.workspaceId,
        });
        const seeded = await files.readTextFile({
          workspaceId: workspace.workspaceId,
          versionId: "main",
          path,
        });
        const provider = await openEngineYdocProviderSession({
          transport: binding.client as EngineTransport,
          workspace: binding.workspace,
          versionId: "main",
          path,
          expectedObjectId: seeded!.objectId,
          contentKind: "scene",
          seedAbsentLineage: true,
          onRemoteUpdate: () => undefined,
        });
        const unsaved = Y.encodeStateVector(provider.doc);
        insertElementRevision(
          provider.doc,
          mark("rectangle", { ...sketchElement, id: "beside", index: "a1" }),
        );
        await provider.applyLocalUpdate(Y.encodeStateAsUpdate(provider.doc, unsaved), {
          idempotencyKey: "edit",
          attribution: { actorKind: "human" },
          armSettle: false,
        });
        await provider.settleNow({ summary: "Edit sketch" });
        await provider.close({ settle: false });
      });
      await capture.flush();
      const picture = (await capture.listMoments({ limit: 20 })).moments
        .map((moment) => moment.path)
        .find((candidate) => candidate.endsWith(".png"));
      expect(picture).toMatch(/^assets\//u);
      expect(existsSync(join(rootPath, picture!))).toBe(true);

      await sessions.run(workspace, async (binding) => {
        const files = new VersionedLiveAdapter(binding.client, binding.workspace, {
          workspaceId: workspace.workspaceId,
        });
        const current = await files.readTextFile({
          workspaceId: workspace.workspaceId,
          versionId: "main",
          path,
        });
        await files.deleteTextFile({
          workspaceId: workspace.workspaceId,
          versionId: "main",
          path,
          expectedObjectId: current!.objectId,
          expectedSha256: createHash("sha256").update(current!.text!).digest("hex"),
          requestId: "agent-delete",
          metadata: { origin: "api", summary: "Delete sketch" },
          author: {
            kind: "agent",
            agentId: "rover",
            agentName: "Rover",
            onBehalfOf: "local-person",
            agentRunId: "run-sketch",
          },
        });
      });
      await capture.flush();
      expect(existsSync(join(rootPath, path))).toBe(false);
      expect(existsSync(join(rootPath, picture!))).toBe(false);

      const plan = await capture.planUndoAgentRun("run-sketch");
      expect(plan.restorable.map((item) => item.path)).toEqual([path, picture]);
      const undone = await capture.undoAgentRun(
        "run-sketch",
        { kind: "human", humanId: "local-person" },
        { expectedPlanToken: plan.planToken },
      );
      expect(undone).toMatchObject({ failed: [], skipped: [] });
      expect(undone.restored.map((item) => item.path).sort()).toEqual([path, picture]);
      expect(existsSync(join(rootPath, path))).toBe(true);
      expect(existsSync(join(rootPath, picture!))).toBe(true);

      // Undoing that undo never removes a sketch, so the picture it shows has to stay too.
      const reverse = await capture.planUndoAgentRun(undone.correlationId!, {
        kind: "restore-batch",
      });
      expect(reverse.restorable).toEqual([]);
      expect(reverse.skipped.map(({ path, reason }) => ({ path, reason }))).toEqual([
        { path, reason: "drawing" },
        { path: picture, reason: "drawing" },
      ]);
      await capture.undoAgentRun(
        undone.correlationId!,
        { kind: "human", humanId: "local-person" },
        { kind: "restore-batch", expectedPlanToken: reverse.planToken },
      );
      expect(existsSync(join(rootPath, path))).toBe(true);
      expect(existsSync(join(rootPath, picture!))).toBe(true);
    } finally {
      await capture.stop();
      await sessions.closeAll();
      await lifecycle.stop();
    }
  },
  120_000,
);
