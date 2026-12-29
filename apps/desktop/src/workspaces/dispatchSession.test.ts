import { mkdir, rename } from "node:fs/promises";
import { join } from "node:path";
import { VersionedLoopbackEngine } from "@dohc/workspace-engine-client/testing";
import { afterEach, expect, it, vi } from "vitest";
import { mockDaemonSessions } from "../testing/liveEngineSessions";
import {
  createDispatchSessions,
  DISPATCH_SESSION_MAX_AGE_MS,
  MAX_KEPT_DISPATCH_SESSIONS,
} from "./dispatchSession";
import { createTestScratch } from "./testTemp";
import { createWorkspaceEngineCapture } from "./workspaceEngineCapture";

afterEach(() => void vi.restoreAllMocks());

it("reuses one engine session across passes, and opens another when it can no longer be trusted", async () => {
  const rootPath = join(await createTestScratch("dohc-dispatch-session-"), "home");
  await mkdir(rootPath);
  const workspaceId = "dispatch-session";
  const requests: { method: string }[] = [];
  const workspace = { workspaceId, rootPath, attachmentId: Symbol(workspaceId) };
  const rustEngineSessions = mockDaemonSessions({
    rootPath,
    workspaceId,
    loopback: new VersionedLoopbackEngine(),
    requests: requests as never,
  });
  const sessions = createDispatchSessions((closed) => rustEngineSessions.closeWorkspace(closed));
  let signedIn = true;
  const pass = async () => {
    const capture = createWorkspaceEngineCapture({
      ...workspace,
      rustEngineSessions,
      keepSession: true,
    });
    await capture.flush();
    await capture.stop();
    return sessions.endPass(workspace, () => signedIn);
  };
  const opens = () => requests.filter(({ method }) => method === "workspace.open").length;

  expect([await pass(), await pass(), await pass()]).toEqual([false, true, true]);
  expect(opens()).toBe(2);

  // Opening the workspace by hand reads its folder again.
  await sessions.close(workspace.attachmentId);
  expect(rustEngineSessions.currentBinding(workspace)).toBeNull();
  expect([await pass(), await pass()]).toEqual([false, true]);

  // Another folder now sits at the path.
  await rename(rootPath, `${rootPath}-moved`);
  await mkdir(rootPath);
  expect([await pass(), await pass()]).toEqual([false, true]);

  const now = performance.now() + DISPATCH_SESSION_MAX_AGE_MS;
  const clock = vi.spyOn(performance, "now").mockReturnValue(now);
  expect(await pass()).toBe(false);
  clock.mockRestore();

  // The account changed while a pass ran, so neither that pass nor the next trusts the session.
  expect(await pass()).toBe(true);
  signedIn = false;
  expect(await pass()).toBe(false);
  expect(rustEngineSessions.currentBinding(workspace)).toBeNull();
  signedIn = true;
  expect(await pass()).toBe(false);
});

it("keeps a limited number of sessions, and asks again after a close that failed", async () => {
  const rootPath = await createTestScratch("dohc-dispatch-session-");
  let failing = false;
  const sessions = createDispatchSessions(async () => {
    if (failing) throw new Error("close failed");
  });
  const homes = Array.from({ length: MAX_KEPT_DISPATCH_SESSIONS + 1 }, (_, index) => ({
    workspaceId: `home-${index}`,
    rootPath,
    attachmentId: Symbol(`home-${index}`),
  }));
  const endAll = async () => {
    const kept: boolean[] = [];
    for (const home of homes) kept.push(await sessions.endPass(home, () => true));
    return kept.filter(Boolean).length;
  };
  expect([await endAll(), await endAll()]).toEqual([0, MAX_KEPT_DISPATCH_SESSIONS]);

  sessions.expireAll();
  failing = true;
  await expect(sessions.endPass(homes[0]!, () => true)).rejects.toThrow("close failed");
  failing = false;
  expect(await sessions.endPass(homes[0]!, () => true)).toBe(false);
});
