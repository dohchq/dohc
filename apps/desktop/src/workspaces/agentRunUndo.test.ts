import { mkdir, readFile, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  DaemonRefusalError,
  VERSIONED_METHOD,
  type JsonObject,
} from "@dohc/workspace-engine-client";
import { VersionedLoopbackEngine } from "@dohc/workspace-engine-client/testing";
import { mockDaemonSessions } from "../testing/liveEngineSessions";
import { APP_RESPONSE_REMOVAL } from "./ownerAppResponseModeration";
import {
  createWorkspaceEngineCapture,
  type WorkspaceEngineCapture,
} from "./workspaceEngineCapture";
import { drawingPictureFolder } from "./drawingPictures";
import { createTestScratch } from "./testTemp";
import { RESTORE_REFUSAL_WORDS } from "../ipc/errorWords";

const RESTORER = { kind: "human", humanId: "local-person" } as const;

function agentAuthor(agentRunId: string, agentId = "rover", agentName = "Rover") {
  return {
    kind: "agent" as const,
    agentId,
    agentName,
    onBehalfOf: "local-person",
    agentRunId,
  };
}

async function writeDisk(root: string, path: string, contents: string) {
  const absolute = join(root, path);
  await mkdir(dirname(absolute), { recursive: true });
  await writeFile(absolute, contents);
}

async function readDisk(root: string, path: string): Promise<string> {
  return readFile(join(root, path), "utf8");
}

function createCapture(
  root: string,
  loopback: VersionedLoopbackEngine,
  options?: {
    hasRetainedLiveDraft?: (path: string, objectId: string) => Promise<boolean>;
  },
): WorkspaceEngineCapture {
  const workspaceId = "agent-run-undo-test";
  return createWorkspaceEngineCapture({
    workspaceId,
    rootPath: root,
    attachmentId: Symbol("agent-run-undo-test"),
    rustEngineSessions: mockDaemonSessions({ rootPath: root, workspaceId, loopback }),
    hasRetainedLiveDraft: options?.hasRetainedLiveDraft,
  });
}

describe("planUndoAgentRun and undoAgentRun", () => {
  it("restores modified files across multiple edits, deletes created files, and records one correlated restore pass", async () => {
    const root = await createTestScratch("dohc-agent-run-undo-basic-");
    const loopback = new VersionedLoopbackEngine();
    const engine = createCapture(root, loopback);
    try {
      await writeDisk(root, "notes/plan.md", "Initial plan\n");
      await writeDisk(root, "notes/budget.md", "Initial budget\n");
      await engine.flush();

      const run = agentAuthor("run-1");
      await engine.writeAuthoredFile(join(root, "notes/plan.md"), "Draft 1\n", run);
      await engine.writeAuthoredFile(join(root, "notes/plan.md"), "Draft 2\n", run);
      await engine.writeAuthoredFile(join(root, "notes/budget.md"), "Updated budget\n", run);
      await engine.writeAuthoredFile(join(root, "notes/checklist.md"), "Created by Rover\n", run);

      const plan = await engine.planUndoAgentRun("run-1", {
        resolveAgentName: (author) => (author.agentId === "rover" ? "Rover" : "Agent"),
      });
      expect(plan.agentRunId).toBe("run-1");
      expect(plan.agentName).toBe("Rover");
      expect(plan.truncated).toBe(false);
      expect(plan.skipped).toEqual([]);
      expect(plan.restorable.map((item) => [item.path, item.action, item.momentCount])).toEqual([
        ["notes/budget.md", "restore", 1],
        ["notes/checklist.md", "delete", 1],
        ["notes/plan.md", "restore", 2],
      ]);

      const undone = await engine.undoAgentRun("run-1", RESTORER, {
        expectedTargets: plan.restorable.map(
          ({ objectId, path, earliestMomentId, latestMomentId, action }) => ({
            objectId,
            path,
            earliestMomentId,
            latestMomentId,
            action,
          }),
        ),
      });
      expect(undone.failed).toEqual([]);
      expect(undone.skipped).toEqual([]);
      expect(undone.correlationId).toMatch(/^restore-agent-run-/);
      expect(undone.restored.map((item) => [item.path, item.restored])).toEqual([
        ["notes/budget.md", "text"],
        ["notes/checklist.md", "deleted"],
        ["notes/plan.md", "text"],
      ]);

      expect(await readDisk(root, "notes/plan.md")).toBe("Initial plan\n");
      expect(await readDisk(root, "notes/budget.md")).toBe("Initial budget\n");
      expect(existsSync(join(root, "notes/checklist.md"))).toBe(false);

      const history = await engine.listMoments({ limit: 10 });
      const restoreMoments = history.moments.filter(
        (moment) => moment.metadata.correlationId === undone.correlationId,
      );
      expect(restoreMoments).toHaveLength(3);
      expect(restoreMoments.every((moment) => moment.metadata.origin === "restore")).toBe(true);

      const secondPlan = await engine.planUndoAgentRun("run-1");
      expect(secondPlan.restorable).toEqual([]);
      expect(secondPlan.skipped.map((item) => [item.path, item.reason])).toEqual([
        ["notes/budget.md", "unchanged"],
        ["notes/checklist.md", "unchanged"],
        ["notes/plan.md", "unchanged"],
      ]);
      expect(secondPlan.skipped.every((item) => item.detail.includes("Already undone"))).toBe(true);
    } finally {
      await engine.stop();
    }
  });

  it("skips files with later edits, interleaved edits, disk edits, reviewPaths, retained drafts, and otherWindow", async () => {
    const root = await createTestScratch("dohc-agent-run-undo-skips-");
    const loopback = new VersionedLoopbackEngine();
    const retainedDraftPaths = new Set(["notes/retained.md"]);
    const engine = createCapture(root, loopback, {
      hasRetainedLiveDraft: async (path) => retainedDraftPaths.has(path),
    });
    try {
      await writeDisk(root, "notes/safe.md", "Safe before\n");
      await writeDisk(root, "notes/later.md", "Later before\n");
      await writeDisk(root, "notes/interleaved.md", "Interleaved before\n");
      await writeDisk(root, "notes/disk.md", "Disk before\n");
      await writeDisk(root, "notes/review.md", "Review before\n");
      await writeDisk(root, "notes/retained.md", "Retained before\n");
      await writeDisk(root, "notes/reverted.md", "Same\n");
      await engine.flush();

      const run = agentAuthor("run-skips");
      await engine.writeAuthoredFile(join(root, "notes/safe.md"), "Safe agent\n", run);
      await engine.writeAuthoredFile(join(root, "notes/later.md"), "Later agent\n", run);
      await engine.writeAuthoredFile(join(root, "notes/interleaved.md"), "Agent 1\n", run);
      await engine.writeAuthoredFile(
        join(root, "notes/interleaved.md"),
        "Human middle\n",
        RESTORER,
      );
      await engine.writeAuthoredFile(join(root, "notes/interleaved.md"), "Agent 2\n", run);
      await engine.writeAuthoredFile(join(root, "notes/disk.md"), "Disk agent\n", run);
      await engine.writeAuthoredFile(join(root, "notes/review.md"), "Review agent\n", run);
      await engine.writeAuthoredFile(join(root, "notes/retained.md"), "Retained agent\n", run);
      await engine.writeAuthoredFile(join(root, "notes/reverted.md"), "Temp\n", run);
      await engine.writeAuthoredFile(join(root, "notes/reverted.md"), "Same\n", run);

      await engine.writeAuthoredFile(join(root, "notes/later.md"), "Human after\n", RESTORER);
      await writeDisk(root, "notes/disk.md", "Unrecorded disk change\n");

      const otherWindowPlan = await engine.planUndoAgentRun("run-skips", {
        hasOtherWindow: () => true,
      });
      expect(otherWindowPlan.restorable).toEqual([]);
      expect(otherWindowPlan.skipped.find((item) => item.path === "notes/safe.md")?.reason).toBe(
        "other-window",
      );

      const plan = await engine.planUndoAgentRun("run-skips", {
        reviewPaths: ["notes/review.md"],
      });
      expect(plan.restorable.map((item) => item.path)).toEqual(["notes/safe.md"]);
      expect(plan.skipped.map((item) => [item.path, item.reason])).toEqual([
        ["notes/disk.md", "later-edits"],
        ["notes/interleaved.md", "later-edits"],
        ["notes/later.md", "later-edits"],
        ["notes/retained.md", "local-changes"],
        ["notes/reverted.md", "unchanged"],
        ["notes/review.md", "local-changes"],
      ]);

      const undone = await engine.undoAgentRun("run-skips", RESTORER, {
        expectedPlanToken: plan.planToken,
        reviewPaths: ["notes/review.md"],
      });
      expect(undone.restored.map((item) => item.path)).toEqual(["notes/safe.md"]);
      expect(await readDisk(root, "notes/safe.md")).toBe("Safe before\n");
      expect(await readDisk(root, "notes/later.md")).toBe("Human after\n");
      expect(await readDisk(root, "notes/interleaved.md")).toBe("Agent 2\n");
      expect(await readDisk(root, "notes/disk.md")).toBe("Unrecorded disk change\n");
      expect(await readDisk(root, "notes/review.md")).toBe("Review agent\n");
      expect(await readDisk(root, "notes/retained.md")).toBe("Retained agent\n");
    } finally {
      await engine.stop();
    }
  });

  it("skips only drawings by their path, not other files that hold a drawing's JSON", async () => {
    const root = await createTestScratch("dohc-agent-run-undo-drawing-");
    const loopback = new VersionedLoopbackEngine();
    const engine = createCapture(root, loopback);
    try {
      await engine.flush();
      const run = agentAuthor("run-drawing");
      const scene = '{"type":"excalidraw","version":2,"elements":[]}';
      await engine.writeAuthoredFile(join(root, "notes/sketch.excalidraw"), scene, run);
      await engine.writeAuthoredFile(join(root, "notes/export.json"), scene, run);

      const plan = await engine.planUndoAgentRun("run-drawing");
      expect(plan.skipped.map((item) => [item.path, item.reason])).toEqual([
        ["notes/sketch.excalidraw", "drawing"],
      ]);
      expect(plan.restorable.map((item) => [item.path, item.action])).toEqual([
        ["notes/export.json", "delete"],
      ]);
    } finally {
      await engine.stop();
    }
  });

  it("deletes a drawing's added pictures only when the drawing is undone too", async () => {
    const root = await createTestScratch("dohc-agent-run-undo-pictures-");
    const loopback = new VersionedLoopbackEngine();
    const engine = createCapture(root, loopback);
    try {
      const scene = (name: string) =>
        JSON.stringify({ type: "excalidraw", version: 2, elements: [], source: name });
      await writeDisk(root, "edited.excalidraw", scene("before"));
      await writeDisk(root, "later.excalidraw", scene("before"));
      await engine.flush();
      const run = agentAuthor("run-pictures");
      const pictures = new Map<string, string>();
      for (const path of ["edited.excalidraw", "later.excalidraw", "new.excalidraw"]) {
        await engine.writeAuthoredFile(join(root, path), scene("agent"), run);
        const drawing = (await engine.listMoments({ limit: 50 })).moments.find(
          (moment) => moment.path === path,
        );
        const folder = drawingPictureFolder("agent-run-undo-test", "main", drawing!.objectId!);
        // The mock engine records an authored image twice, so text stands in for the picture.
        pictures.set(path, `${folder}/picture.txt`);
        await engine.writeAuthoredFile(join(root, pictures.get(path)!), `Picture in ${path}`, run);
      }
      await writeDisk(root, "later.excalidraw", scene("person"));
      await engine.flush();

      const plan = await engine.planUndoAgentRun("run-pictures");
      expect(Object.fromEntries(plan.restorable.map((item) => [item.path, item.action]))).toEqual({
        "edited.excalidraw": "restore",
        [pictures.get("edited.excalidraw")!]: "delete",
      });
      expect(Object.fromEntries(plan.skipped.map((item) => [item.path, item.reason]))).toEqual({
        "later.excalidraw": "later-edits",
        [pictures.get("later.excalidraw")!]: "drawing",
        "new.excalidraw": "drawing",
        [pictures.get("new.excalidraw")!]: "drawing",
      });
    } finally {
      await engine.stop();
    }
  });

  it("refuses a stale planToken without touching any files", async () => {
    const root = await createTestScratch("dohc-agent-run-undo-token-");
    const loopback = new VersionedLoopbackEngine();
    const engine = createCapture(root, loopback);
    try {
      await writeDisk(root, "notes/a.md", "A before\n");
      await engine.flush();
      const run = agentAuthor("run-token");
      await engine.writeAuthoredFile(join(root, "notes/a.md"), "A agent\n", run);

      const plan = await engine.planUndoAgentRun("run-token");
      expect(plan.restorable.map((item) => item.path)).toEqual(["notes/a.md"]);

      await engine.writeAuthoredFile(join(root, "notes/b.md"), "B late\n", run);

      const stale = await engine.undoAgentRun("run-token", RESTORER, {
        expectedPlanToken: plan.planToken,
      });
      expect(stale.restored).toEqual([]);
      expect(stale.skipped.map((item) => [item.path, item.reason])).toEqual([
        ["notes/a.md", "not-in-plan"],
        ["notes/b.md", "not-in-plan"],
      ]);
      expect(await readDisk(root, "notes/a.md")).toBe("A agent\n");
      expect(await readDisk(root, "notes/b.md")).toBe("B late\n");
    } finally {
      await engine.stop();
    }
  });

  it("rechecks hasOtherWindow before each file write and stops if another window opens mid-undo", async () => {
    const root = await createTestScratch("dohc-agent-run-undo-window-race-");
    const loopback = new VersionedLoopbackEngine();
    const engine = createCapture(root, loopback);
    try {
      await writeDisk(root, "notes/a.md", "A before\n");
      await writeDisk(root, "notes/b.md", "B before\n");
      await engine.flush();

      const run = agentAuthor("run-window");
      await engine.writeAuthoredFile(join(root, "notes/a.md"), "A agent\n", run);
      await engine.writeAuthoredFile(join(root, "notes/b.md"), "B agent\n", run);

      const plan = await engine.planUndoAgentRun("run-window", {
        hasOtherWindow: () => false,
      });
      expect(plan.restorable.map((item) => item.path)).toEqual(["notes/a.md", "notes/b.md"]);

      let windowOpened = false;
      const send = loopback.sendRequest.bind(loopback);
      vi.spyOn(loopback, "sendRequest").mockImplementation(async (request) => {
        const result = await send(request);
        if (
          request.method === VERSIONED_METHOD.textWrite &&
          (request.params as { path?: string }).path === "notes/a.md"
        ) {
          windowOpened = true;
        }
        return result;
      });

      const undone = await engine.undoAgentRun("run-window", RESTORER, {
        expectedPlanToken: plan.planToken,
        hasOtherWindow: () => windowOpened,
      });
      expect(undone.restored.map((item) => item.path)).toEqual(["notes/a.md"]);
      expect(undone.failed).toEqual([]);
      expect(undone.skipped).toEqual([
        expect.objectContaining({ path: "notes/b.md", reason: "other-window" }),
      ]);
      expect(await readDisk(root, "notes/a.md")).toBe("A before\n");
      expect(await readDisk(root, "notes/b.md")).toBe("B agent\n");
    } finally {
      await engine.stop();
    }
  });

  it("recovers a restore that committed before disk publication failed, preserving request identity on retry", async () => {
    const root = await createTestScratch("dohc-agent-run-undo-publish-retry-");
    const loopback = new VersionedLoopbackEngine();
    const engine = createCapture(root, loopback);
    try {
      await writeDisk(root, "notes/a.md", "A before\n");
      await writeDisk(root, "notes/b.md", "B before\n");
      await engine.flush();

      const run = agentAuthor("run-publish");
      await engine.writeAuthoredFile(join(root, "notes/a.md"), "A agent\n", run);
      await engine.writeAuthoredFile(join(root, "notes/b.md"), "B agent\n", run);

      const plan1 = await engine.planUndoAgentRun("run-publish");
      expect(plan1.restorable.map((item) => item.path)).toEqual(["notes/a.md", "notes/b.md"]);

      const send = loopback.sendRequest.bind(loopback);
      let failFirstPublish = true;
      let publicationLanded = false;
      const seenRestoreRequestIds: string[] = [];
      let committedRestoreMomentId: string | null = null;
      let committedRestoreResponse: Awaited<ReturnType<typeof send>> | null = null;
      const seenLocalFileWritesAfterCommit: string[] = [];
      const spy = vi.spyOn(loopback, "sendRequest").mockImplementation(async (request) => {
        if (
          committedRestoreMomentId !== null &&
          !publicationLanded &&
          request.method === VERSIONED_METHOD.textWrite &&
          (request.params as { path?: string; origin?: string }).path === "notes/a.md" &&
          (request.params as { origin?: string }).origin === "local-file"
        ) {
          seenLocalFileWritesAfterCommit.push(
            (request.params as { summary?: string }).summary ?? "",
          );
          return {
            id: request.id,
            result: {
              ...(committedRestoreResponse?.result as Record<string, unknown>),
              deduped: true,
              materialized: false,
            },
          };
        }
        if (
          request.method === VERSIONED_METHOD.textWrite &&
          (request.params as { path?: string; origin?: string }).path === "notes/a.md" &&
          (request.params as { origin?: string }).origin === "restore"
        ) {
          seenRestoreRequestIds.push(request.idempotencyKey ?? "");
          const response = await send(request);
          if (failFirstPublish) {
            failFirstPublish = false;
            committedRestoreResponse = response;
            const body = response.result as Record<string, unknown>;
            const moment = body.moment as { momentId: string };
            committedRestoreMomentId = moment.momentId;
            return {
              ...response,
              result: { ...body, materialized: false, materializeOutcome: "error" },
            };
          }
          publicationLanded = true;
          return response;
        }
        if (
          request.method === VERSIONED_METHOD.publicationApplied &&
          committedRestoreMomentId !== null &&
          (request.params as { momentId?: string }).momentId === committedRestoreMomentId
        ) {
          return { id: request.id, result: publicationLanded };
        }
        return send(request);
      });

      const attempt1 = await engine.undoAgentRun("run-publish", RESTORER, {
        expectedPlanToken: plan1.planToken,
      });
      expect(attempt1.restored.map((item) => item.path)).toEqual(["notes/b.md"]);
      expect(attempt1.failed.map((item) => item.path)).toEqual(["notes/a.md"]);
      expect(await readDisk(root, "notes/a.md")).toBe("A agent\n");
      expect(await readDisk(root, "notes/b.md")).toBe("B before\n");

      const plan2 = await engine.planUndoAgentRun("run-publish");
      expect(plan2.restorable.map((item) => item.path)).toEqual(["notes/a.md"]);
      expect(plan2.skipped).toEqual([
        expect.objectContaining({
          path: "notes/b.md",
          reason: "unchanged",
          detail: "Already undone by an earlier attempt.",
        }),
      ]);

      const attempt2 = await engine.undoAgentRun("run-publish", RESTORER, {
        expectedPlanToken: plan2.planToken,
      });
      expect(attempt2.failed).toEqual([]);
      expect(attempt2.restored.map((item) => item.path)).toEqual(["notes/a.md"]);
      expect(await readDisk(root, "notes/a.md")).toBe("A before\n");
      expect(seenRestoreRequestIds).toHaveLength(2);
      expect(seenRestoreRequestIds[0]).toBeTruthy();
      expect(seenRestoreRequestIds[1]).toBe(seenRestoreRequestIds[0]);
      expect(seenLocalFileWritesAfterCommit).not.toContain("Saved latest edits");

      const plan3 = await engine.planUndoAgentRun("run-publish");
      expect(plan3.restorable).toEqual([]);
      expect(plan3.skipped.map((item) => [item.path, item.reason])).toEqual([
        ["notes/a.md", "unchanged"],
        ["notes/b.md", "unchanged"],
      ]);
      spy.mockRestore();
    } finally {
      await engine.stop();
    }
  });

  it.each([
    [
      "another program now has the file open",
      "OVERLOADED",
      "file-locked",
      RESTORE_REFUSAL_WORDS["file-locked"],
    ],
    [
      "the disk is full",
      "INTERNAL",
      "disk-full",
      "The disk is full. Free up space, then try again.",
    ],
  ] as const)(
    "says why a retried undo could not write a file: %s",
    async (_case, code, refusal, words) => {
      const root = await createTestScratch("dohc-agent-run-undo-replay-refused-");
      const loopback = new VersionedLoopbackEngine();
      const engine = createCapture(root, loopback);
      try {
        await writeDisk(root, "notes/a.md", "A before\n");
        await engine.flush();
        await engine.writeAuthoredFile(
          join(root, "notes/a.md"),
          "A agent\n",
          agentAuthor("run-locked"),
        );

        const send = loopback.sendRequest.bind(loopback);
        let committed: JsonObject | null = null;
        const restoreRequestIds: string[] = [];
        const spy = vi.spyOn(loopback, "sendRequest").mockImplementation(async (request) => {
          const params = request.params as { path?: string; origin?: string; momentId?: string };
          if (request.method === VERSIONED_METHOD.textWrite && params.path === "notes/a.md") {
            // Until the restore lands, the engine answers capture's save of the disk text with it.
            if (committed && params.origin === "local-file")
              return {
                id: request.id,
                result: { ...committed, deduped: true, materialized: false },
              };
            if (params.origin === "restore") {
              restoreRequestIds.push(request.idempotencyKey ?? "");
              // The engine refuses the retry's resend.
              if (committed)
                throw new DaemonRefusalError({ code, message: refusal, retry: "no" }, null);
              // The first attempt commits the restore, then cannot write it to disk.
              const response = await send(request);
              committed = response.result as JsonObject;
              return {
                ...response,
                result: { ...committed, materialized: false, materializeOutcome: "error" },
              };
            }
          }
          if (
            request.method === VERSIONED_METHOD.publicationApplied &&
            committed &&
            params.momentId === (committed.moment as { momentId: string }).momentId
          )
            return { id: request.id, result: false };
          return send(request);
        });

        const plan1 = await engine.planUndoAgentRun("run-locked");
        const attempt1 = await engine.undoAgentRun("run-locked", RESTORER, {
          expectedPlanToken: plan1.planToken,
        });
        expect(attempt1.failed).toEqual([
          { path: "notes/a.md", detail: "dohc could not publish notes/a.md. Retry the write." },
        ]);

        const plan2 = await engine.planUndoAgentRun("run-locked");
        expect(plan2.restorable.map((item) => item.path)).toEqual(["notes/a.md"]);
        const attempt2 = await engine.undoAgentRun("run-locked", RESTORER, {
          expectedPlanToken: plan2.planToken,
        });
        expect(restoreRequestIds).toHaveLength(2);
        expect(restoreRequestIds[1]).toBe(restoreRequestIds[0]);
        // The replay says what is wrong and how to recover, not the engine's code.
        expect(attempt2.failed).toEqual([{ path: "notes/a.md", detail: words }]);
        expect(await readDisk(root, "notes/a.md")).toBe("A agent\n");
        spy.mockRestore();
      } finally {
        await engine.stop();
      }
    },
  );

  it("puts back app responses the agent run removed from their Collection", async () => {
    const root = await createTestScratch("dohc-agent-run-undo-responses-");
    const loopback = new VersionedLoopbackEngine();
    const guest = { kind: "public", principalId: "public-guest", grantId: "grant-1" } as const;
    const responsePath = "trip/responses/accepted_a.md";
    const response = "---\nname: Guest\n---\nCounting me in.\n";
    const notePath = "trip/responses/note.md";
    // A link holder's response arrives by sync, authored by the link holder.
    // The loopback records no public author, so the moment read adds it.
    let guestMomentId: string | undefined;
    const send = loopback.sendRequest.bind(loopback);
    vi.spyOn(loopback, "sendRequest").mockImplementation(async (request) => {
      const answered = await send(request);
      if (
        request.method === VERSIONED_METHOD.momentsGet &&
        (request.params as { momentId?: string }).momentId === guestMomentId &&
        "result" in answered
      ) {
        return { ...answered, result: { ...(answered.result as JsonObject), authors: [guest] } };
      }
      return answered;
    });
    const engine = createCapture(root, loopback);
    try {
      await writeDisk(root, "trip/responses/collection.yaml", "fields:\n  name: text\n");
      await writeDisk(root, responsePath, response);
      await writeDisk(root, notePath, "---\nname: Owner\n---\n");
      await engine.flush();
      const created = (await engine.listMoments({ limit: 10 })).moments.find(
        (moment) => moment.path === responsePath,
      )!;
      guestMomentId = created.id;

      const removal = {
        acceptanceId: "accepted_a",
        objectId: created.objectId!,
        momentId: created.id,
        path: responsePath,
        collectionPath: "trip/responses",
        versionId: "main",
        publicPrincipalId: guest.principalId,
        grantId: guest.grantId,
        requestId: `${APP_RESPONSE_REMOVAL}a`,
      };
      const removed = await engine.undoAcceptedAppResponse(removal, agentAuthor("run-responses"));
      expect(removed.status).toBe("deleted");
      expect(existsSync(join(root, responsePath))).toBe(false);
      // The run's other Collection edits stay with the Collection.
      await engine.writeAuthoredFile(
        join(root, notePath),
        "---\nname: Rover\n---\n",
        agentAuthor("run-responses"),
      );

      const plan = await engine.planUndoAgentRun("run-responses");
      expect(plan.skipped).toEqual([
        expect.objectContaining({ path: notePath, reason: "collection" }),
      ]);
      expect(plan.restorable.map((item) => [item.path, item.action])).toEqual([
        [responsePath, "restore"],
      ]);

      const undone = await engine.undoAgentRun("run-responses", RESTORER, {
        expectedPlanToken: plan.planToken,
      });
      expect(undone.failed).toEqual([]);
      expect(undone.restored.map((item) => item.path)).toEqual([responsePath]);
      expect(await readDisk(root, responsePath)).toBe(response);

      // History keeps both steps: the agent's removal, then the restore.
      const history = (await engine.listMoments({ limit: 10 })).moments.filter(
        (moment) => moment.path === responsePath,
      );
      expect(
        history.slice(0, 2).map((moment) => [moment.operation, moment.metadata.origin]),
      ).toEqual([
        ["write", "restore"],
        ["delete", "api"],
      ]);
      expect(history[1]!.authors).toEqual([
        expect.objectContaining({ kind: "agent", agentRunId: "run-responses" }),
      ]);
      // A retried removal leaves the put-back response alone.
      const retried = await engine.undoAcceptedAppResponse(removal, agentAuthor("run-responses"));
      expect(retried.status).toBe("deleted");
      expect(await readDisk(root, responsePath)).toBe(response);

      // Undo restore removes the response again.
      const batch = undone.correlationId!;
      const reversePlan = await engine.planUndoAgentRun(batch, {
        kind: "restore-batch",
      });
      expect(reversePlan.skipped).toEqual([]);
      expect(reversePlan.restorable.map((item) => [item.path, item.action])).toEqual([
        [responsePath, "delete"],
      ]);
      const reversed = await engine.undoAgentRun(batch, RESTORER, {
        kind: "restore-batch",
        expectedPlanToken: reversePlan.planToken,
      });
      expect(reversed.failed).toEqual([]);
      expect(existsSync(join(root, responsePath))).toBe(false);

      // Undoing that puts it back once more.
      const again = reversed.correlationId!;
      const againPlan = await engine.planUndoAgentRun(again, { kind: "restore-batch" });
      expect(againPlan.skipped).toEqual([]);
      const restoredAgain = await engine.undoAgentRun(again, RESTORER, {
        kind: "restore-batch",
        expectedPlanToken: againPlan.planToken,
      });
      expect(restoredAgain.restored.map((item) => item.path)).toEqual([responsePath]);
      expect(await readDisk(root, responsePath)).toBe(response);
    } finally {
      await engine.stop();
    }
  });

  it("skips secret-floor paths as protected and files.toml exclusions as untracked without restoring them on disk", async () => {
    const root = await createTestScratch("dohc-agent-run-undo-secret-");
    const loopback = new VersionedLoopbackEngine();
    const engine = createCapture(root, loopback);
    try {
      await writeDisk(root, "notes/safe.md", "Safe before\n");
      await writeDisk(root, "notes/excluded.md", "Excluded before\n");
      await writeDisk(root, ".env", "API_KEY=after\n");
      await engine.flush();

      const run = agentAuthor("run-secret");
      await engine.writeAuthoredFile(join(root, "notes/safe.md"), "Safe after\n", run);
      await engine.writeAuthoredFile(join(root, "notes/excluded.md"), "Excluded after\n", run);
      await writeDisk(
        root,
        ".dohc/files.toml",
        '[[rule]]\npath = "notes/excluded.md"\ntracked = false\n',
      );

      const send = loopback.sendRequest.bind(loopback);
      let templateMoment: JsonObject | undefined;
      const secretMomentId = "m-secret-agent";
      const secretObjectId = "obj-secret-env";
      const makeSecretMoment = (): JsonObject => ({
        ...templateMoment!,
        momentId: secretMomentId,
        objectId: secretObjectId,
        path: ".env",
        momentOrder: 999_999,
      });
      const spy = vi.spyOn(loopback, "sendRequest").mockImplementation(async (request) => {
        if (
          request.method === VERSIONED_METHOD.momentsGet &&
          (request.params as { momentId?: string }).momentId === secretMomentId
        ) {
          const safeGet = await send({
            ...request,
            params: { momentId: String(templateMoment!.momentId) },
          });
          const safeMoment = (safeGet as { result: JsonObject }).result;
          return {
            id: request.id,
            result: {
              ...safeMoment,
              momentId: secretMomentId,
              objectId: secretObjectId,
              path: ".env",
              momentOrder: 999_999,
            },
          };
        }
        const response = await send(request);
        if (request.method === VERSIONED_METHOD.momentsList && "result" in response) {
          const result = response.result as {
            moments: JsonObject[];
            nextBeforeMomentOrder: number | null;
          };
          const params = request.params as {
            objectId?: string | null;
            beforeMomentOrder?: number | null;
          };
          if (!templateMoment) {
            templateMoment = result.moments.find((row) => row.path === "notes/safe.md");
          }
          if (params.objectId === secretObjectId && templateMoment) {
            return {
              ...response,
              result: {
                moments: [makeSecretMoment()],
                nextBeforeMomentOrder: null,
                latestMomentOrder: 999_999,
              },
            };
          }
          if (params.objectId == null && params.beforeMomentOrder == null && templateMoment) {
            return {
              ...response,
              result: {
                ...result,
                moments: [makeSecretMoment(), ...result.moments],
              },
            };
          }
        }
        return response;
      });

      const plan = await engine.planUndoAgentRun("run-secret");
      expect(plan.restorable.map((item) => item.path)).toEqual(["notes/safe.md"]);
      expect(plan.skipped).toEqual([
        expect.objectContaining({ path: ".env", reason: "protected" }),
        expect.objectContaining({ path: "notes/excluded.md", reason: "untracked" }),
      ]);

      const undone = await engine.undoAgentRun("run-secret", RESTORER, {
        expectedPlanToken: plan.planToken,
      });
      expect(undone.restored.map((item) => item.path)).toEqual(["notes/safe.md"]);
      expect(undone.skipped).toEqual([
        expect.objectContaining({ path: ".env", reason: "protected" }),
        expect.objectContaining({ path: "notes/excluded.md", reason: "untracked" }),
      ]);
      expect(await readDisk(root, "notes/safe.md")).toBe("Safe before\n");
      expect(await readDisk(root, "notes/excluded.md")).toBe("Excluded after\n");
      expect(await readDisk(root, ".env")).toBe("API_KEY=after\n");
      spy.mockRestore();
    } finally {
      await engine.stop();
    }
  });

  it("puts back a canvas layout the run changed", async () => {
    const root = await createTestScratch("dohc-agent-run-undo-canvas-");
    const loopback = new VersionedLoopbackEngine();
    const engine = createCapture(root, loopback);
    const layout = "canvas-263c3c5b-1111-4222-8333-444455556666/canvas.dohc.json";
    try {
      await writeDisk(root, layout, '{"widgets":[]}\n');
      await engine.flush();

      const run = agentAuthor("run-canvas");
      await engine.writeAuthoredFile(join(root, layout), '{"widgets":["budget"]}\n', run);

      const plan = await engine.planUndoAgentRun("run-canvas");
      expect(plan.restorable.map((item) => [item.path, item.action])).toEqual([
        [layout, "restore"],
      ]);
      expect(plan.skipped).toEqual([]);

      await engine.undoAgentRun("run-canvas", RESTORER, { expectedPlanToken: plan.planToken });
      expect(await readDisk(root, layout)).toBe('{"widgets":[]}\n');
    } finally {
      await engine.stop();
    }
  });

  it("never removes a canvas the run created", async () => {
    const root = await createTestScratch("dohc-agent-run-undo-canvas-");
    const loopback = new VersionedLoopbackEngine();
    const engine = createCapture(root, loopback);
    const layout = "canvas-263c3c5b-1111-4222-8333-444455556666/canvas.dohc.json";
    try {
      await writeDisk(root, "notes/plan.md", "Initial plan\n");
      await engine.flush();

      const run = agentAuthor("run-canvas");
      await engine.writeAuthoredFile(join(root, layout), '{"widgets":[]}\n', run);
      await engine.writeAuthoredFile(join(root, "notes/plan.md"), "Rover plan\n", run);

      const plan = await engine.planUndoAgentRun("run-canvas");
      expect(plan.restorable.map((item) => item.path)).toEqual(["notes/plan.md"]);
      expect(plan.skipped).toEqual([
        {
          path: layout,
          reason: "protected",
          detail: "Canvas layout. Move or remove widgets on the canvas instead.",
        },
      ]);

      const undone = await engine.undoAgentRun("run-canvas", RESTORER, {
        expectedPlanToken: plan.planToken,
      });
      expect(undone.restored.map((item) => item.path)).toEqual(["notes/plan.md"]);
      expect(await readDisk(root, layout)).toBe('{"widgets":[]}\n');
    } finally {
      await engine.stop();
    }
  });
});
