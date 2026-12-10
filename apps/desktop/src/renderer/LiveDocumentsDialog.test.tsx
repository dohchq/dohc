// @vitest-environment jsdom
import { liveStopError, liveStopWaitingError } from "../ipc/liveEditingStop";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { deferred } from "../testing/deferred";
import {
  LiveDocumentsDialog,
  type LiveDocumentPage,
  type LiveDocumentRow,
  type LiveDocumentStopResult,
  type LiveRefusalPage,
  type LiveRefusalRow,
  type LiveStopWaitingNotice,
} from "./LiveDocumentsDialog";
import { formatShortTime } from "./time";

function row(path: string, overrides: Partial<LiveDocumentRow> = {}): LiveDocumentRow {
  return { path, objectId: `object:${path}`, status: "ready", canResume: false, ...overrides };
}

function page(documents: LiveDocumentRow[], nextCursor: string | null = null): LiveDocumentPage {
  return { documents, nextCursor };
}

function refusal(shareId: string, paths: string[] = [`${shareId}.md`]): LiveRefusalRow {
  return {
    shareId,
    paths,
    code: "quota_exceeded",
    message: "Service host enrollment capacity is full.",
  };
}

function refusalPage(
  refusals: LiveRefusalRow[],
  nextCursor: string | null = null,
): LiveRefusalPage {
  return { refusals, nextCursor };
}

function harness() {
  return {
    load: vi.fn((workspaceId: string, retiredAfter?: string) => Promise.resolve(page([]))),
    stop: vi.fn(
      (workspaceId: string, path: string, objectId: string): Promise<LiveDocumentStopResult> =>
        Promise.resolve({ keptEdits: "none" }),
    ),
    onStopped: vi.fn((path: string, keptEdits: "recovered" | "kept") => {}),
    resume: vi.fn((workspaceId: string, path: string) => Promise.resolve()),
    loadRefusals: vi.fn((workspaceId: string, after?: string) => Promise.resolve(refusalPage([]))),
    retryRefusal: vi.fn((workspaceId: string, shareId: string) => Promise.resolve()),
    onClose: vi.fn(),
    onError: vi.fn(
      (
        message: string,
        error: unknown,
        retry: () => boolean,
        waiting?: LiveStopWaitingNotice,
      ) => {},
    ),
    saveRecoveryCopy: vi.fn(async (workspaceId: string, path: string, incident?: string) => {}),
    readKeptEdits: vi.fn(async (workspaceId: string, objectId: string, incident: string) => {}),
    makeCopy: vi.fn(async (workspaceId: string, path: string) => {}),
  };
}

function actions(path: string): string[] {
  return within(screen.getByTestId(`live-document-row-${path}`))
    .queryAllByRole("button")
    .map((button) => button.textContent);
}

it("shows a document whose live start keeps failing, with the server's reason to copy, Resume and Stop", async () => {
  const h = harness(),
    user = userEvent.setup();
  const since = "2026-11-13T01:00:00.000Z";
  h.load.mockResolvedValue(
    page([
      row("docs/failing.md", {
        status: "unavailable",
        reason: "live-start-failing",
        failure: { word: "engine-refused", since },
        canResume: true,
      }),
    ]),
  );
  render(<LiveDocumentsDialog workspaceId="ws-1" {...h} />);
  const failing = await screen.findByTestId("live-document-row-docs/failing.md");
  expect(failing.children[1]?.textContent).toBe("Cannot start");
  expect(
    within(failing).getByText(
      "The server could not start live editing for this page and keeps trying. Your edits in dohc still sync, but others cannot edit it live until it starts.",
    ),
  ).toBeDefined();
  const line = `Server's reason: engine-refused, since ${formatShortTime(Date.parse(since))}`;
  expect(within(failing).getByText(line)).toBeDefined();
  await user.click(within(failing).getByRole("button", { name: "Copy the server's reason" }));
  expect(await navigator.clipboard.readText()).toBe(line);
  expect(actions("docs/failing.md").filter((name) => name?.endsWith("live editing"))).toEqual([
    "Resume live editing",
    "Stop live editing",
  ]);
  await user.click(
    within(failing).getByRole("button", { name: "Resume live editing for docs/failing.md" }),
  );
  expect(h.resume).toHaveBeenCalledWith("ws-1", "docs/failing.md");
});

function paths(): string[] {
  return screen
    .getAllByTestId(/^live-document-row-/)
    .map((element) => element.getAttribute("data-testid")!);
}

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("LiveDocumentsDialog", () => {
  it("keeps an edits-pending Stop in its Live row, focuses Try again, and stops on retry", async () => {
    const h = harness(),
      stopping = deferred<LiveDocumentStopResult>();
    h.load
      .mockResolvedValueOnce(page([row("a.md")]))
      .mockResolvedValue(page([row("a.md", { status: "retired", canResume: true })]));
    h.stop.mockReturnValueOnce(stopping.promise);
    render(<LiveDocumentsDialog workspaceId="ws" {...h} />);
    fireEvent.click(await screen.findByRole("button", { name: "Stop live editing for a.md" }));
    const live = screen.getByTestId("live-document-row-a.md");
    expect(screen.getByRole("status").textContent).toBe("Stopping live editing for a.md…");
    expect(within(live).getAllByText("Stopping live editing…")).toHaveLength(1);
    expect(within(live).queryByText("Stopping live editing for a.md…")).toBeNull();
    expect(screen.getByRole("status").firstElementChild?.className).toBe("sr-only");
    expect(
      within(live)
        .getAllByRole("button")
        .every((button) => (button as HTMLButtonElement).disabled),
    ).toBe(true);
    await act(async () => stopping.reject(liveStopError({ code: "edits-pending" })));
    const retry = await screen.findByRole("button", {
      name: "Try again to stop live editing for a.md",
    });
    expect(document.activeElement).toBe(retry);
    expect(live.children[1]?.textContent).toBe("Live");
    expect(live.textContent).toContain(
      "Live editing did not stop. The server has not finished applying edits to this document.",
    );
    expect(actions("a.md")).toEqual(["Try again"]);
    expect(h.onError).not.toHaveBeenCalled();
    fireEvent.click(retry);
    await vi.waitFor(() => expect(h.stop).toHaveBeenCalledTimes(2));
    expect(h.stop.mock.lastCall).toEqual(["ws", "a.md", "object:a.md"]);
    await vi.waitFor(() =>
      expect(screen.getByTestId("live-document-row-a.md").children[1]?.textContent).toBe("Stopped"),
    );
    expect(
      screen.queryByText(
        "Live editing did not stop. The server has not finished applying edits to this document.",
      ),
    ).toBeNull();
  });
  it("reports a Stop with no answer through Notices by its error name, with its title and document, and keeps its retry available", async () => {
    const h = harness();
    h.load.mockResolvedValue(page([row("a.md")]));
    // As it crosses Electron's IPC, which keeps only the name and message.
    const error = new Error(
      `Error invoking remote method 'stopOwnerLiveDocument': ${String(liveStopWaitingError(new Error("fetch failed")))}`,
    );
    h.stop.mockRejectedValueOnce(error);
    render(<LiveDocumentsDialog workspaceId="ws" {...h} />);
    fireEvent.click(await screen.findByRole("button", { name: "Stop live editing for a.md" }));
    await vi.waitFor(() => expect(h.onError).toHaveBeenCalledTimes(1));
    const [message, reported, retry, waiting] = h.onError.mock.calls[0]!;
    expect([message, reported, waiting]).toEqual([
      "dohc is waiting for the server to stop live editing and will keep trying.",
      error,
      { title: "Stopping live editing for a.md", objectId: "object:a.md" },
    ]);
    expect(retry()).toBe(true);
    await vi.waitFor(() => expect(h.stop).toHaveBeenCalledTimes(2));
  });

  it("drops stale errors and retired retry actions after a workspace switch", async () => {
    const h = harness();
    h.load.mockRejectedValueOnce(new Error("old failure"));
    const view = render(<LiveDocumentsDialog workspaceId="ws-a" {...h} />);
    await vi.waitFor(() => expect(h.onError).toHaveBeenCalledTimes(1));
    const oldRetry = h.onError.mock.calls[0]![2];
    const late = deferred<LiveDocumentPage>();
    h.load.mockReturnValueOnce(late.promise);
    view.rerender(<LiveDocumentsDialog workspaceId="ws-b" {...h} />);
    view.rerender(<LiveDocumentsDialog workspaceId="ws-c" {...h} />);
    await act(async () => late.reject(new Error("stale failure")));
    expect(h.onError).toHaveBeenCalledTimes(1);
    expect(oldRetry()).toBe(false);
  });

  it("makes a copy of a held file, once at a time, says what it leaves out, and offers none once it stopped", async () => {
    const h = harness();
    const made = deferred<void>();
    h.makeCopy.mockReturnValueOnce(made.promise);
    h.load.mockResolvedValue(
      page([
        row("docs/held.md", {
          status: "unavailable",
          reason: "conflict-parent-withheld",
          canResume: false,
        }),
        // Its kept edits have a recovery copy, so a copy of the file loses nothing.
        row("docs/held-2.md", {
          status: "unavailable",
          reason: "conflict-parent-withheld",
          canResume: false,
          quarantine: "copied",
          storedOn: "server",
          incident: "kept-2",
        }),
        row("docs/held-stopped.md", { status: "retired", reason: "conflict-parent-withheld" }),
        // A copy of the file leaves out these kept edits.
        row("docs/held-kept.md", {
          status: "unavailable",
          reason: "conflict-parent-withheld",
          canResume: false,
          quarantine: "paused",
          storedOn: "this-computer",
          incident: "kept-3",
        }),
      ]),
    );
    render(<LiveDocumentsDialog workspaceId="ws-1" {...h} />);
    const copy = await screen.findByRole("button", { name: "Make a copy of docs/held.md" });
    const other = screen.getByRole("button", { name: "Make a copy of docs/held-2.md" });

    await userEvent.click(copy);
    expect(h.makeCopy).toHaveBeenCalledExactlyOnceWith("ws-1", "docs/held.md");
    expect(copy.textContent).toBe("Making a copy…");
    expect((copy as HTMLButtonElement).disabled).toBe(true);
    expect((other as HTMLButtonElement).disabled).toBe(true);
    await userEvent.click(other);
    expect(h.makeCopy).toHaveBeenCalledTimes(1);
    await act(async () => made.resolve());
    expect(copy.textContent).toBe("Make a copy");
    expect((copy as HTMLButtonElement).disabled).toBe(false);
    expect((other as HTMLButtonElement).disabled).toBe(false);

    const text = (path: string) => screen.getByTestId(`live-document-row-${path}`).textContent;
    expect(actions("docs/held-stopped.md")).not.toContain("Make a copy");
    expect(text("docs/held-stopped.md")).not.toContain("A copy of it can go live");
    // Saving a recovery copy doesn't clear edits kept on this computer, so the row
    // keeps its copy and says what it leaves out.
    expect(actions("docs/held-kept.md")).toEqual(
      expect.arrayContaining(["Save recovery copy", "Make a copy"]),
    );
    const leavesOut = "A copy of it can go live, but it leaves out your kept edits.";
    expect(text("docs/held-kept.md")).toContain(leavesOut);
    expect(text("docs/held-2.md")).toContain("A copy of it can go live.");
    expect(text("docs/held-2.md")).not.toContain(leavesOut);
    expect(text("docs/held.md")).not.toContain(leavesOut);
  });

  it("blocks a second action while one is running", async () => {
    const h = harness();
    h.load.mockResolvedValueOnce(page([row("docs/a.md")]));
    const stopping = deferred<LiveDocumentStopResult>();
    h.stop.mockReturnValueOnce(stopping.promise);
    const user = userEvent.setup();
    render(<LiveDocumentsDialog workspaceId="ws-1" {...h} />);

    await screen.findByTestId("live-document-row-docs/a.md");
    const stopButton = screen.getByRole("button", {
      name: "Stop live editing for docs/a.md",
    });
    await user.click(stopButton);

    expect(screen.getByRole("status").textContent).toBe("Stopping live editing for docs/a.md…");
    expect((stopButton as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByTestId("live-documents-reload") as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(stopButton);
    fireEvent.click(screen.getByTestId("live-documents-reload"));

    expect(h.stop).toHaveBeenCalledTimes(1);
    expect(h.load).toHaveBeenCalledTimes(1);
    await act(async () => {
      stopping.resolve({ keptEdits: "none" });
      await stopping.promise;
    });
    expect(h.load).toHaveBeenCalledTimes(2);
  });

  it("never paints a load that finished after the workspace changed", async () => {
    const h = harness();
    const first = deferred<LiveDocumentPage>();
    const second = deferred<LiveDocumentPage>();
    h.load.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    const view = render(<LiveDocumentsDialog workspaceId="ws-a" {...h} />);

    view.rerender(<LiveDocumentsDialog workspaceId="ws-b" {...h} />);
    expect(h.load).toHaveBeenNthCalledWith(2, "ws-b", undefined);
    await act(async () => {
      first.resolve(page([row("docs/a-only.md")]));
      await first.promise;
    });

    expect(screen.queryByTestId("live-document-row-docs/a-only.md")).toBeNull();
    await act(async () => {
      second.resolve(page([row("docs/b-only.md")]));
      await second.promise;
    });
    expect(paths()).toEqual(["live-document-row-docs/b-only.md"]);
  });

  describe("refused shares", () => {
    it("does not display or copy arbitrary server text", async () => {
      const h = harness();
      h.loadRefusals.mockResolvedValueOnce(
        refusalPage([
          {
            ...refusal("share-1"),
            code: "bad_request",
            message: "Authorization: Bearer private-token",
          },
        ]),
      );
      const user = userEvent.setup();
      render(<LiveDocumentsDialog workspaceId="ws-1" {...h} />);
      const rowEl = await screen.findByTestId("live-refusal-row-share-1");
      expect(rowEl.textContent).toContain(
        "The server could not turn on live editing for this share.",
      );
      expect(rowEl.textContent).not.toContain("private-token");
      await user.click(within(rowEl).getByRole("button", { name: "Copy details for share-1.md" }));
      const copied = await navigator.clipboard.readText();
      expect(copied).toContain("Reason code: bad_request");
      expect(copied).not.toContain("private-token");
    });

    it("drops a retry and its refresh when the workspace changes mid-flight", async () => {
      const h = harness();
      h.load.mockResolvedValue(page([row("docs/a.md")]));
      h.loadRefusals.mockResolvedValueOnce(refusalPage([refusal("share-1", ["docs/a.md"])]));
      const retrying = deferred();
      h.retryRefusal.mockReturnValueOnce(retrying.promise);
      const user = userEvent.setup();
      const view = render(<LiveDocumentsDialog workspaceId="ws-a" {...h} />);

      await screen.findByTestId("live-refusal-row-share-1");
      await user.click(screen.getByRole("button", { name: "Retry live editing for docs/a.md" }));
      view.rerender(<LiveDocumentsDialog workspaceId="ws-b" {...h} />);
      await act(async () => {
        retrying.resolve();
        await retrying.promise;
      });

      expect(h.retryRefusal).toHaveBeenCalledWith("ws-a", "share-1");
      expect(h.load).toHaveBeenCalledTimes(2);
      expect(h.load).toHaveBeenNthCalledWith(2, "ws-b", undefined);
      expect(h.loadRefusals).toHaveBeenCalledTimes(2);
      expect(screen.queryByTestId("live-refusal-row-share-1")).toBeNull();
      expect(h.onError).not.toHaveBeenCalled();
    });
  });

  describe("edits the server refused", () => {
    it("offers Try again and a recovery copy for edits a Stop took but could not write", async () => {
      const h = harness();
      h.load.mockResolvedValue(
        page([
          row("docs/a.md", { status: "retired", quarantine: "not-written", objectId: "object-a" }),
        ]),
      );
      h.stop.mockResolvedValueOnce({ keptEdits: "recovered" });
      render(<LiveDocumentsDialog workspaceId="ws" {...h} />);
      const kept = await screen.findByTestId("live-document-row-docs/a.md");
      expect(within(kept).getByText("Stopped")).toBeTruthy();
      expect(kept.textContent).toContain(
        "When live editing stopped, dohc kept your unsent edits but could not write them to your file. Save a recovery copy to get them back.",
      );
      expect(actions("docs/a.md")).toEqual(["Try again", "Save recovery copy"]);
      await userEvent.setup().click(
        within(kept).getByRole("button", {
          name: "Try again to write your kept edits to docs/a.md",
        }),
      );
      await vi.waitFor(() =>
        expect(h.onStopped).toHaveBeenCalledExactlyOnceWith("docs/a.md", "recovered"),
      );
      // Try again names the row's document: another document may now have its path.
      expect(h.stop).toHaveBeenCalledExactlyOnceWith("ws", "docs/a.md", "object-a", {
        objectId: "object-a",
        recovery: "not-written",
      });
    });
  });
});

it("focuses the withheld conflict cause once after Stop refuses, without retry or Resume", async () => {
  const h = harness();
  h.load.mockResolvedValue(
    page([row("held.md", { status: "unavailable", reason: "conflict-parent-withheld" })]),
  );
  h.stop.mockRejectedValueOnce(liveStopError({ code: "edits-pending" }));
  render(<LiveDocumentsDialog workspaceId="ws" {...h} />);
  fireEvent.click(await screen.findByRole("button", { name: "Stop live editing for held.md" }));
  const words =
    "Live editing did not stop. A conflict in this file was resolved, so live editing cannot resume for it. People with the link can still read the last shared version. You can keep editing it in dohc, but your edits may not reach them.";
  const note = await screen.findByText(words);
  const live = screen.getByTestId("live-document-row-held.md");
  expect(document.activeElement).toBe(note);
  expect(live.children[1]?.textContent).toBe("Cannot resume");
  expect(live.querySelectorAll("p")).toHaveLength(1);
  expect(actions("held.md")).toEqual([]);
});
