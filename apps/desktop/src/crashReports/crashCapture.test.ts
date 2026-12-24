import { describe, expect, it } from "vitest";
import { installCrashCapture } from "./crashCapture";
import type { CrashEvent } from "./crashReport";

type Listener = (...args: never[]) => void;

function fakeTarget(windowPages: readonly string[]) {
  const listeners = new Map<string, Listener>();
  const on = (event: string, listener: Listener) => {
    listeners.set(event, listener);
    return undefined;
  };
  const recorded: CrashEvent[] = [];
  installCrashCapture<string>({
    process: { on },
    app: { on },
    isWindowPage: (contents) => windowPages.includes(contents),
    record: (event) => recorded.push(event),
  });
  const emit = (event: string, ...args: unknown[]) =>
    (listeners.get(event) as ((...values: unknown[]) => void) | undefined)?.(...args);
  return { recorded, emit };
}

describe("crash capture", () => {
  it("records a dohc window's crash but not an app page's, and not a clean or outside end", () => {
    const { recorded, emit } = fakeTarget(["window"]);
    emit("render-process-gone", {}, "window", { reason: "crashed", exitCode: -1 });
    emit("render-process-gone", {}, "plugin-page", { reason: "crashed", exitCode: -1 });
    emit("render-process-gone", {}, "window", { reason: "clean-exit", exitCode: 0 });
    emit("render-process-gone", {}, "window", { reason: "killed", exitCode: 1 });
    expect(recorded).toEqual([
      { kind: "process-gone", source: "window", name: null, reason: "crashed", exitCode: -1 },
    ]);
  });
});
