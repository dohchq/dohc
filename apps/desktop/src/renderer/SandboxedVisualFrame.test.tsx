// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  loadsFromWeb,
  type DohcDesktopBridge,
  type VisualPreviewRequest,
} from "../ipc/bridgeContract";
import { deferred } from "../testing/deferred";
import { ShellErrorReporter, ShellNoticeClear } from "./shell/useShellError";
import { SandboxedVisualFrame } from "./SandboxedVisualFrame";

const token = (n: number) => String(n).padStart(64, "0");
const urlOf = (n: number) => `http://127.0.0.1:5555/v/${token(n)}`;

function stubBridge(open?: (input: VisualPreviewRequest) => Promise<unknown>) {
  let next = 0;
  const visualPreview = vi.fn<DohcDesktopBridge["visualPreview"]>(async (input) => {
    if (input.action === "close") return { kind: "closed" };
    if (open) return (await open(input)) as never;
    next += 1;
    return { kind: "opened", token: token(next), url: urlOf(next) };
  });
  vi.stubGlobal("dohcDesktop", { platform: "linux", visualPreview });
  return visualPreview;
}
const opens = (bridge: ReturnType<typeof stubBridge>) =>
  bridge.mock.calls.map(([input]) => input).filter((input) => input.action === "open");
const closes = (bridge: ReturnType<typeof stubBridge>) =>
  bridge.mock.calls.map(([input]) => input).filter((input) => input.action === "close");

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const base = { html: "<p>hi</p>", workspaceId: "ws-1", title: "chart.html" } as const;

describe("SandboxedVisualFrame", () => {
  it("runs at once with autoRun, in a scripts-only sandbox, and closes its token on unmount", async () => {
    const bridge = stubBridge();
    const view = render(<SandboxedVisualFrame {...base} mode="full" autoRun />);
    const frame = await screen.findByTitle("chart.html");
    expect(frame.getAttribute("src")).toBe(urlOf(1));
    expect(frame.getAttribute("sandbox")).toBe("allow-scripts");
    expect(frame.getAttribute("referrerpolicy")).toBe("no-referrer");
    expect(opens(bridge)).toEqual([
      { action: "open", workspaceId: "ws-1", kind: "file", html: "<p>hi</p>" },
    ]);
    view.unmount();
    await waitFor(() =>
      expect(closes(bridge)).toEqual([{ action: "close", workspaceId: "ws-1", token: token(1) }]),
    );
  });

  it("waits for Run preview without autoRun, and opens an inline snapshot after", async () => {
    const bridge = stubBridge();
    render(<SandboxedVisualFrame {...base} mode="inline" autoRun={false} />);
    expect(screen.getByText("This preview runs scripts.")).toBeTruthy();
    expect(screen.queryByTitle("chart.html")).toBeNull();
    expect(bridge).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole("button", { name: "Run preview" }));
    await screen.findByTitle("chart.html");
    expect(opens(bridge)[0]).toMatchObject({ kind: "inline" });
  });

  it("shows a new snapshot when the HTML changes and closes the old one", async () => {
    const bridge = stubBridge();
    const view = render(<SandboxedVisualFrame {...base} mode="full" autoRun />);
    await screen.findByTitle("chart.html");
    view.rerender(<SandboxedVisualFrame {...base} html="<p>bye</p>" mode="full" autoRun />);
    await waitFor(() => expect(screen.getByTitle("chart.html").getAttribute("src")).toBe(urlOf(2)));
    expect(opens(bridge)[1]).toMatchObject({ html: "<p>bye</p>" });
    expect(closes(bridge)).toEqual([{ action: "close", workspaceId: "ws-1", token: token(1) }]);
  });

  it("never shows a late snapshot from the workspace it left, and closes it", async () => {
    const late = deferred<unknown>();
    const bridge = stubBridge((input) =>
      input.action === "open" && input.workspaceId === "ws-1"
        ? late.promise
        : Promise.resolve({ kind: "opened", token: token(2), url: urlOf(2) }),
    );
    const view = render(<SandboxedVisualFrame {...base} mode="full" autoRun />);
    view.rerender(<SandboxedVisualFrame {...base} workspaceId="ws-2" mode="full" autoRun />);
    await waitFor(() => expect(screen.getByTitle("chart.html").getAttribute("src")).toBe(urlOf(2)));
    await act(async () => {
      late.resolve({ kind: "opened", token: token(1), url: urlOf(1) });
      await late.promise;
    });
    expect(screen.getByTitle("chart.html").getAttribute("src")).toBe(urlOf(2));
    await waitFor(() =>
      expect(closes(bridge)).toContainEqual({
        action: "close",
        workspaceId: "ws-1",
        token: token(1),
      }),
    );
  });

  it("says why a snapshot could not open, reports to the shell, and clears on retry", async () => {
    let fail = true;
    const failure = new Error(
      "Error invoking remote method 'desktop:visual-preview': Error: This preview is 3000 KiB. dohc previews up to 2048 KiB.",
    );
    stubBridge(async () => {
      if (fail) throw failure;
      return { kind: "opened", token: token(1), url: urlOf(1) };
    });
    const report = vi.fn();
    const clear = vi.fn();
    render(
      <ShellErrorReporter.Provider value={report}>
        <ShellNoticeClear.Provider value={clear}>
          <SandboxedVisualFrame {...base} mode="full" autoRun />
        </ShellNoticeClear.Provider>
      </ShellErrorReporter.Provider>,
    );
    expect(
      await screen.findByText("This preview is 3000 KiB. dohc previews up to 2048 KiB."),
    ).toBeTruthy();
    expect(report).toHaveBeenCalledWith(
      expect.objectContaining({
        identity: expect.stringMatching(/^visual-preview:ws-1:/),
        message: "This preview is 3000 KiB. dohc previews up to 2048 KiB.",
        cause: failure,
        retry: expect.any(Function),
      }),
    );
    const { identity, retry } = report.mock.calls[0]![0] as {
      identity: string;
      retry: () => void;
    };
    fail = false;
    act(() => retry());
    await screen.findByTitle("chart.html");
    expect(clear).toHaveBeenCalledWith(identity);
  });

  it("says a preview that loads from the web is offline, with Open externally", async () => {
    stubBridge();
    const onOpenExternally = vi.fn();
    const html = `<script src="https://cdn.example.com/d3.js"></script>`;
    render(
      <SandboxedVisualFrame
        {...base}
        html={html}
        mode="full"
        autoRun
        onOpenExternally={onOpenExternally}
      />,
    );
    expect(
      screen.getByText("This preview is offline. Anything it loads from the web is blocked."),
    ).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "Open externally" }));
    expect(onOpenExternally).toHaveBeenCalledOnce();
    expect(screen.queryByRole("button", { name: "Run app" })).toBeNull();
  });

  it("stays quiet for a self-contained page", () => {
    stubBridge();
    render(<SandboxedVisualFrame {...base} mode="full" autoRun onOpenExternally={vi.fn()} />);
    expect(screen.queryByText(/offline/)).toBeNull();
    expect(screen.queryByRole("button", { name: "Open externally" })).toBeNull();
  });

  it("opens a workspace file by path, and says it is offline when main finds web assets", async () => {
    const bridge = stubBridge(async () => ({
      kind: "opened",
      token: token(9),
      url: urlOf(9),
      offline: true,
    }));
    render(
      <SandboxedVisualFrame
        path="charts/sales.html"
        workspaceId="ws-1"
        title="sales.html"
        mode="inline"
        autoRun
      />,
    );
    expect((await screen.findByTitle("sales.html")).getAttribute("src")).toBe(urlOf(9));
    expect(bridge.mock.calls[0]?.[0]).toEqual({
      action: "openFile",
      workspaceId: "ws-1",
      path: "charts/sales.html",
    });
    expect(screen.getByText(/This preview is offline/)).toBeTruthy();
  });

  it("expands and collapses an inline frame, and closes when asked", async () => {
    stubBridge();
    const onClose = vi.fn();
    render(<SandboxedVisualFrame {...base} mode="inline" autoRun onClose={onClose} />);
    const box = screen.getByTestId("visual-preview");
    expect(box.className).toContain("h-100");
    await userEvent.click(screen.getByRole("button", { name: "Expand" }));
    expect(box.className).toContain("h-[80vh]");
    await userEvent.click(screen.getByRole("button", { name: "Collapse" }));
    await userEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(onClose).toHaveBeenCalledOnce();
  });
});

describe("loadsFromWeb", () => {
  it.each([
    [`<img src="https://x.test/a.png">`, true],
    [`<link href='//cdn.test/a.css' rel=stylesheet>`, true],
    [`<div style="background:url(http://x.test/a.png)">`, true],
    [`<style>@import "https://x.test/a.css";</style>`, true],
    [`<img src="data:image/png;base64,AA">`, false],
    [`<p>See https://example.com for more.</p>`, false],
  ])("%s → %s", (html, expected) => {
    expect(loadsFromWeb(html)).toBe(expected);
  });
});
