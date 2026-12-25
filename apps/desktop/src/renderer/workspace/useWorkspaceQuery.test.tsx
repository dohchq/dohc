// @vitest-environment jsdom
import { act, render, renderHook } from "@testing-library/react";
import { useState, type ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";
import { deferred } from "../../testing/deferred";
import { useWorkspaceQuery, type WorkspaceQuery } from "./useWorkspaceQuery";
import {
  useWorkspaceSession,
  WorkspaceSessionProvider,
  type WorkspaceSession,
} from "./workspaceSession";

const wrapper = ({ children }: { children?: ReactNode }) => (
  <WorkspaceSessionProvider workspaceId="w">{children}</WorkspaceSessionProvider>
);

describe("useWorkspaceQuery", () => {
  it("reads when it starts, and a new key drops the old key's late answer and failure", async () => {
    const answers = { a: deferred<string>(), b: deferred<string>() };
    const signals: AbortSignal[] = [];
    const hook = renderHook(
      ({ key }) =>
        useWorkspaceQuery(useWorkspaceSession(), {
          key,
          load: (signal) => {
            signals.push(signal);
            return answers[key].promise;
          },
        }),
      { wrapper, initialProps: { key: "a" as "a" | "b" } },
    );
    expect(hook.result.current.pending).toBe(true);
    hook.rerender({ key: "b" });
    expect(signals[0]!.aborted).toBe(true);
    await act(async () => {
      answers.b.resolve("b");
    });
    await act(async () => {
      answers.a.reject(Error("late"));
    });
    expect(hook.result.current).toMatchObject({ value: "b", pending: false, error: null });
  });

  it("drops an answer from an earlier visit to the same workspace", async () => {
    const first = deferred<string>();
    const read = vi
      .fn()
      .mockReturnValueOnce(first.promise)
      .mockResolvedValueOnce("B")
      .mockResolvedValue("second visit");
    const sessions = new Set<WorkspaceSession>();
    let mounts = 0,
      files!: WorkspaceQuery<string>;
    function Files() {
      useState(() => {
        mounts += 1;
      });
      const session = useWorkspaceSession();
      sessions.add(session);
      files = useWorkspaceQuery(session, { key: "files", load: read });
      return null;
    }
    const visit = (workspaceId: string) => (
      <WorkspaceSessionProvider workspaceId={workspaceId}>
        <Files />
      </WorkspaceSessionProvider>
    );
    const view = render(visit("A"));
    view.rerender(visit("B"));
    view.rerender(visit("A"));
    await act(async () => {
      first.resolve("first visit");
    });
    expect(files).toMatchObject({ value: "second visit", pending: false });
    expect(read).toHaveBeenCalledTimes(3);
    expect(mounts).toBe(1);
    expect(sessions.size).toBe(3);
  });

  it("renders a failure for a caller that reads only the error", async () => {
    const load = vi.fn().mockResolvedValueOnce("a").mockRejectedValueOnce(Error("Offline"));
    let query!: WorkspaceQuery<string>;
    function Files() {
      query = useWorkspaceQuery(useWorkspaceSession(), { key: "files", load });
      return <p>{query.error ? "failed" : "fine"}</p>;
    }
    const view = render(<Files />, { wrapper });
    await act(async () => {});
    expect(view.container.textContent).toBe("fine");
    await act(() => query.retry());
    expect(view.container.textContent).toBe("failed");
    // The value it never rendered is still the one last read.
    expect(query.value).toBe("a");
  });

  it("keeps only the newest read, and retry waits for its own read", async () => {
    const older = deferred<string>(),
      newer = deferred<string>();
    const load = vi.fn().mockReturnValueOnce(older.promise).mockReturnValueOnce(newer.promise);
    const hook = renderHook(
      () => useWorkspaceQuery(useWorkspaceSession(), { key: "k", manual: true, load }),
      { wrapper },
    );
    expect(load).not.toHaveBeenCalled();
    let first!: Promise<void>;
    act(() => {
      first = hook.result.current.retry();
    });
    act(() => {
      void hook.result.current.retry();
    });
    await act(async () => {
      older.resolve("older");
      await first;
    });
    expect(hook.result.current).toMatchObject({ value: undefined, pending: true });
    await act(async () => {
      newer.resolve("newer");
    });
    expect(hook.result.current).toMatchObject({ value: "newer", pending: false });
  });
});
