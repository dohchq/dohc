import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  DaemonRefusalError,
  VERSIONED_METHOD,
  WORKSPACE_METHOD,
} from "@dohc/workspace-engine-client";
import { EngineDaemonUnavailableError } from "@dohc/workspace-engine-client/daemon";
import { VersionedLoopbackEngine } from "@dohc/workspace-engine-client/testing";
import { mockDaemonSessions, mockLiveSessions } from "../testing/liveEngineSessions";
import { CaptureNotReadyError, createWorkspaceEngineCapture } from "./workspaceEngineCapture";
import { createTestScratch } from "./testTemp";

const PERSON = { kind: "human", humanId: "local-person" } as const;

describe("writeAuthoredFile while capture is still taking in files", () => {
  it("refuses with CaptureNotReadyError before writing when asked to, and as before otherwise", async () => {
    const root = await createTestScratch("dohc-authored-write-not-ready-");
    const workspaceId = "authored-write-not-ready";
    let updating = false;
    const capture = createWorkspaceEngineCapture({
      workspaceId,
      rootPath: root,
      attachmentId: Symbol(workspaceId),
      rustEngineSessions: mockDaemonSessions({
        rootPath: root,
        workspaceId,
        loopback: new VersionedLoopbackEngine(),
        beforeRequest: (request) => {
          if (updating && request.method === WORKSPACE_METHOD.captureFlush)
            throw new DaemonRefusalError(
              {
                code: "OVERLOADED",
                message: "Workspace is still updating. Try again.",
                retry: "afterBackoff",
              },
              undefined,
            );
        },
      }),
    });
    try {
      await writeFile(join(root, "plan.txt"), "first\n");
      await capture.flush();
      updating = true;

      const typed = capture.writeAuthoredFile(join(root, "plan.txt"), "second\n", PERSON, {
        typedNotReady: true,
      });
      await expect(typed).rejects.toBeInstanceOf(CaptureNotReadyError);
      await expect(typed).rejects.toThrow("Workspace is still updating. Try again.");
      const untyped = capture.writeAuthoredFile(join(root, "plan.txt"), "second\n", PERSON);
      await expect(untyped).rejects.toBeInstanceOf(DaemonRefusalError);
      expect(await readFile(join(root, "plan.txt"), "utf8")).toBe("first\n");

      updating = false;
      await capture.writeAuthoredFile(join(root, "plan.txt"), "second\n", PERSON, {
        typedNotReady: true,
      });
      expect(await readFile(join(root, "plan.txt"), "utf8")).toBe("second\n");
    } finally {
      await capture.stop();
    }
  });

  it("refuses with CaptureNotReadyError before sending when History does not hold the text the caller expects on disk", async () => {
    const root = await createTestScratch("dohc-authored-write-behind-disk-");
    const workspaceId = "authored-write-behind-disk";
    // This capture answers settled without reading the disk, so History keeps
    // its text while the file changes outside dohc, as it did for a canvas
    // layout edited while dohc was closed.
    const capture = createWorkspaceEngineCapture({
      workspaceId,
      rootPath: root,
      attachmentId: Symbol(workspaceId),
      rustEngineSessions: mockLiveSessions(new VersionedLoopbackEngine()),
    });
    const plan = join(root, "plan.txt");
    const hash = (text: string) => createHash("sha256").update(text).digest("hex");
    const save = (text: string, expected: string) =>
      capture.writeAuthoredFile(plan, text, PERSON, {
        typedNotReady: true,
        expectedContentHash: hash(expected),
      });
    try {
      await capture.writeAuthoredFile(plan, "first\n", PERSON);
      await writeFile(plan, "edited outside\n");
      const behind = save("second\n", "edited outside\n");
      await expect(behind).rejects.toBeInstanceOf(CaptureNotReadyError);
      await expect(behind).rejects.toThrow("History has not taken in plan.txt");
      expect(await readFile(plan, "utf8")).toBe("edited outside\n");

      // Where History holds what the disk does, the write goes through it.
      await writeFile(plan, "first\n");
      await expect(save("second\n", "first\n")).resolves.toMatchObject({
        materializeOutcome: "applied",
      });
    } finally {
      await capture.stop();
    }
  });

  it("refuses with CaptureNotReadyError before sending when History's engine is down or stopping", async () => {
    const root = await createTestScratch("dohc-authored-write-engine-down-");
    const workspaceId = "authored-write-engine-down";
    let down: "all" | "write" | null = "all";
    const capture = createWorkspaceEngineCapture({
      workspaceId,
      rootPath: root,
      attachmentId: Symbol(workspaceId),
      rustEngineSessions: mockDaemonSessions({
        rootPath: root,
        workspaceId,
        loopback: new VersionedLoopbackEngine(),
        beforeRequest: (request) => {
          if (down === "all" || (down === "write" && request.method === VERSIONED_METHOD.textWrite))
            throw new EngineDaemonUnavailableError("The engine stopped.");
        },
      }),
    });
    const plan = join(root, "plan.txt");
    const typed = () =>
      capture.writeAuthoredFile(plan, "second\n", PERSON, { typedNotReady: true });
    try {
      await writeFile(plan, "first\n");
      // The engine was never reached.
      await expect(typed()).rejects.toBeInstanceOf(CaptureNotReadyError);
      down = null;
      await capture.flush();

      down = "all";
      await expect(typed()).rejects.toBeInstanceOf(CaptureNotReadyError);
      // Once the write is sent the engine may have kept it, so the caller hears why.
      down = "write";
      const sent = typed();
      await expect(sent).rejects.toBeInstanceOf(EngineDaemonUnavailableError);
      await expect(sent).rejects.not.toBeInstanceOf(CaptureNotReadyError);
      down = null;
      capture.beginShutdown();
      await expect(typed()).rejects.toBeInstanceOf(CaptureNotReadyError);
      await capture.stop();
      await expect(typed()).rejects.toBeInstanceOf(CaptureNotReadyError);
      expect(await readFile(plan, "utf8")).toBe("first\n");
    } finally {
      await capture.stop();
    }
  });

  it("imports files on its own while History's engine is down", async () => {
    const root = await createTestScratch("dohc-add-files-engine-down-");
    const workspaceId = "add-files-engine-down";
    const capture = createWorkspaceEngineCapture({
      workspaceId,
      rootPath: root,
      attachmentId: Symbol(workspaceId),
      rustEngineSessions: mockDaemonSessions({
        rootPath: root,
        workspaceId,
        loopback: new VersionedLoopbackEngine(),
        beforeRequest: () => {
          if (down) throw new EngineDaemonUnavailableError("The engine stopped.");
        },
      }),
    });
    let down = true;
    let copies = 0;
    try {
      // An agent run was asked for, so the import tries to hold capture.
      const run = { agentId: "agent", onBehalfOf: "local", agentRunId: "run", depth: 0 };
      void capture.setActiveAgentRun(run).catch(() => undefined);
      const imported = await capture.addFilesAs(
        PERSON,
        async () => {
          copies += 1;
          await writeFile(join(root, "trip.txt"), "Trip notes\n");
          return ["trip.txt"];
        },
        (added) => added,
      );
      expect(imported).toEqual(["trip.txt"]);
      expect(copies).toBe(1);
      expect(await readFile(join(root, "trip.txt"), "utf8")).toBe("Trip notes\n");
    } finally {
      down = false;
      await capture.stop();
    }
  });
});
