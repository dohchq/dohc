// @vitest-environment jsdom
import { setupFileInspectorTests } from "./FileInspector.environment-fixture";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DohcDesktopBridge, VisualPreviewRequest } from "../ipc/bridgeContract";
import { WidgetFrame } from "./canvas/WidgetSettings";
import { FileInspector } from "./FileInspector";
import { pathAllows } from "./shell/pathAllows";
import { settleAfterUnmount, TEST_CONTENT_HASH } from "./FileInspector.draft-fixture";
import { stubEditorGlobals, textEditorContent } from "./FileInspector.editor-fixture";

setupFileInspectorTests();

const PAGE = "<!doctype html>\n<svg><circle r='4'/></svg>\n<script>document.title='x'</script>";
let opened = 0;
const commands = new Set<Parameters<DohcDesktopBridge["onMenuCommand"]>[0]>();
const forwardShortcut = () =>
  act(() => {
    for (const onCommand of commands) onCommand("toggle-markdown-source");
  });
const bridgeMock = {
  onMenuCommand: (listen: Parameters<DohcDesktopBridge["onMenuCommand"]>[0]) => {
    commands.add(listen);
    return () => {
      commands.delete(listen);
    };
  },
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
  it("handles the forwarded shortcut only for the focused preview in the top file window", async () => {
    const page = (
      <div data-dohc-modal="true">
        <div data-focus-surface="dialog">
          <FileInspector workspaceId="ws-1" path="orbit.html" />
        </div>
      </div>
    );
    const view = render(<>{page}</>);
    const frame = await screen.findByTitle("orbit.html");
    const content = await textEditorContent(editorHost());
    mode("Preview").focus();
    forwardShortcut();
    expect(editorHidden()).toBe(true);
    view.rerender(
      <>
        {page}
        <div data-dohc-modal="true">
          <div data-focus-surface="dialog" />
        </div>
      </>,
    );
    frame.focus();
    forwardShortcut();
    expect(editorHidden()).toBe(true);
    view.rerender(<>{page}</>);
    frame.focus();
    forwardShortcut();
    expect(mode("Source").getAttribute("aria-checked")).toBe("true");
    expect(editorHidden()).toBe(false);
    expect(document.activeElement).toBe(content);
    fireEvent.keyDown(document.activeElement!, { key: "/", code: "Slash", ctrlKey: true });
    expect(mode("Preview").getAttribute("aria-checked")).toBe("true");
    view.unmount();
    expect(commands.size).toBe(0);
  });

  it.each(["read-only share", "widget"] as const)(
    "keeps successive shortcuts inside a %s",
    async (surface) => {
      const shared = surface === "read-only share";
      const page = (
        <FileInspector
          workspaceId="ws-1"
          path="orbit.html"
          allows={pathAllows({ shareView: shared }, "orbit.html")}
        />
      );
      render(
        shared ? (
          page
        ) : (
          <WidgetFrame title="Orbit" actions={[]}>
            {page}
          </WidgetFrame>
        ),
      );
      if (shared) await userEvent.click(await screen.findByRole("button", { name: "Run preview" }));
      const frame = await screen.findByTitle("orbit.html");
      await textEditorContent(editorHost());
      frame.focus();
      forwardShortcut();
      expect(editorHidden()).toBe(false);
      if (shared) expect(document.activeElement).toBe(mode("Source"));
      const toggle = () =>
        fireEvent.keyDown(document.activeElement!, { key: "/", code: "Slash", ctrlKey: true });
      toggle();
      expect(editorHidden()).toBe(true);
      expect(document.activeElement).toBe(
        shared ? mode("Preview") : screen.getByRole("group", { name: "orbit.html" }),
      );
      toggle();
      expect(editorHidden()).toBe(false);
    },
  );

  it("opens a page inside an app's folder on its source without running it", async () => {
    render(<FileInspector workspaceId="ws-1" path="notes-app/details.html" inAppFolder />);
    await waitFor(() => expect(editorHost().querySelector(".cm-content")).not.toBeNull());
    expect(mode("Source").getAttribute("aria-checked")).toBe("true");
    expect(editorHidden()).toBe(false);
    expect(bridgeMock.visualPreview).not.toHaveBeenCalled();
  });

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
});
