import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { DaemonRefusalError, WORKSPACE_METHOD } from "@dohc/workspace-engine-client";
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
});
