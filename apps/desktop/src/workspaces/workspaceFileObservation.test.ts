import { afterEach, describe, expect, it, vi } from "vitest";
import {
  observeWorkspaceFiles,
  startWorkspaceFileObservation,
  type WorkspaceObservationCallbacks,
} from "./workspaceFileObservation";
import {
  EngineWorkspaceSessions,
  type FileObservationChanges,
} from "@dohc/workspace-engine-client/daemon";
import type { JsonValue, Request } from "@dohc/workspace-engine-client";
import { closeActivityFirst } from "./workspaceActivity";
import { createSuiteTestScratchSync } from "./testTemp";

const answer = (
  revision: number,
  extra: Partial<FileObservationChanges> = {},
): FileObservationChanges => ({
  cursor: { generation: "first", revision },
  ready: true,
  resync: false,
  facts: [],
  foldersChanged: false,
  ...extra,
});
function fixture(read: Parameters<typeof observeWorkspaceFiles>[0]["read"]) {
  let wake = () => {};
  let capture = () => {};
  const callbacks: WorkspaceObservationCallbacks = {
    facts: vi.fn(),
    foldersChanged: vi.fn(),
    resync: vi.fn(async () => {}),
    captured: vi.fn(),
    pulled: vi.fn(),
    degraded: vi.fn(),
  };
  const onError = vi.fn();
  const handle = observeWorkspaceFiles({
    read,
    callbacks,
    onError,
    subscribe(w, c) {
      wake = w;
      capture = c;
      return vi.fn();
    },
  });
  return { handle, callbacks, onError, wake: () => wake(), capture: () => capture() };
}
afterEach(() => vi.useRealTimers());

describe("workspace file observation", () => {
  it("reports a failed drain and never advances its cursor on that failure", async () => {
    const read = vi
      .fn()
      .mockResolvedValueOnce(answer(1))
      .mockRejectedValue(new Error("drain unavailable"));
    const f = fixture(read);
    await f.handle.ready;
    await expect(f.handle.stop()).rejects.toThrow("drain unavailable");
    expect(read.mock.calls[1]).toEqual([{ generation: "first", revision: 1 }, true]);
    expect(f.onError).toHaveBeenCalledOnce();
  });

  it("drains the file feed through the engine session before the stores close it", async () => {
    const workspace = {
      workspaceId: "forget",
      rootPath: createSuiteTestScratchSync("dohc-file-feed-"),
      attachmentId: Symbol(),
      kind: "personal" as const,
      mode: "local-first" as const,
    };
    const methods: string[] = [];
    const client = {
      close: () => undefined,
      async sendRequest(request: Request) {
        methods.push(request.method);
        const result: JsonValue =
          request.method === "workspace.open"
            ? { workspace: `handle-${methods.length}` }
            : request.method === "workspace.close"
              ? { closed: true }
              : {
                  cursor: { generation: "first", revision: 1 },
                  ready: true,
                  resync: false,
                  facts: [],
                  foldersChanged: false,
                };
        return { id: request.id, result };
      },
    };
    const sessions = new EngineWorkspaceSessions({ currentClient: () => client });
    const daemon = { onEvent: () => () => {}, onClientChanged: () => () => {} };
    const handle = startWorkspaceFileObservation(workspace, sessions, daemon, {
      facts: vi.fn(),
      foldersChanged: vi.fn(),
      resync: vi.fn(async () => {}),
      captured: vi.fn(),
      pulled: vi.fn(),
      degraded: vi.fn(),
    });
    await handle.ready;
    // The linked chat store and the agent dispatch store each close the session.
    await closeActivityFirst(
      () => handle.stop(),
      () => [sessions.closeWorkspace(workspace), sessions.closeWorkspace(workspace)],
    );
    expect(methods).toEqual([
      "workspace.open",
      "files.changesSince",
      "files.drain",
      "workspace.close",
    ]);
    await sessions.closeAll();
  });
});
