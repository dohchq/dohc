// @vitest-environment jsdom
import { setupFileInspectorTests } from "./FileInspector.environment-fixture";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { markdownToYDoc } from "@dohc/ydoc-projection";
import { FileInspector } from "./FileInspector";
import { NO_REFRESH_CAUSES } from "./refreshCauses";
import { DEFAULT_WORKSPACE_SETTINGS } from "../workspaces/workspaceSettings";
import { retainedOrphanedDraftPaths, resetOrphanedDrafts } from "./orphanedDrafts";
import type { DohcDesktopBridge } from "../ipc/bridgeContract";
import { stubEditorGlobals } from "./FileInspector.editor-fixture";
import {
  resetOrphanedDraftsAndSettle,
  settleAfterUnmount,
  TEST_CONTENT_HASH,
} from "./FileInspector.draft-fixture";

setupFileInspectorTests();

const NOTE = "# Plan\n\nBase paragraph.\n";

function heldOpenBridge() {
  let bind = () => {};
  const bridge = {
    platform: "linux" as const,
    onWorkspaceActivity: vi.fn(() => () => undefined),
    readWorkspaceText: vi.fn<DohcDesktopBridge["readWorkspaceText"]>(async () => ({
      text: NOTE,
      truncated: false,
      contentHash: TEST_CONTENT_HASH,
    })),
    writeWorkspaceText: vi.fn<DohcDesktopBridge["writeWorkspaceText"]>(async () => ({
      status: "written",
      contentHash: TEST_CONTENT_HASH,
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
    openEngineYDocSession: vi.fn(
      () =>
        new Promise<{ available: boolean; initialUpdate?: Uint8Array; lineageGeneration?: number }>(
          (resolve) => {
            bind = () =>
              resolve({
                available: true,
                initialUpdate: Y.encodeStateAsUpdate(markdownToYDoc(NOTE)),
                lineageGeneration: 1,
              });
          },
        ),
    ),
    applyEngineYDocUpdate: vi.fn(async () => ({ accepted: true as const })),
    closeEngineYDocSession: vi.fn(async () => undefined),
    onEngineYDocRemoteUpdate: vi.fn(() => () => undefined),
    onEngineYDocOwnerHandoff: () => () => undefined,
    prepareEngineYDocOwnerHandoff: async () => undefined,
    onEngineYDocLineageReplacement: vi.fn(() => () => undefined),
    onEngineYDocSaveState: vi.fn(() => () => undefined),
  };
  return { bridge, bind: () => act(() => bind()) };
}

function typeOnPage(keys: string[]) {
  for (const key of keys) fireEvent.keyDown(document.body, { key });
}

async function openHeld(engineVersionKey = 1) {
  const held = heldOpenBridge();
  vi.stubGlobal("dohcDesktop", held.bridge);
  const view = render(
    <FileInspector
      workspaceId="ws-1"
      path="a.md"
      refreshCauses={{ ...NO_REFRESH_CAUSES, version: engineVersionKey }}
    />,
  );
  await waitFor(() => expect(held.bridge.openEngineYDocSession).toHaveBeenCalledTimes(1));
  expect(screen.getByTestId("markdown-open-state").textContent).toBe("Opening…");
  return { ...held, view };
}

function paragraphs() {
  return [...screen.getByTestId("markdown-editor").querySelectorAll("p")].map(
    (paragraph) => paragraph.textContent,
  );
}

describe("keys typed while a note opens", () => {
  beforeEach(() => {
    stubEditorGlobals();
    resetOrphanedDrafts();
  });

  afterEach(async () => {
    cleanup();
    await settleAfterUnmount();
    vi.unstubAllGlobals();
    vi.clearAllMocks();
    await resetOrphanedDraftsAndSettle();
  });

  it("land at the end of the note once it opens", async () => {
    const { bridge, bind } = await openHeld();
    typeOnPage(["B", "u", "y", "Enter", "f", "u", "e", "l"]);

    bind();
    await screen.findByTestId("markdown-editor");
    await waitFor(() => expect(paragraphs()).toEqual(["Base paragraph.", "Buy", "fuel"]));
    await waitFor(() => expect(bridge.applyEngineYDocUpdate).toHaveBeenCalled());
    expect(screen.queryByTestId("orphaned-draft-notice")).toBeNull();
    expect(bridge.writeWorkspaceText).not.toHaveBeenCalled();
  });

  it("before a version switch are set aside, and those after it land in the new version", async () => {
    const { bridge, bind, view } = await openHeld(1);
    typeOnPage(["B", "u", "y"]);

    view.rerender(
      <FileInspector
        workspaceId="ws-1"
        path="a.md"
        refreshCauses={{ ...NO_REFRESH_CAUSES, version: 2 }}
      />,
    );
    typeOnPage(["T", "e", "n", "t"]);
    bind();
    await waitFor(() => expect(bridge.openEngineYDocSession).toHaveBeenCalledTimes(2));
    bind();
    await screen.findByTestId("markdown-editor");
    await waitFor(() => expect(paragraphs()).toEqual(["Base paragraph.", "Tent"]));
    expect(screen.getByTestId("orphaned-draft-notice").textContent).toContain(
      "You typed this while the page opened",
    );
  });

  it("are set aside when the note closes before it opens", async () => {
    const { view } = await openHeld();
    typeOnPage(["B", "u", "y"]);

    view.unmount();
    expect(retainedOrphanedDraftPaths("ws-1")).toEqual(["a.md"]);
  });
});
