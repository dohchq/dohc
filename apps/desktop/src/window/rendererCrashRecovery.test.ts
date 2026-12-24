import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CRASH_LOOP_MAX_RELOADS, installRendererCrashRecovery } from "./rendererCrashRecovery";

type GoneListener = (event: unknown, details: { reason: string; exitCode: number }) => void;

function fakeWebContents() {
  let listener: GoneListener | null = null;
  const reloads: number[] = [];
  return {
    contents: {
      on(_event: "render-process-gone", next: GoneListener) {
        listener = next;
        return this;
      },
      reload() {
        reloads.push(Date.now());
      },
      isDestroyed: () => false,
    },
    crash(reason = "crashed", exitCode = 139) {
      listener?.(undefined, { reason, exitCode });
    },
    reloads,
  };
}

describe("installRendererCrashRecovery", () => {
  beforeEach(() => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("still reloads when main-owned resource cleanup fails", async () => {
    const fake = fakeWebContents();
    installRendererCrashRecovery(
      fake.contents,
      () => 1_000,
      async () => {
        throw new Error("cleanup failed");
      },
    );

    fake.crash("crashed");
    await vi.waitFor(() => expect(fake.reloads).toHaveLength(1));
  });

  it("stops reloading after a crash loop inside the window", () => {
    let now = 0;
    const fake = fakeWebContents();
    installRendererCrashRecovery(fake.contents, () => {
      now += 1_000;
      return now;
    });
    for (let i = 0; i < CRASH_LOOP_MAX_RELOADS + 2; i += 1) fake.crash("oom");
    expect(fake.reloads).toHaveLength(CRASH_LOOP_MAX_RELOADS);
  });
});
