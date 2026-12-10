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
  const trace: string[] = [];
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
      trace.push("trust");
      if (!event.trusted) throw new Error("Untrusted renderer.");
    },
    withWorkspaceOperation: async (_event, workspaceId, inactiveMessage, work) => {
      trace.push(`workspace:${workspaceId}`);
      if (workspaceId !== workspace.workspaceId) throw new Error(inactiveMessage);
      return work({ workspace, signal: controller.signal });
    },
    assertWritableWorkspace: (candidate) => {
      trace.push("writable");
      if (!candidate.writable) throw new Error("Workspace is read-only.");
    },
    read,
    readPage,
    edit,
    now: () => 1_700_000_000_000,
    createId: () => "op_ipc_1",
  };
  registerWorkspaceDatabaseIpcHandlers(dependencies);
  return {
    handlers,
    trace,
    workspace,
    controller,
    read,
    readPage,
    edit,
    invoke: (channel: string, payload: unknown, trusted = true) =>
      handlers.get(channel)!({ trusted }, payload),
  };
}

describe("workspace database IPC", () => {
  it("checks writability and stamps edit metadata before dispatch", async () => {
    const test = harness();
    const edit = {
      table: "items",
      op: "update" as const,
      pkColumn: "id",
      rowId: "1",
      payload: { value: "next" },
    };

    await expect(
      test.invoke(CHANNELS.applyDatabaseEdit, {
        workspaceId: "workspace-1",
        relativePath: "data.sqlite",
        edit,
      }),
    ).resolves.toMatchObject({ version: 1 });

    expect(test.trace).toEqual(["trust", "workspace:workspace-1", "writable"]);
    expect(test.edit).toHaveBeenCalledWith(
      { workspace: test.workspace, signal: test.controller.signal },
      {
        relativePath: "data.sqlite",
        edit,
        nowMs: 1_700_000_000_000,
        operationId: "op_ipc_1",
      },
    );
  });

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
          op: "delete",
          pkColumn: "id",
          rowId: "1",
        },
      }),
    ).rejects.toThrow(/read-only/i);
    expect(readOnly.edit).not.toHaveBeenCalled();
  });

  it("validates worker results at the privileged boundary", async () => {
    const snapshot = harness();
    snapshot.read.mockResolvedValueOnce({ path: 42, tables: [] });
    await expect(
      snapshot.invoke(CHANNELS.readWorkspaceDatabase, {
        workspaceId: "workspace-1",
        relativePath: "data.sqlite",
      }),
    ).rejects.toThrow();

    const page = harness();
    page.readPage.mockResolvedValueOnce({ path: "data.sqlite", rows: [] });
    await expect(
      page.invoke(CHANNELS.readWorkspaceDatabasePage, {
        workspaceId: "workspace-1",
        relativePath: "data.sqlite",
        table: "items",
        offset: 0,
      }),
    ).rejects.toThrow();

    const edit = harness();
    edit.edit.mockResolvedValueOnce({ path: "data.sqlite", version: 0 });
    await expect(
      edit.invoke(CHANNELS.applyDatabaseEdit, {
        workspaceId: "workspace-1",
        relativePath: "data.sqlite",
        edit: {
          table: "items",
          op: "delete",
          pkColumn: "id",
          rowId: "1",
        },
      }),
    ).rejects.toThrow();
  });
});
