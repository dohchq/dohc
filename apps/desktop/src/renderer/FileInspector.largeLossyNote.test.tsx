// @vitest-environment jsdom
import { setupFileInspectorTests } from "./FileInspector.environment-fixture";
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { markdownToYDoc } from "@dohc/ydoc-projection";
import { markdownVerdict } from "@dohc/ydoc-projection/lossy-markdown";
import { FileInspector } from "./FileInspector";
import { DEFAULT_WORKSPACE_SETTINGS } from "../workspaces/workspaceSettings";
import type { DohcDesktopBridge } from "../ipc/bridgeContract";
import { settleAfterUnmount } from "./FileInspector.draft-fixture";

// These tests need a note past the WYSIWYG limit, not the limit itself. A
// small limit keeps their notes small, so opening one stays fast on a busy host.
vi.mock("../workspaces/workspaceTextLimits", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../workspaces/workspaceTextLimits")>()),
  WYSIWYG_MARKDOWN_THRESHOLD_BYTES: 256,
}));

setupFileInspectorTests();

// The check's worker answers only when a test says so. The module keeps one
// worker for the file, so it is this one from the start.
const pending: Array<{
  worker: { onmessage: ((event: { data: unknown }) => void) | null };
  id: number;
  markdown: string;
}> = [];
class HeldWorker {
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  postMessage(data: { id: number; markdown: string }) {
    pending.push({ worker: this, ...data });
  }
  terminate() {}
}
const answerChecks = () =>
  act(() => {
    for (const check of pending.splice(0))
      check.worker.onmessage?.({
        data: { id: check.id, verdict: markdownVerdict(check.markdown) },
      });
  });

beforeAll(async () => {
  Object.defineProperty(globalThis, "Worker", {
    configurable: true,
    writable: true,
    value: HeldWorker,
  });
  await import("./markdown/IncrementalMarkdownDocument");
}, 60_000);

afterEach(async () => {
  pending.length = 0;
  cleanup();
  await settleAfterUnmount();
  vi.unstubAllGlobals();
});

// Past read mode's size, with code indented under a list item near the top.
const FILLER = Array.from(
  { length: 8 },
  (_, index) => `Paragraph ${index + 1} of plain text, long enough to fill the note.`,
).join("\n\n");
const LARGE_LOSSY = `# Notes\n\n1. Run this:\n\n   ![step](/docs/step.png)\n\n2. Done\n\n${FILLER}\n`;

function bridgeFor(text: string, engine: "record" | "no-record") {
  const bridgeMock = {
    platform: "linux" as const,
    onWorkspaceActivity: vi.fn(() => () => undefined),
    readHeldChange: vi.fn(async () => ({ change: null })),
    onNoticesChanged: vi.fn(() => () => undefined),
    readWorkspaceText: vi.fn<DohcDesktopBridge["readWorkspaceText"]>(async () => ({
      text,
      truncated: false,
      contentHash: "a".repeat(64),
    })),
    writeWorkspaceText: vi.fn<DohcDesktopBridge["writeWorkspaceText"]>(async () => ({
      status: "written",
      contentHash: "f".repeat(64),
    })),
    openFileExternally: vi.fn(async () => undefined),
    listWorkspaceFiles: vi.fn(async () => ({
      files: [{ path: "a.md", kind: "file" }],
      folders: [],
    })),
    readWorkspaceDatabase: vi.fn(async () => ({ tables: [] })),
    getWorkspaceSettings: vi.fn(async () => ({
      settings: DEFAULT_WORKSPACE_SETTINGS,
      source: "default" as const,
    })),
    // With no record, the engine refuses the seed and the note has no session.
    openEngineYDocSession: vi.fn(async () =>
      engine === "no-record"
        ? { available: false }
        : {
            available: true,
            initialUpdate: Y.encodeStateAsUpdate(markdownToYDoc(text)),
            lineageGeneration: 1,
          },
    ),
    applyEngineYDocUpdate: vi.fn(async () => ({ accepted: true as const })),
    closeEngineYDocSession: vi.fn(async () => undefined),
    onEngineYDocRemoteUpdate: vi.fn(() => () => undefined),
    onEngineYDocOwnerHandoff: () => () => undefined,
    prepareEngineYDocOwnerHandoff: async () => undefined,
    onEngineYDocLineageReplacement: vi.fn(() => () => undefined),
    onEngineYDocSaveState: vi.fn(() => () => undefined),
  };
  vi.stubGlobal("dohcDesktop", bridgeMock);
  return bridgeMock;
}

async function expectWaiting() {
  await waitFor(() =>
    expect(screen.getByTestId("view-markdown").textContent).toContain("Paragraph 1 of plain text"),
  );
  expect(screen.queryByTestId("markdown-editor")).toBeNull();
  expect(screen.getByTestId("markdown-edit-toggle").getAttribute("aria-disabled")).toBe("true");
  expect(screen.getByTestId("markdown-open-state").getAttribute("title")).toBe(
    "You can edit this page when it finishes opening.",
  );
}

describe("a note past read mode's size", () => {
  it("with an engine record shows its content read-only while the check runs, then closes the session if it is lossy", async () => {
    const bridge = bridgeFor(LARGE_LOSSY, "record");
    render(<FileInspector workspaceId="ws-1" path="a.md" />);

    await waitFor(() => expect(bridge.openEngineYDocSession).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(pending).toHaveLength(1));
    await expectWaiting();

    await answerChecks();
    await waitFor(() => expect(bridge.closeEngineYDocSession).toHaveBeenCalled());
    const notice = await screen.findByTestId("lossy-note-notice");
    expect(notice.textContent).toContain("This note has parts dohc cannot save without rewriting.");
    expect(within(notice).getByTestId("lossy-note-edit-anyway")).toBeTruthy();
    expect(screen.queryByTestId("markdown-editor")).toBeNull();
    expect(bridge.writeWorkspaceText).not.toHaveBeenCalled();
  });
});
