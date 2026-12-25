import { describe, expect, it, vi } from "vitest";
import { createOpenPathFailures } from "./openPathFailures";

function renderer(id: number, workspaceId: string | null = null) {
  const value = {
    id,
    workspaceId,
    isDestroyed: () => false,
    once: (_event: "destroyed", _listener: () => void) => value,
  };
  return value;
}
type Renderer = ReturnType<typeof renderer>;

function fixture() {
  const dependencies = {
    workspaceIdOf: (target: Renderer) => target.workspaceId,
    notify: vi.fn((_renderer: Renderer) => undefined),
    reopen: vi.fn(async (_path: string, _renderer: Renderer) => undefined),
    moveAgain: vi.fn(async (): Promise<void> => undefined),
    record: vi.fn(),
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
});
