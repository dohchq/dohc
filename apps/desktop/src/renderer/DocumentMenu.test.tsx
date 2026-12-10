// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DocumentMenu } from "./DocumentMenu";
import { deferred } from "../testing/deferred";
import {
  ShellErrorReporter,
  ShellNoticeClear,
  type ReportShellFailure,
} from "./shell/useShellError";
// The HTML/PDF actions load ./editor/documentExport lazily, on demand — a
// Tiptap + ProseMirror + KaTeX graph the app deliberately keeps off its open
// path. Import it here so vitest transforms and executes that graph while
// collecting this file, not in the middle of a test. Leaving it on the test's
// own clock put ~600ms of module load inside the assertion, and a busy machine
// pushed it past the window.
import "./editor/documentExport";

type ExportDocumentFileCall = {
  workspaceId: string;
  suggestedName: string;
  content: string;
  kind: "markdown" | "html" | "pdf";
};

// Every assertion below awaits the call itself, never a wall-clock window. A
// slow machine must delay these tests, never fail them — and no abandoned
// export can land in the next test and corrupt its call count.
let pendingClipboardWrite: ((text: string) => void) | null = null;
let pendingExport: ((payload: ExportDocumentFileCall) => void) | null = null;

const writeText = vi.fn(async (text: string) => {
  pendingClipboardWrite?.(text);
  pendingClipboardWrite = null;
});
const exportDocumentFile = vi.fn(async (payload: ExportDocumentFileCall) => {
  pendingExport?.(payload);
  pendingExport = null;
  return { path: "/tmp/out.html" };
});

// Arm before the click that should trigger the call, await after it.
function nextClipboardWrite(): Promise<string> {
  return new Promise((resolve) => {
    pendingClipboardWrite = resolve;
  });
}

function deferredWrite() {
  let resolve!: () => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function nextExport(): Promise<ExportDocumentFileCall> {
  return new Promise((resolve) => {
    pendingExport = resolve;
  });
}

vi.mock("./bridge", () => ({
  bridge: () => ({ exportDocumentFile }),
}));

const MARKDOWN = "---\ntitle: Plan\n---\n\n# Plan\n\nBody text.\n";

function stubClipboard() {
  // navigator.clipboard is a getter-only property in jsdom; define it after
  // userEvent.setup() so its own stub doesn't shadow this one.
  Object.defineProperty(navigator, "clipboard", {
    value: { writeText },
    configurable: true,
  });
}

function renderMenu() {
  return render(
    <DocumentMenu
      path="Plan.md"
      workspaceId="ws-1"
      suggestedName="Plan"
      getMarkdown={() => MARKDOWN}
    />,
  );
}

beforeEach(() => {
  vi.useRealTimers();
  pendingClipboardWrite = null;
  pendingExport = null;
  writeText.mockClear();
  exportDocumentFile.mockClear();
});

afterEach(() => {
  cleanup();
});

function notices() {
  const report = vi.fn<ReportShellFailure>();
  const clear = vi.fn<(identity: string) => void>();
  const wrapper = ({ children }: { children: ReactNode }) => (
    <ShellErrorReporter.Provider value={report}>
      <ShellNoticeClear.Provider value={clear}>{children}</ShellNoticeClear.Provider>
    </ShellErrorReporter.Provider>
  );
  return { report, clear, wrapper };
}

describe("DocumentMenu", () => {
  describe("pending serialization", () => {
    it.each([
      ["Escape", "resolve"],
      ["outside press", "resolve"],
      ["trigger", "resolve"],
      ["Escape", "reject"],
      ["outside press", "reject"],
      ["trigger", "reject"],
    ])(
      "cancels Copy on %s: a late %s neither overwrites a newer clipboard entry nor reports",
      async (dismiss, outcome) => {
        const user = userEvent.setup();
        stubClipboard();
        const markdown = deferred<string>();
        const { report, wrapper } = notices();
        const logged = vi.spyOn(console, "error").mockImplementation(() => {});
        try {
          render(
            <DocumentMenu
              path="Plan.md"
              workspaceId="ws-1"
              suggestedName="Plan"
              getMarkdown={() => markdown.promise}
            />,
            { wrapper },
          );
          await user.click(screen.getByTestId("document-menu-trigger"));
          await user.click(screen.getByTestId("document-menu-item-copy-markdown"));
          if (dismiss === "Escape") await user.keyboard("{Escape}");
          else if (dismiss === "outside press") await user.click(document.body);
          else await user.click(screen.getByTestId("document-menu-trigger"));
          expect(screen.queryByRole("menu")).toBeNull();
          await navigator.clipboard.writeText("Newer clipboard entry");

          await act(async () => {
            if (outcome === "resolve") markdown.resolve(MARKDOWN);
            else markdown.reject(new Error("serializer failed"));
            await markdown.promise.catch(() => undefined);
          });

          expect(writeText).toHaveBeenCalledExactlyOnceWith("Newer clipboard entry");
          expect(report).not.toHaveBeenCalled();
        } finally {
          logged.mockRestore();
        }
      },
    );
  });

  describe("a Copy in progress", () => {
    it("reports a failed write with Try again while the menu is open", async () => {
      const user = userEvent.setup();
      stubClipboard();
      const { report, wrapper } = notices();
      render(
        <DocumentMenu
          path="Plan.md"
          workspaceId="ws-1"
          suggestedName="Plan"
          getMarkdown={() => MARKDOWN}
        />,
        { wrapper },
      );
      const failure = new Error("clipboard refused");
      writeText.mockImplementationOnce(() => Promise.reject(failure));
      await user.click(screen.getByTestId("document-menu-trigger"));
      await user.click(screen.getByTestId("document-menu-item-copy-markdown"));
      await act(async () => {});
      expect(screen.getByTestId("document-menu-item-copy-markdown").textContent).toBe(
        "Could not copy",
      );
      expect(report).toHaveBeenCalledExactlyOnceWith({
        message: "dohc could not copy Plan as Markdown.",
        cause: failure,
        retry: expect.any(Function),
        identity: expect.stringMatching(/^copy-markdown:/),
        target: { to: "file", path: "Plan.md" },
      });
    });
  });

  it("copies the exact current markdown to the clipboard and shows quiet confirmation", async () => {
    const user = userEvent.setup();
    renderMenu();
    stubClipboard();
    await user.click(screen.getByTestId("document-menu-trigger"));

    const written = nextClipboardWrite();
    await user.click(screen.getByTestId("document-menu-item-copy-markdown"));

    expect(await written).toBe(MARKDOWN);
    // Lets the component's own `await` chain finish and React repaint. No
    // polling and no timeout: the queued work is microtask-bound, so this
    // does not depend on elapsed time.
    await act(async () => {});
    expect(screen.getByText("Copied")).toBeTruthy();
  });

  it("exports as HTML through the bridge with the rendered document and closes the menu", async () => {
    const user = userEvent.setup();
    renderMenu();
    await user.click(screen.getByTestId("document-menu-trigger"));

    const exported = nextExport();
    await user.click(screen.getByTestId("document-menu-item-export-html"));

    const call = await exported;
    expect(exportDocumentFile).toHaveBeenCalledTimes(1);
    expect(call.workspaceId).toBe("ws-1");
    expect(call.suggestedName).toBe("Plan");
    expect(call.kind).toBe("html");
    expect(call.content).toContain("<!doctype html>");
    expect(call.content).toContain("Plan");
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("refuses to copy or export a document it cannot serialize", async () => {
    const user = userEvent.setup();
    stubClipboard();
    render(
      <DocumentMenu
        path="Plan.md"
        workspaceId="ws-1"
        suggestedName="Plan"
        getMarkdown={() => null}
      />,
    );

    await user.click(screen.getByTestId("document-menu-trigger"));
    await user.click(screen.getByTestId("document-menu-item-copy-markdown"));
    // Same settle the copy test uses: let the component's own await chain
    // finish and React repaint before reading the label.
    await act(async () => {});
    const copyItem = screen.getByTestId("document-menu-item-copy-markdown");
    expect(
      copyItem.textContent,
      "fall back to the empty cache -> 'Copied', and the clipboard holds nothing.",
    ).toBe("Document not open");
    // The label states the fact; the next step is stated in the menu's status
    // line, because an inline label that swaps for 1.2s has no room for it.
    // It was a tooltip, and a keyboard user never saw it: focus stays on the
    // role="menu" container, so the item's title never presents.
    const status = screen.getByTestId("document-menu-status");
    expect(status.getAttribute("role")).toBe("status");
    expect(status.textContent).toBe("You can copy this document when it opens.");
    expect(copyItem.getAttribute("title")).toBeNull();
    expect(writeText).not.toHaveBeenCalled();

    await user.click(screen.getByTestId("document-menu-item-export-markdown"));
    await act(async () => {});
    // One label, on the item the user just clicked. There is one timer, so a
    // second refusal inside its window retires the first item's label as it
    // replaces the timer — otherwise the copy item keeps its refusal with
    // nothing left to clear it.
    expect(screen.getAllByText("Document not open")).toHaveLength(1);
    const exportItem = screen.getByTestId("document-menu-item-export-markdown");
    expect(exportItem.textContent).toBe("Document not open");
    expect(screen.getByTestId("document-menu-status").textContent).toBe(
      "You can export this document when it opens.",
    );
    expect(
      exportDocumentFile,
      "the same fallback -> a .md file containing one newline, written as if it were the user's document.",
    ).not.toHaveBeenCalled();
  });

  it("ignores a clipboard write that settles after a later action answered", async () => {
    const user = userEvent.setup();
    stubClipboard();
    const write = deferredWrite();
    writeText.mockImplementationOnce(() => write.promise);
    let markdown: string | null = MARKDOWN;
    render(
      <DocumentMenu
        path="Plan.md"
        workspaceId="ws-1"
        suggestedName="Plan"
        getMarkdown={() => markdown}
      />,
    );

    await user.click(screen.getByTestId("document-menu-trigger"));
    await user.click(screen.getByTestId("document-menu-item-copy-markdown"));
    expect(writeText).toHaveBeenCalledTimes(1);

    markdown = null;
    await user.click(screen.getByTestId("document-menu-item-export-markdown"));
    await act(async () => {});
    expect(screen.getByTestId("document-menu-status").textContent).toBe(
      "You can export this document when it opens.",
    );

    await act(async () => {
      write.resolve();
      await write.promise;
    });

    expect(
      screen.getByTestId("document-menu-status").textContent,
      "let it speak -> the instruction is erased, the export item reads 'Copied', and the menu closes 1.2s later.",
    ).toBe("You can export this document when it opens.");
    expect(screen.getByTestId("document-menu-item-export-markdown").textContent).toBe(
      "Document not open",
    );
    expect(screen.queryByText("Copied")).toBeNull();
    await waitFor(() =>
      expect(screen.getByTestId("document-menu-item-export-markdown").textContent).toBe(
        "Export as Markdown…",
      ),
    );
    expect(screen.queryByRole("menu")).not.toBeNull();
  });

  describe("a write that settles after the menu closed", () => {
    it("offers a retry that copies the document as it is now and reports only a failure", async () => {
      const user = userEvent.setup();
      stubClipboard();
      const { report, clear, wrapper } = notices();
      let markdown: string | null = MARKDOWN;
      render(
        <DocumentMenu
          path="Plan.md"
          workspaceId="ws-1"
          suggestedName="Plan"
          getMarkdown={() => markdown}
        />,
        { wrapper },
      );
      const write = deferredWrite();
      writeText.mockImplementationOnce(() => write.promise);
      await user.click(screen.getByTestId("document-menu-trigger"));
      await user.click(screen.getByTestId("document-menu-item-copy-markdown"));
      await user.keyboard("{Escape}");
      await act(async () => {
        write.reject(new Error("clipboard refused"));
        await write.promise.catch(() => undefined);
      });
      const { retry, identity } = report.mock.calls[0]![0];

      markdown = "# Revised\n";
      const copied = nextClipboardWrite();
      await act(async () => retry?.());
      expect(await copied).toBe("# Revised\n");
      expect(report).toHaveBeenCalledTimes(1);
      expect(clear).toHaveBeenCalledExactlyOnceWith(identity);
      expect(screen.queryByRole("menu")).toBeNull();

      const refusal = new Error("clipboard refused again");
      writeText.mockImplementationOnce(() => Promise.reject(refusal));
      await act(async () => retry?.());
      expect(report).toHaveBeenCalledTimes(2);
      expect(report).toHaveBeenLastCalledWith(
        expect.objectContaining({
          message: "dohc could not copy Plan as Markdown.",
          cause: refusal,
          identity,
        }),
      );

      markdown = null;
      await act(async () => retry?.());
      expect(report).toHaveBeenCalledTimes(3);
      expect(report).toHaveBeenLastCalledWith(
        expect.objectContaining({
          message: "dohc could not copy Plan as Markdown because it is not open.",
          identity,
        }),
      );
      expect(writeText).toHaveBeenCalledTimes(3);
    });

    it("retries only the note its notice names, after a switch to another note", async () => {
      const user = userEvent.setup();
      stubClipboard();
      const { report, clear, wrapper } = notices();
      const openPlan = vi.fn();
      const menu = (key: string, name: string, markdown: string) => (
        <DocumentMenu
          workspaceId="ws-1"
          path={`${key}/${name}.md`}
          documentKey={key}
          suggestedName={name}
          getMarkdown={() => markdown}
          onOpen={key === "a" ? openPlan : undefined}
        />
      );
      const view = render(menu("a", "Plan", MARKDOWN), { wrapper });
      writeText.mockImplementationOnce(() => Promise.reject(new Error("clipboard refused")));
      await user.click(screen.getByTestId("document-menu-trigger"));
      await user.click(screen.getByTestId("document-menu-item-copy-markdown"));
      await act(async () => {});
      const first = report.mock.calls[0]![0];
      expect(first.message).toBe("dohc could not copy Plan as Markdown.");
      writeText.mockClear();

      view.rerender(menu("b", "Budget", "# Budget\n"));
      await act(async () => first.retry?.());
      expect(writeText).not.toHaveBeenCalled();
      const notOpen = report.mock.calls[1]![0];
      expect(notOpen).toEqual(
        expect.objectContaining({
          message: "dohc could not copy Plan as Markdown because it is not open.",
          identity: first.identity,
          target: { to: "file", path: "a/Plan.md" },
          action: expect.objectContaining({ label: "Open note" }),
        }),
      );
      notOpen.action?.run();
      expect(openPlan).toHaveBeenCalledOnce();

      view.unmount();
      render(menu("a", "Plan", "# Plan, revised\n"), { wrapper });
      const copied = nextClipboardWrite();
      await act(async () => notOpen.retry?.());
      expect(await copied).toBe("# Plan, revised\n");
      expect(writeText).toHaveBeenCalledExactlyOnceWith("# Plan, revised\n");
      expect(clear).toHaveBeenLastCalledWith(first.identity);
    });
  });

  it("finishes a Markdown export when the menu closes during serialization", async () => {
    const user = userEvent.setup();
    stubClipboard();
    let finish!: (text: string) => void;
    const pending = new Promise<string>((resolve) => {
      finish = resolve;
    });
    render(
      <DocumentMenu
        path="Plan.md"
        workspaceId="ws-1"
        suggestedName="Plan"
        getMarkdown={() => pending}
      />,
    );
    await user.click(screen.getByTestId("document-menu-trigger"));
    await user.click(screen.getByTestId("document-menu-item-export-markdown"));
    await user.keyboard("{Escape}");
    await act(async () => {
      finish(MARKDOWN);
      await pending;
    });
    expect(exportDocumentFile).toHaveBeenCalledWith(expect.objectContaining({ content: MARKDOWN }));
    expect(screen.queryByRole("menu")).toBeNull();
  });
});
