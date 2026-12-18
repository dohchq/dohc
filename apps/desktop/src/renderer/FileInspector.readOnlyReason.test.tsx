// @vitest-environment jsdom
import { setupFileInspectorTests } from "./FileInspector.environment-fixture";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FileInspector } from "./FileInspector";
import { pathAllows } from "./shell/pathAllows";
import { DEFAULT_WORKSPACE_SETTINGS } from "../workspaces/workspaceSettings";
import type { DohcDesktopBridge } from "../ipc/bridgeContract";
import { stubEditorGlobals } from "./FileInspector.editor-fixture";
import { TEST_CONTENT_HASH } from "./FileInspector.draft-fixture";

setupFileInspectorTests();

describe("read-only reason on the text and CSV chips", () => {
  const bridgeMock = {
    platform: "linux" as const,
    onWorkspaceActivity: vi.fn(() => () => undefined),
    readWorkspaceText: vi.fn<DohcDesktopBridge["readWorkspaceText"]>(),
    writeWorkspaceText: vi.fn<DohcDesktopBridge["writeWorkspaceText"]>(async () => ({
      status: "written",
      contentHash: TEST_CONTENT_HASH,
    })),
    listWorkspaceFiles: vi.fn(async () => ({ files: [], folders: [] })),
    readWorkspaceDatabase: vi.fn(async () => ({ tables: [] })),
    getWorkspaceSettings: vi.fn(async () => ({
      settings: DEFAULT_WORKSPACE_SETTINGS,
      source: "default" as const,
    })),
  };

  beforeEach(() => {
    stubEditorGlobals();
    vi.stubGlobal("dohcDesktop", bridgeMock);
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("offers Share on this workspace's own files only, whatever the shell hands in", async () => {
    bridgeMock.readWorkspaceText.mockResolvedValue({
      text: "# Plan\n",
      truncated: false,
      contentHash: TEST_CONTENT_HASH,
    });
    const onSharePath = vi.fn();
    const view = render(
      <FileInspector workspaceId="ws-1" path="plan.md" onSharePath={onSharePath} />,
    );
    await screen.findByText("Plan");
    await userEvent.click(screen.getByRole("button", { name: "Share file" }));
    expect(onSharePath).toHaveBeenCalledWith("plan.md");

    for (const [path, allows] of [
      ["shared-with-me/ana/plan.md", undefined],
      ["shared-with-me/ana/notes.txt", undefined],
      ["plan.md", pathAllows({ shareView: true, shareViewWritable: true }, "plan.md")],
    ] as const) {
      view.rerender(
        <FileInspector workspaceId="ws-1" path={path} allows={allows} onSharePath={onSharePath} />,
      );
      await screen.findByText(path.endsWith(".txt") ? "# Plan" : "Plan");
      expect(screen.queryByRole("button", { name: "Share file" })).toBeNull();
    }
  });
});
