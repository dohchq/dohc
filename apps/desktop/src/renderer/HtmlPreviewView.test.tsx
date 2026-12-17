// @vitest-environment jsdom
import { setupFileInspectorTests } from "./FileInspector.environment-fixture";
import { undo } from "@codemirror/commands";
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DohcDesktopBridge, VisualPreviewRequest } from "../ipc/bridgeContract";
import { FileInspector } from "./FileInspector";
import { pathAllows } from "./shell/pathAllows";
import { settleAfterUnmount, TEST_CONTENT_HASH } from "./FileInspector.draft-fixture";
import {
  appendCodeEditorText,
  codeEditorText,
  codeEditorView,
  stubEditorGlobals,
} from "./FileInspector.editor-fixture";

setupFileInspectorTests();

const PAGE = "<!doctype html>\n<svg><circle r='4'/></svg>\n<script>document.title='x'</script>";
let opened = 0;
const bridgeMock = {
  platform: "linux" as const,
  onWorkspaceActivity: vi.fn(() => () => undefined),
  readExternalOpen: vi.fn(async () => ({ readOnlyCopy: false })),
  readWorkspaceText: vi.fn<DohcDesktopBridge["readWorkspaceText"]>(),
  writeWorkspaceText: vi.fn<DohcDesktopBridge["writeWorkspaceText"]>(),
  visualPreview: vi.fn<DohcDesktopBridge["visualPreview"]>(async (input) => {
    if (input.action === "close") return { kind: "closed" };
    opened += 1;
    const token = String(opened).padStart(64, "0");
    return { kind: "opened", token, url: `http://127.0.0.1:5555/v/${token}` };
  }),
};
const openedHtml = () =>
  bridgeMock.visualPreview.mock.calls
    .map(([input]) => input)
    .filter(
      (input): input is Extract<VisualPreviewRequest, { action: "open" }> =>
        input.action === "open",
    )
    .map((input) => input.html);
const mode = (name: "Preview" | "Source") =>
  within(screen.getByTestId("html-mode-toggle")).getByRole("radio", { name });
const editorHost = () => screen.getByTestId("view-text-editor");
const editorHidden = () => editorHost().closest(".hidden") !== null;

beforeEach(() => {
  stubEditorGlobals();
  opened = 0;
  bridgeMock.readWorkspaceText.mockResolvedValue({
    text: PAGE,
    truncated: false,
    contentHash: TEST_CONTENT_HASH,
  });
  bridgeMock.writeWorkspaceText.mockResolvedValue({
    status: "written",
    contentHash: TEST_CONTENT_HASH,
  });
  vi.stubGlobal("dohcDesktop", bridgeMock);
});

afterEach(async () => {
  cleanup();
  await settleAfterUnmount();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe("an HTML file's Preview and Source", () => {
  it("opens your own page in Preview and keeps the editor's undo and draft flush across toggles", async () => {
    let flush: (() => Promise<void>) | null = null;
    const user = userEvent.setup();
    render(
      <FileInspector
        workspaceId="ws-1"
        path="charts/orbit.html"
        registerDraftFlush={(next) => {
          flush = next;
        }}
      />,
    );
    const frame = await screen.findByTitle("orbit.html");
    expect(frame.getAttribute("sandbox")).toBe("allow-scripts");
    expect(mode("Preview").getAttribute("aria-checked")).toBe("true");
    expect(openedHtml()).toEqual([PAGE]);
    await waitFor(() => expect(editorHost().querySelector(".cm-content")).not.toBeNull());
    expect(editorHidden()).toBe(true);

    await user.click(mode("Source"));
    expect(editorHidden()).toBe(false);
    expect(screen.queryByTitle("orbit.html")).toBeNull();
    const view = codeEditorView(editorHost());
    appendCodeEditorText(editorHost(), "\n<p>new</p>");

    await user.click(mode("Preview"));
    await waitFor(() => expect(openedHtml().at(-1)).toBe(`${PAGE}\n<p>new</p>`));
    expect(codeEditorView(editorHost())).toBe(view);

    await user.click(mode("Source"));
    act(() => {
      undo(view);
    });
    expect(codeEditorText(editorHost())).toBe(PAGE);
    appendCodeEditorText(editorHost(), "!");
    await user.click(mode("Preview"));
    expect(flush).not.toBeNull();
    await act(async () => {
      await flush!();
    });
    expect(bridgeMock.writeWorkspaceText).toHaveBeenLastCalledWith(
      expect.objectContaining({ relativePath: "charts/orbit.html", text: `${PAGE}!` }),
    );
  });

  it.each(["notes-app/details.html", "notes-app/pages/details.htm"])(
    "opens %s, inside an app's folder, on its source without running it",
    async (path) => {
      render(<FileInspector workspaceId="ws-1" path={path} inAppFolder />);
      await waitFor(() => expect(editorHost().querySelector(".cm-content")).not.toBeNull());
      expect(mode("Source").getAttribute("aria-checked")).toBe("true");
      expect(editorHidden()).toBe(false);
      expect(screen.queryByTestId("file-run-app")).toBeNull();
      expect(bridgeMock.visualPreview).not.toHaveBeenCalled();
    },
  );

  it("waits for Run preview on a file someone shared", async () => {
    render(
      <FileInspector
        workspaceId="ws-1"
        path="orbit.html"
        allows={pathAllows({ shareView: true, shareViewWritable: true }, "orbit.html")}
      />,
    );
    await userEvent.click(await screen.findByRole("button", { name: "Run preview" }));
    await screen.findByTitle("orbit.html");
    expect(openedHtml()).toEqual([PAGE]);
  });

  it("runs no preview while the app list is pending, and opens an app's file on Source when it arrives", async () => {
    const user = userEvent.setup();
    const view = render(
      <FileInspector workspaceId="ws-1" path="demo/pages/detail.html" appLookup="pending" />,
    );
    await screen.findByText("Loading…");
    expect(mode("Preview").getAttribute("aria-checked")).toBe("true");
    expect(bridgeMock.visualPreview).not.toHaveBeenCalled();
    view.rerender(<FileInspector workspaceId="ws-1" path="demo/pages/detail.html" inAppFolder />);
    expect(mode("Source").getAttribute("aria-checked")).toBe("true");
    expect(editorHidden()).toBe(false);
    await user.click(mode("Preview"));
    await screen.findByTitle("detail.html");
    expect(openedHtml()).toEqual([PAGE]);
  });

  it("never auto-runs when appLookup returns to pending after initial decision", async () => {
    const view = render(
      <FileInspector workspaceId="ws-1" path="demo/pages/detail.html" inAppFolder />,
    );
    await waitFor(() => expect(editorHost().querySelector(".cm-content")).not.toBeNull());
    expect(bridgeMock.visualPreview).not.toHaveBeenCalled();

    view.rerender(
      <FileInspector
        workspaceId="ws-1"
        path="demo/pages/detail.html"
        appLookup="pending"
        inAppFolder={false}
      />,
    );
    await screen.findByRole("button", { name: "Run preview" });
    expect(bridgeMock.visualPreview).not.toHaveBeenCalled();
  });
});
