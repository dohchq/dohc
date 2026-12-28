// @vitest-environment jsdom
import { act, cleanup, configure, renderHook, waitFor } from "@testing-library/react";
import { createElement, type ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  ActOnPrivateDraftResult,
  CloudSessionChangedEvent,
  ListPrivateDraftsResult,
  PrivateDraft,
} from "../../ipc/bridgeContract";
import { WorkspaceSessionProvider } from "../workspace/workspaceSession";
import { usePrivateDraftNotices } from "./usePrivateDraftNotices";
import { useShellError } from "./useShellError";

configure({ asyncUtilTimeout: 10_000 });
vi.setConfig({ testTimeout: 20_000 });

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const draft = (id: string, path: string, keptAtMs = 1): PrivateDraft => ({
  id,
  version: JSON.stringify([path, keptAtMs]),
  path,
  keptAtMs,
  bytes: 2048,
});

function deferred<Value>() {
  let resolve!: (value: Value) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<Value>((done, failed) => {
    resolve = done;
    reject = failed;
  });
  return { promise, resolve, reject };
}

function harness(initial: PrivateDraft[]) {
  const kept = { drafts: initial };
  let session: ((event: CloudSessionChangedEvent) => void) | null = null;
  const list = vi.fn(async (_input: { workspaceId: string }): Promise<ListPrivateDraftsResult> => ({
    drafts: kept.drafts,
  }));
  const run = vi.fn(
    async (_input: {
      workspaceId: string;
      id: string;
      action: string;
    }): Promise<ActOnPrivateDraftResult> => ({ status: "saved" }),
  );
  vi.stubGlobal("dohcDesktop", {
    listPrivateDrafts: list,
    actOnPrivateDraft: run,
    onCloudSessionChanged: (listener: typeof session) => {
      session = listener;
      return () => {
        session = null;
      };
    },
  });
  const props = {
    workspaceId: "ws-a",
    rootPath: "/a",
    enabled: true,
    sessionKey: "ice" as string | null,
    sync: "on" as const,
    lastSyncedAtMs: 1,
  };
  // The shell's provider moves to the workspace in the same render.
  let shownWorkspace = props.workspaceId;
  const wrapper = ({ children }: { children: ReactNode }) =>
    createElement(WorkspaceSessionProvider, { workspaceId: shownWorkspace }, children);
  const view = renderHook(
    (input: typeof props) => {
      const errors = useShellError(input.workspaceId);
      const refresh = usePrivateDraftNotices({
        ...input,
        reportShellFailure: errors.reportShellFailure,
        clearIdentity: errors.clearIdentity,
        clearKind: errors.clearKind,
      });
      return { ...errors, refresh };
    },
    { initialProps: props, wrapper },
  );
  const errors = () => view.result.current.shellErrors;
  const row = (path: string) =>
    errors().find((error) => error.title === `Kept your version of ${path}`);
  return {
    kept,
    list,
    run,
    errors,
    row,
    shown: async (path: string) => {
      await waitFor(() => expect(row(path)).toBeDefined());
      return row(path)!;
    },
    press: (path: string, index = 0) =>
      act(() => view.result.current.runShellErrorAction(row(path)!.id, index)),
    refresh: () => act(() => view.result.current.refresh()),
    retry: (id: string) => act(() => view.result.current.retryShellError(id)),
    tell: (sessionKey: string | null, phase: "changing" | "ready") =>
      act(() => session?.({ sessionKey, phase, settled: phase === "ready" })),
    rerender: (next: Partial<typeof props>) => {
      shownWorkspace = next.workspaceId ?? props.workspaceId;
      view.rerender({ ...props, ...next });
    },
  };
}

const settle = () => act(async () => await new Promise((done) => setTimeout(done, 20)));

describe("usePrivateDraftNotices", () => {
  it("never transfers a click to another draft with identical name, time and size", async () => {
    const first = { ...draft("id-1", "notes/a.md"), version: "original" };
    const replacement = { ...first, id: "id-2", version: "different" };
    const h = harness([first]);
    await h.shown(first.path);
    h.kept.drafts = [replacement];
    h.press(first.path, 1);
    await waitFor(() =>
      expect(h.errors().some((row) => row.message.includes("no longer listed"))).toBe(true),
    );
    expect(h.run).not.toHaveBeenCalled();
  });

  it("saves in one press with a freshly listed id, keeps the row, and names the copy saved", async () => {
    const h = harness([draft("id-1", "notes/a.md")]);
    const row = await h.shown("notes/a.md");
    expect(row.seen).toBe(false);
    expect(row.noDismiss).toBe(true);
    expect(row.rows?.[0]).toContain("2 KB");
    expect(row.action?.label).toBe("Save As…");
    expect(row.action?.additional?.map(({ label }) => label)).toEqual(["Discard…"]);

    h.kept.drafts = [draft("id-2", "notes/a.md")];
    h.press("notes/a.md");
    await waitFor(() =>
      expect(h.errors().map(({ message }) => message)).toContain(
        "Saved a copy of your version of notes/a.md. dohc still keeps the original until you discard it.",
      ),
    );
    expect(h.run).toHaveBeenCalledExactlyOnceWith({
      workspaceId: "ws-a",
      id: "id-2",
      action: "saveAs",
    });
    // The same row, not a new one with a new toast.
    expect(h.row("notes/a.md")?.id).toBe(row.id);
    expect(h.row("notes/a.md")?.action?.busy).toBeUndefined();
  });

  it("removes the row once main discards, and leaves it when the person cancels", async () => {
    const h = harness([draft("id-1", "a.md")]);
    await h.shown("a.md");
    h.run.mockResolvedValueOnce({ status: "cancelled" });
    h.press("a.md", 1);
    await waitFor(() => expect(h.list).toHaveBeenCalledTimes(3));
    await settle();
    expect(h.errors()).toHaveLength(1);

    h.run.mockImplementationOnce(async () => {
      h.kept.drafts = [];
      return { status: "discarded" };
    });
    h.press("a.md", 1);
    await waitFor(() =>
      expect(h.errors().map(({ message }) => message)).toEqual([
        "Discarded your kept version of a.md.",
      ]),
    );
    expect(h.run).toHaveBeenLastCalledWith({ workspaceId: "ws-a", id: "id-1", action: "discard" });
  });

  it("waits for an open dialog before it lists again, and runs one action per row", async () => {
    const h = harness([draft("id-1", "a.md")]);
    await h.shown("a.md");
    const dialog = deferred<ActOnPrivateDraftResult>();
    h.run.mockReturnValueOnce(dialog.promise);
    h.press("a.md");
    await waitFor(() => expect(h.run).toHaveBeenCalledOnce());
    expect(h.row("a.md")?.action?.busy).toBe(0);
    const listed = h.list.mock.calls.length;
    h.refresh();
    h.press("a.md", 1);
    await settle();
    expect(h.list).toHaveBeenCalledTimes(listed);
    expect(h.run).toHaveBeenCalledOnce();
    dialog.resolve({ status: "cancelled" });
    await waitFor(() => expect(h.row("a.md")?.action?.busy).toBeUndefined());
    await waitFor(() => expect(h.list.mock.calls.length).toBeGreaterThan(listed));
  });

  it.each([
    ["an uncertain answer", () => Promise.resolve({ status: "uncertain" as const })],
    ["a failed call", () => Promise.reject(new Error("The disk went away."))],
  ])("says to check the folder after %s, with no Try again", async (_name, answer) => {
    const h = harness([draft("id-1", "a.md")]);
    await h.shown("a.md");
    h.run.mockImplementationOnce(answer);
    h.press("a.md");
    await waitFor(() =>
      expect(h.errors().map(({ title }) => title)).toContain("Check whether your copy was saved"),
    );
    const told = h.errors().find(({ title }) => title === "Check whether your copy was saved")!;
    expect(told.retry).toBeNull();
    expect(told.message).toContain("Look in the folder you chose");
    expect(h.run).toHaveBeenCalledOnce();
  });

  it("does nothing when the version is no longer listed", async () => {
    const h = harness([draft("id-1", "a.md")]);
    await h.shown("a.md");
    h.kept.drafts = [];
    h.press("a.md", 1);
    await waitFor(() => expect(h.errors()[0]?.message).toContain("no longer listed"));
    expect(h.run).not.toHaveBeenCalled();
    expect(h.row("a.md")).toBeUndefined();
  });

  it("clears every path when the person signs out, and drops an answer that arrives later", async () => {
    const h = harness([draft("id-1", "secret-plan.md"), draft("id-2", "b.md")]);
    await h.shown("secret-plan.md");
    const dialog = deferred<ActOnPrivateDraftResult>();
    h.press("b.md");
    await waitFor(() =>
      expect(h.errors().some(({ message }) => message.startsWith("Saved a copy"))).toBe(true),
    );
    await settle();
    h.run.mockReturnValueOnce(dialog.promise);
    h.press("secret-plan.md");
    await waitFor(() => expect(h.run).toHaveBeenCalledTimes(2));

    h.kept.drafts = [];
    h.tell(null, "changing");
    expect(h.errors()).toEqual([]);
    const listed = h.list.mock.calls.length;
    h.refresh();
    dialog.resolve({ status: "saved" });
    await settle();
    expect(h.errors()).toEqual([]);
    expect(h.list).toHaveBeenCalledTimes(listed);

    h.tell(null, "ready");
    await waitFor(() => expect(h.list).toHaveBeenCalledTimes(listed + 1));
    expect(h.errors()).toEqual([]);
  });

  it("never shows a list asked for under the account before", async () => {
    const h = harness([]);
    await waitFor(() => expect(h.list).toHaveBeenCalledOnce());
    await settle();
    const late = deferred<ListPrivateDraftsResult>();
    h.list.mockReturnValueOnce(late.promise);
    h.refresh();
    await waitFor(() => expect(h.list).toHaveBeenCalledTimes(2));
    h.tell("sam", "changing");
    h.tell("sam", "ready");
    late.resolve({ drafts: [draft("id-1", "secret-plan.md")] });
    await waitFor(() => expect(h.list).toHaveBeenCalledTimes(3));
    await settle();
    expect(h.errors()).toEqual([]);
  });

  it("keeps its rows while the same account renews its session", async () => {
    const h = harness([draft("id-1", "a.md")]);
    const row = await h.shown("a.md");
    h.tell("ice", "changing");
    expect(h.row("a.md")?.id).toBe(row.id);
    h.tell("ice", "ready");
    h.rerender({ sessionKey: null });
    h.rerender({ sessionKey: "ice" });
    await settle();
    expect(h.row("a.md")?.id).toBe(row.id);
  });

  it("clears its rows for another workspace, a moved folder and a stopped workspace", async () => {
    const h = harness([draft("id-1", "a.md")]);
    for (const next of [{ workspaceId: "ws-b" }, { rootPath: "/moved" }, { enabled: false }]) {
      h.rerender({});
      await h.shown("a.md");
      const late = deferred<ListPrivateDraftsResult>();
      h.list.mockReturnValue(late.promise);
      h.rerender(next);
      expect(h.errors()).toEqual([]);
      h.list.mockImplementation(async () => ({ drafts: h.kept.drafts }));
      h.rerender({ enabled: false });
      late.resolve({ drafts: h.kept.drafts });
      await settle();
      expect(h.errors()).toEqual([]);
    }
  });

  it("reads again after a sync pass, and tells of several versions in one toast without paths", async () => {
    const h = harness([]);
    await waitFor(() => expect(h.list).toHaveBeenCalledOnce());
    h.kept.drafts = [draft("id-1", "a.md"), draft("id-2", "a.md", 2)];
    h.rerender({ lastSyncedAtMs: 2 });
    await waitFor(() => expect(h.errors()).toHaveLength(3));
    const toasts = h.errors().filter(({ seen }) => !seen);
    expect(toasts.map(({ message }) => message)).toEqual([
      "dohc kept 2 of your versions when changes from another computer arrived. Save or discard each one in Notices.",
    ]);
  });

  it("hides its rows when the list can't be read, and Try again brings them back without a toast", async () => {
    const h = harness([draft("id-1", "a.md")]);
    await h.shown("a.md");
    h.list.mockRejectedValueOnce(new Error("Busy."));
    h.refresh();
    await waitFor(() => expect(h.errors()[0]?.message).toContain("dohc could not check"));
    expect(h.errors()).toHaveLength(1);
    h.retry(h.errors()[0]!.id);
    expect((await h.shown("a.md")).seen).toBe(true);
    await waitFor(() => expect(h.errors()).toHaveLength(1));
  });
});
