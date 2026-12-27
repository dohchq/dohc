import { markdownToYDoc } from "@dohc/ydoc-projection";
import { act } from "@testing-library/react";
import { vi } from "vitest";
import * as Y from "yjs";
import type { DohcDesktopBridge, OpenEngineYDocSessionResult } from "../ipc/bridgeContract";
import { deferred, type Deferred } from "../testing/deferred";
import { DEFAULT_WORKSPACE_SETTINGS } from "../workspaces/workspaceSettings";
import { TEST_CONTENT_HASH } from "./FileInspector.draft-fixture";

export function inspectorBridge(
  text: string,
  { contentHash = TEST_CONTENT_HASH, writtenHash = TEST_CONTENT_HASH } = {},
) {
  return {
    onWorkspaceActivity: vi.fn(() => () => undefined),
    readWorkspaceText: vi.fn<DohcDesktopBridge["readWorkspaceText"]>(async () => ({
      text,
      truncated: false,
      contentHash,
    })),
    writeWorkspaceText: vi.fn<DohcDesktopBridge["writeWorkspaceText"]>(async () => ({
      status: "written",
      contentHash: writtenHash,
    })),
    listWorkspaceFiles: vi.fn(async () => ({
      files: [{ path: "a.md", kind: "file" }],
      folders: [],
    })),
    readWorkspaceDatabase: vi.fn(async () => ({ tables: [] })),
    getWorkspaceSettings: vi.fn(async () => ({
      settings: DEFAULT_WORKSPACE_SETTINGS,
      source: "default" as const,
    })),
    applyEngineYDocUpdate: vi.fn<DohcDesktopBridge["applyEngineYDocUpdate"]>(async () => ({
      accepted: true,
    })),
    closeEngineYDocSession: vi.fn(async () => undefined),
    onEngineYDocRemoteUpdate: vi.fn(() => () => undefined),
    onEngineYDocOwnerHandoff: () => () => undefined,
    prepareEngineYDocOwnerHandoff: async () => undefined,
    onEngineYDocLineageReplacement: vi.fn(() => () => undefined),
    onEngineYDocSaveState: vi.fn(() => () => undefined),
  };
}

export function heldOpenBridge(text: string) {
  let pending: Deferred<OpenEngineYDocSessionResult>;
  const bridge = {
    ...inspectorBridge(text),
    platform: "linux" as const,
    openEngineYDocSession: vi.fn(() => {
      pending = deferred<OpenEngineYDocSessionResult>();
      return pending.promise;
    }),
  };
  return {
    bridge,
    bind: () =>
      act(() =>
        pending.resolve({
          available: true,
          initialUpdate: Y.encodeStateAsUpdate(markdownToYDoc(text)),
          lineageGeneration: 1,
        }),
      ),
    answerNotEngineBacked: () => act(() => pending.resolve({ available: false })),
  };
}
