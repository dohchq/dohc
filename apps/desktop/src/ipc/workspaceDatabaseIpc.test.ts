import { describe, expect, it, vi } from "vitest";
import { CHANNELS } from "./channels";
import {
  registerWorkspaceDatabaseIpcHandlers,
  type WorkspaceDatabaseIpcDependencies,
} from "./workspaceDatabaseIpc";

interface TestEvent {
  trusted: boolean;
}

interface TestWorkspace {
  workspaceId: string;
  writable: boolean;
}

function harness() {
  const controller = new AbortController();
  const workspace: TestWorkspace = {
    workspaceId: "workspace-1",
    writable: true,
  };
  const handlers = new Map<string, (event: TestEvent, payload: unknown) => Promise<unknown>>();
  const read = vi.fn<() => Promise<unknown>>(async () => ({
    path: "data.sqlite",
    tables: [],
  }));
  const readPage = vi.fn<() => Promise<unknown>>(async () => ({
    path: "data.sqlite",
    table: "items",
    offset: 1_000,
    rows: [],
    nextOffset: null,
  }));
  const edit = vi.fn<() => Promise<unknown>>(async () => ({
    path: "data.sqlite",
    table: "items",
    page: { offset: 0, rows: [], nextOffset: null },
    version: 1,
  }));
  const dependencies: WorkspaceDatabaseIpcDependencies<TestEvent, TestWorkspace> = {
    registerHandler: (channel, handler) => handlers.set(channel, handler),
    assertTrustedSender: (event) => {
      if (!event.trusted) throw new Error("Untrusted renderer.");
    },
    withWorkspaceOperation: async (_event, workspaceId, inactiveMessage, work) => {
      if (workspaceId !== workspace.workspaceId) throw new Error(inactiveMessage);
      return work({ workspace, signal: controller.signal });
    },
    assertWritableWorkspace: (candidate) => {
      if (!candidate.writable) throw new Error("Workspace is read-only.");
    },
    read,
    readPage,
    edit,
  };
  registerWorkspaceDatabaseIpcHandlers(dependencies);
  return {
    workspace,
    read,
    readPage,
    edit,
    invoke: (channel: string, payload: unknown, trusted = true) =>
      handlers.get(channel)!({ trusted }, payload),
  };
}

describe("workspace database IPC", () => {
  it("rejects untrusted, malformed, unauthorized, and read-only requests before work", async () => {
    const untrusted = harness();
    await expect(untrusted.invoke(CHANNELS.readWorkspaceDatabase, null, false)).rejects.toThrow(
      "Untrusted renderer.",
    );
    expect(untrusted.read).not.toHaveBeenCalled();

    const malformed = harness();
    await expect(
      malformed.invoke(CHANNELS.readWorkspaceDatabasePage, {
        workspaceId: "workspace-1",
        relativePath: "data.sqlite",
        table: "items",
        offset: -1,
      }),
    ).rejects.toThrow();
    expect(malformed.readPage).not.toHaveBeenCalled();

    const unauthorized = harness();
    await expect(
      unauthorized.invoke(CHANNELS.readWorkspaceDatabase, {
        workspaceId: "workspace-2",
        relativePath: "data.sqlite",
      }),
    ).rejects.toThrow(/changed workspaces/i);
    expect(unauthorized.read).not.toHaveBeenCalled();

    const readOnly = harness();
    readOnly.workspace.writable = false;
    await expect(
      readOnly.invoke(CHANNELS.applyDatabaseEdit, {
        workspaceId: "workspace-1",
        relativePath: "data.sqlite",
        edit: {
          table: "items",
          op: "update",
          payload: { value: "changed" },
          pkColumn: "id",
          rowId: "1",
        },
      }),
    ).rejects.toThrow(/read-only/i);
    expect(readOnly.edit).not.toHaveBeenCalled();
  });
});
