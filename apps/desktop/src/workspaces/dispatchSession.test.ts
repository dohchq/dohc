import { VersionedLoopbackEngine } from "@dohc/workspace-engine-client/testing";
import { expect, it } from "vitest";
import { mockDaemonSessions } from "../testing/liveEngineSessions";
import { DISPATCH_SESSION_MAX_AGE_MS, dispatchSessionFor } from "./dispatchSession";
import { createTestScratch } from "./testTemp";
import { createWorkspaceEngineCapture } from "./workspaceEngineCapture";

it("keeps the session for the same folder until it is old, and replaces it for another or unknown folder", () => {
  const folder = { dev: 1n, ino: 7n };
  const first = dispatchSessionFor(null, folder, 1_000);
  expect(first).toEqual({ folder, openedAtMs: 1_000 });

  const lastMoment = 1_000 + DISPATCH_SESSION_MAX_AGE_MS - 1;
  expect(dispatchSessionFor(first, { ...folder }, lastMoment)).toBe(first);
  expect(dispatchSessionFor(first, folder, lastMoment + 1)).not.toBe(first);
  expect(dispatchSessionFor(first, { dev: 1n, ino: 8n }, 2_000)).not.toBe(first);

  // A missing folder, or a disk without file numbers, reopens on every pass.
  const unknown = dispatchSessionFor(first, null, 2_000);
  expect(unknown).not.toBe(first);
  expect(dispatchSessionFor(unknown, null, 2_001)).not.toBe(unknown);
});

it("opens the engine session once across background passes, where an ordinary stop closes it", async () => {
  const rootPath = await createTestScratch("dohc-dispatch-session-");
  const workspaceId = "dispatch-session";
  const requests: { method: string }[] = [];
  const workspace = { workspaceId, rootPath, attachmentId: Symbol(workspaceId) };
  const rustEngineSessions = mockDaemonSessions({
    rootPath,
    workspaceId,
    loopback: new VersionedLoopbackEngine(),
    requests: requests as never,
  });
  const pass = async (keepSession: boolean) => {
    const capture = createWorkspaceEngineCapture({ ...workspace, rustEngineSessions, keepSession });
    await capture.flush();
    await capture.stop();
  };
  const count = (method: string) => requests.filter((request) => request.method === method).length;

  await pass(true);
  await pass(true);
  expect([count("workspace.open"), count("workspace.close")]).toEqual([1, 0]);

  await pass(false);
  expect([count("workspace.open"), count("workspace.close")]).toEqual([1, 1]);
});
