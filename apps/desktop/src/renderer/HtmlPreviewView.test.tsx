// @vitest-environment jsdom
import { setupFileInspectorTests } from "./FileInspector.environment-fixture";
import { undo } from "@codemirror/commands";
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DohcDesktopBridge, VisualPreviewRequest } from "../ipc/bridgeContract";
import { FileInspector } from "./FileInspector";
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

  it("shows a page changed on disk without asking", async () => {
    const view = render(<FileInspector workspaceId="ws-1" path="orbit.htm" refreshKey={1} />);
    await screen.findByTitle("orbit.htm");
    bridgeMock.readWorkspaceText.mockResolvedValue({
      text: "<p>agent wrote this</p>",
      truncated: false,
      contentHash: "b".repeat(64),
    });
    view.rerender(<FileInspector workspaceId="ws-1" path="orbit.htm" refreshKey={2} />);
    await waitFor(() => expect(openedHtml().at(-1)).toBe("<p>agent wrote this</p>"));
  });

  it("opens an app's entry on its source, beside Run app", async () => {
    const onRunApp = vi.fn();
    render(
      <FileInspector
        workspaceId="ws-1"
        path="site/index.html"
        appFolder="site"
        onRunApp={onRunApp}
      />,
    );
    await waitFor(() => expect(mode("Source").getAttribute("aria-checked")).toBe("true"));
    expect(editorHidden()).toBe(false);
    await userEvent.click(screen.getByTestId("file-run-app"));
    expect(onRunApp).toHaveBeenCalledWith("site");
    expect(bridgeMock.visualPreview).not.toHaveBeenCalled();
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

  it("switches to the source when the app list arrives after the file opens, until a person picks", async () => {
    const user = userEvent.setup();
    const view = render(<FileInspector workspaceId="ws-1" path="notes-app/details.html" />);
    await screen.findByTitle("details.html");
    view.rerender(<FileInspector workspaceId="ws-1" path="notes-app/details.html" inAppFolder />);
    expect(mode("Source").getAttribute("aria-checked")).toBe("true");
    expect(screen.queryByTitle("details.html")).toBeNull();
    await user.click(mode("Preview"));
    view.rerender(<FileInspector workspaceId="ws-1" path="notes-app/details.html" inAppFolder />);
    expect(mode("Preview").getAttribute("aria-checked")).toBe("true");
  });

  it("waits for Run preview on a file someone shared", async () => {
    render(<FileInspector workspaceId="ws-1" path="orbit.html" receivedShare />);
    await userEvent.click(await screen.findByRole("button", { name: "Run preview" }));
    await screen.findByTitle("orbit.html");
    expect(openedHtml()).toEqual([PAGE]);
  });

  it("lands a search hit on its line in Source", async () => {
    render(
      <FileInspector
        workspaceId="ws-1"
        path="orbit.html"
        scrollTarget={{ path: "orbit.html", line: 2, nonce: 1 }}
      />,
    );
    await waitFor(() => expect(mode("Source").getAttribute("aria-checked")).toBe("true"));
    expect(editorHidden()).toBe(false);
    expect(screen.queryByTitle("orbit.html")).toBeNull();
  });

  it("consumes a search hit only once the editor lands on its line", async () => {
    const landed: Array<string | null> = [];
    render(
      <FileInspector
        workspaceId="ws-1"
        path="orbit.html"
        scrollTarget={{ path: "orbit.html", line: 2, nonce: 1 }}
        onScrollConsumed={() => {
          const view = editorHost().querySelector(".cm-content")
            ? codeEditorView(editorHost())
            : null;
          landed.push(
            view
              ? view.state.sliceDoc(view.state.selection.main.from, view.state.selection.main.to)
              : null,
          );
        }}
      />,
    );
    await waitFor(() => expect(landed).toEqual(["<svg><circle r='4'/></svg>"]));
  });

  it("toggles from the shell's source command", async () => {
    let toggle: (() => void) | null = null;
    render(
      <FileInspector
        workspaceId="ws-1"
        path="orbit.html"
        registerSourceToggle={(next) => {
          toggle = next;
        }}
      />,
    );
    await screen.findByTitle("orbit.html");
    act(() => toggle!());
    expect(mode("Source").getAttribute("aria-checked")).toBe("true");
    act(() => toggle!());
    expect(mode("Preview").getAttribute("aria-checked")).toBe("true");
  });

  it("toggles on Ctrl+/ while focus is in the view, even in the source, without editing it", async () => {
    const user = userEvent.setup();
    render(<FileInspector workspaceId="ws-1" path="orbit.html" />);
    await screen.findByTitle("orbit.html");
    await waitFor(() => expect(editorHost().querySelector(".cm-content")).not.toBeNull());
    await user.keyboard("{Control>}/{/Control}");
    expect(mode("Preview").getAttribute("aria-checked")).toBe("true");
    act(() => mode("Preview").focus());
    await user.keyboard("{Control>}/{/Control}");
    expect(mode("Source").getAttribute("aria-checked")).toBe("true");
    codeEditorView(editorHost()).focus();
    await user.keyboard("{Control>}/{/Control}");
    expect(mode("Preview").getAttribute("aria-checked")).toBe("true");
    expect(codeEditorText(editorHost())).toBe(PAGE);
  });

  it("leaves Ctrl+/ alone behind a modal", async () => {
    const user = userEvent.setup();
    render(<FileInspector workspaceId="ws-1" path="orbit.html" />);
    await screen.findByTitle("orbit.html");
    const modal = document.body.appendChild(document.createElement("div"));
    modal.setAttribute("aria-modal", "true");
    act(() => mode("Preview").focus());
    await user.keyboard("{Control>}/{/Control}");
    expect(mode("Preview").getAttribute("aria-checked")).toBe("true");
    modal.remove();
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

  it("lets a person pick Source while the app list is pending, and runs a standalone file when it arrives", async () => {
    const user = userEvent.setup();
    const view = render(<FileInspector workspaceId="ws-1" path="chart.html" appLookup="pending" />);
    await screen.findByText("Loading…");
    await user.click(mode("Source"));
    expect(editorHidden()).toBe(false);
    await user.click(mode("Preview"));
    await screen.findByTitle("chart.html");
    view.rerender(<FileInspector workspaceId="ws-1" path="chart.html" />);
    expect(openedHtml()).toEqual([PAGE]);

    const fresh = render(
      <FileInspector workspaceId="ws-1" path="other.html" appLookup="pending" />,
    );
    await within(fresh.container).findByText("Loading…");
    fresh.rerender(<FileInspector workspaceId="ws-1" path="other.html" />);
    await within(fresh.container).findByTitle("other.html");
  });

  it("waits for Run preview when the app list failed, with Source a click away", async () => {
    const user = userEvent.setup();
    render(<FileInspector workspaceId="ws-1" path="demo/pages/detail.html" appLookup="unknown" />);
    await screen.findByRole("button", { name: "Run preview" });
    expect(screen.queryByText("Loading…")).toBeNull();
    expect(bridgeMock.visualPreview).not.toHaveBeenCalled();
    await user.click(mode("Source"));
    expect(editorHidden()).toBe(false);
    expect(bridgeMock.visualPreview).not.toHaveBeenCalled();
  });

  it("keeps a running preview while the app list refreshes", async () => {
    const view = render(<FileInspector workspaceId="ws-1" path="chart.html" />);
    await screen.findByTitle("chart.html");
    view.rerender(<FileInspector workspaceId="ws-1" path="chart.html" appLookup="pending" />);
    expect(screen.getByTitle("chart.html")).toBeTruthy();
    expect(screen.queryByText("Loading…")).toBeNull();
    expect(openedHtml()).toEqual([PAGE]);
  });

  it("leaves other code files alone", async () => {
    bridgeMock.readWorkspaceText.mockResolvedValue({
      text: "const a = 1;",
      truncated: false,
      contentHash: TEST_CONTENT_HASH,
    });
    render(<FileInspector workspaceId="ws-1" path="main.ts" />);
    await waitFor(() => expect(editorHost().querySelector(".cm-content")).not.toBeNull());
    expect(screen.queryByTestId("html-mode-toggle")).toBeNull();
    expect(bridgeMock.visualPreview).not.toHaveBeenCalled();
  });
});
