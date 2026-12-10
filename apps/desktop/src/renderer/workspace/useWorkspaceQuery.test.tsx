// @vitest-environment jsdom
import { act, render, renderHook } from "@testing-library/react";
import { useEffect, useState, type ReactNode } from "react";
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

  it("needs the shell's session", () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    expect(() => renderHook(() => useWorkspaceSession())).toThrow(/WorkspaceSessionProvider/);
    vi.mocked(console.error).mockRestore();
  });
});

// Each case below rebuilds one read race from the history. The "before" hook
// is a reduced copy of the code the fix replaced, and runs the same scenario
// as the query. The "before" case asserts the wrong value the old logic shows.

describe("#894 (c15dce8c7): the first backlinks read landed over the focus read", () => {
  // Before: the first read and each focus read had separate effects, each
  // with its own live flag, so both answers were live for the same note.
  function useBacklinksBefore(path: string, read: (path: string) => Promise<string>) {
    const [loaded, setLoaded] = useState<string>();
    const [focusNonce, setFocusNonce] = useState(0);
    useEffect(() => {
      let active = true;
      read(path).then(
        (answer) => {
          if (active) setLoaded(answer);
        },
        () => undefined,
      );
      return () => {
        active = false;
      };
    }, [path, read]);
    useEffect(() => {
      const onFocus = () => setFocusNonce((nonce) => nonce + 1);
      window.addEventListener("focus", onFocus);
      return () => window.removeEventListener("focus", onFocus);
    }, []);
    useEffect(() => {
      if (focusNonce === 0) return;
      let active = true;
      read(path).then(
        (answer) => {
          if (active) setLoaded(answer);
        },
        () => undefined,
      );
      return () => {
        active = false;
      };
    }, [focusNonce, path, read]);
    return loaded;
  }
  function useBacklinksOnQuery(path: string, read: (path: string) => Promise<string>) {
    const query = useWorkspaceQuery(useWorkspaceSession(), { key: path, load: () => read(path) });
    const { retry } = query;
    useEffect(() => {
      const onFocus = () => void retry();
      window.addEventListener("focus", onFocus);
      return () => window.removeEventListener("focus", onFocus);
    }, [retry]);
    return query.value;
  }
  async function firstReadLandsLast(useBacklinks: typeof useBacklinksBefore) {
    const first = deferred<string>(),
      focus = deferred<string>();
    const read = vi.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(focus.promise);
    const hook = renderHook(() => useBacklinks("note.md", read), { wrapper });
    try {
      act(() => {
        window.dispatchEvent(new Event("focus"));
      });
      expect(read).toHaveBeenCalledTimes(2);
      await act(async () => {
        focus.resolve("after the edit");
      });
      await act(async () => {
        first.resolve("before the edit");
      });
      return hook.result.current;
    } finally {
      // Its focus listener must not reach the next case.
      hook.unmount();
    }
  }
  it("query: one owner orders both reads", async () => {
    expect(await firstReadLandsLast(useBacklinksOnQuery)).toBe("after the edit");
  });
});

describe("#698 (ca868c25a): an unclaimed status write turned a run off", () => {
  type AgentLane = { active: boolean; refresh: (branch: "engine" | "opted-out") => Promise<void> };
  function useAgentLaneOnQuery(read: () => Promise<boolean>): AgentLane {
    const query = useWorkspaceQuery(useWorkspaceSession(), {
      key: "agent-run",
      manual: true,
      load: () => read(),
    });
    return { active: query.value ?? false, refresh: () => query.retry() };
  }
  async function olderRefreshLandsAfterRunStarted(
    useAgentLane: (read: () => Promise<boolean>) => AgentLane,
  ) {
    const before = deferred<boolean>(),
      after = deferred<boolean>();
    const read = vi.fn().mockReturnValueOnce(before.promise).mockReturnValueOnce(after.promise);
    const hook = renderHook(() => useAgentLane(read), { wrapper });
    let first!: Promise<void>, second!: Promise<void>;
    act(() => {
      first = hook.result.current.refresh("opted-out");
      second = hook.result.current.refresh("engine");
    });
    await act(async () => {
      after.resolve(true);
      await second;
    });
    await act(async () => {
      before.resolve(false);
      await first;
    });
    return hook.result.current.active;
  }
  it("query: there is no unclaimed writer", async () => {
    expect(await olderRefreshLandsAfterRunStarted(useAgentLaneOnQuery)).toBe(true);
  });
});
