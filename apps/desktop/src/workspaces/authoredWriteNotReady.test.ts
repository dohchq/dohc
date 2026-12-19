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
import { mockDaemonSessions } from "../testing/liveEngineSessions";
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
});
