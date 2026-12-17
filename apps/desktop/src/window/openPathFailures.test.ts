import { describe, expect, it, vi } from "vitest";
import { deferred } from "../testing/deferred";
import { createOpenPathFailures } from "./openPathFailures";

function renderer(id: number, workspaceId: string | null = null) {
  const destroyedListeners: Array<() => void> = [];
  const value = {
    id,
    workspaceId,
    destroyed: false,
    isDestroyed: () => value.destroyed,
    once(_event: "destroyed", listener: () => void) {
      destroyedListeners.push(listener);
      return value;
    },
    destroy() {
      value.destroyed = true;
      for (const listener of destroyedListeners) listener();
    },
  };
  return value;
}
type Renderer = ReturnType<typeof renderer>;

function fixture(limit?: number) {
  const reopen = vi.fn(async (_path: string, _renderer: Renderer) => undefined);
  const dependencies = {
    workspaceIdOf: (target: Renderer) => target.workspaceId,
    notify: vi.fn((_renderer: Renderer) => undefined),
    reopen,
    moveAgain: vi.fn(async (): Promise<void> => undefined),
    record: vi.fn(),
    ...(limit === undefined ? {} : { limit }),
  };
  return { failures: createOpenPathFailures(dependencies), ...dependencies };
}

const refused = Object.assign(new Error("permission denied"), { code: "EACCES" });

describe("open path failures", () => {
  it("holds a failure until its window takes it, so a push it missed loses nothing", () => {
    const f = fixture();
    const window = renderer(7, "trips");
    f.failures.report("C:\\work\\Trips", refused, window);
    expect(f.notify).toHaveBeenCalledExactlyOnceWith(window);

    expect(f.failures.take(renderer(8))).toEqual([]);
    expect(f.failures.take(window)).toEqual([
      {
        attemptId: expect.any(String),
        path: "C:\\work\\Trips",
        cause: "Error [EACCES]: permission denied",
        workspaceId: "trips",
      },
    ]);
    expect(f.failures.take(window)).toEqual([]);
  });

  it("drops a failed Try again when the window moved to another workspace while it ran", async () => {
    const f = fixture();
    const window = renderer(7, "a");
    f.failures.report("C:\\work\\Trips", refused, window);
    const [failure] = f.failures.take(window);
    const registering = deferred<undefined>();
    f.reopen.mockReturnValueOnce(registering.promise);

    const retry = f.failures.retry(failure!.attemptId, window);
    window.workspaceId = "b";
    registering.reject(refused);
    await retry;
    expect(f.record).toHaveBeenCalledExactlyOnceWith("C:\\work\\Trips", refused);
    expect(f.failures.take(window)).toEqual([]);
    expect(f.notify).toHaveBeenCalledOnce();
  });

  it("forgets a closed window's failures and attempts", async () => {
    const f = fixture();
    const window = renderer(7);
    f.failures.report("C:\\work\\Trips", refused, window);
    f.failures.report("C:\\work\\Notes", refused, window);
    const [taken] = f.failures.take(window);
    f.failures.report("C:\\work\\Plans", refused, window);
    window.destroy();

    await expect(f.failures.retry(taken!.attemptId, window)).rejects.toThrow(
      "Open the folder again.",
    );
    expect(f.failures.take(window)).toEqual([]);
    f.failures.report("C:\\work\\Late", refused, window);
    expect(f.notify).toHaveBeenCalledTimes(3);
  });

  it("gives every failure a window has not taken, combining those past its limit", () => {
    const f = fixture(2);
    const window = renderer(7, "a");
    for (const path of ["first", "second", "third", "fourth", "fifth"])
      f.failures.report(path, refused, window);

    expect(f.failures.take(window)).toEqual([
      expect.objectContaining({ path: "first", workspaceId: "a" }),
      expect.objectContaining({ path: "second", workspaceId: "a" }),
      {
        attemptId: expect.any(String),
        paths: ["third", "fourth", "fifth"],
        count: 3,
        workspaceId: "a",
      },
    ]);
    expect(f.failures.take(window)).toEqual([]);
    f.failures.report("sixth", refused, window);
    expect(f.failures.take(window)).toEqual([expect.objectContaining({ path: "sixth" })]);
  });
});
