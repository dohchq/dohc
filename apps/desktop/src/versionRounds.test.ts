import { afterEach, describe, expect, it, vi } from "vitest";
import type { VersionRoundMessage } from "./ipc/bridgeContract";
import { createVersionRounds } from "./versionRounds";

type Window = { id: number; gone?: boolean; heard: VersionRoundMessage[] };

function rounds(windows: Window[], timeoutMs?: number, joined = windows) {
  const made = createVersionRounds<Window>({
    windowsShowing: () => windows,
    windowId: (window) => window.id,
    isGone: (window) => window.gone === true,
    send: (window, message) => window.heard.push(message),
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
  });
  for (const { id } of joined) made.join(id, "workspace");
  return made;
}

const window = (id: number): Window => ({ id, heard: [] });

// Lets the round's promise chain reach the change.
const settled = () => new Promise((resolve) => setImmediate(resolve));

afterEach(() => {
  vi.useRealTimers();
});

describe("version rounds", () => {
  it("runs the change only after every window showing the workspace is ready, then tells them where it left them", async () => {
    const [a, b] = [window(1), window(2)];
    const { run, answer } = rounds([a, b]);
    const change = vi.fn(async () => ({ activeVersionId: "draft" }));
    const result = run("workspace", change, {
      done: (switched) => ({ activeVersionId: switched.activeVersionId }),
    });
    expect(a.heard).toEqual([{ kind: "begin", roundId: 1, workspaceId: "workspace" }]);
    answer(1, 1, { ready: true });
    await settled();
    expect(change).not.toHaveBeenCalled();
    answer(2, 1, { ready: true });
    await expect(result).resolves.toEqual({ activeVersionId: "draft" });
    expect(change).toHaveBeenCalledOnce();
    for (const each of [a, b])
      expect(each.heard.at(-1)).toEqual({
        kind: "end",
        roundId: 1,
        changed: true,
        activeVersionId: "draft",
      });
  });

  it("leaves out the window that asked, and still waits for the others", async () => {
    const [a, b] = [window(1), window(2)];
    const { run, answer } = rounds([a, b]);
    const change = vi.fn(async () => ({ activeVersionId: "main" }));
    const result = run("workspace", change, { done: (value) => value }, 1);
    await settled();
    expect(a.heard).toEqual([]);
    expect(change).not.toHaveBeenCalled();
    answer(2, 1, { ready: true });
    await result;
    expect(b.heard.at(-1)).toMatchObject({ kind: "end", activeVersionId: "main" });
    expect(a.heard).toEqual([]);
  });

  it("changes nothing when a window refuses, and every window hears the round end unchanged", async () => {
    const [a, b] = [window(1), window(2)];
    const { run, answer } = rounds([a, b]);
    const change = vi.fn(async () => undefined);
    const result = run("workspace", change, { done: () => ({}) });
    answer(1, 1, { ready: true });
    answer(2, 1, { ready: false, reason: "A Collection write failed." });
    await expect(result).rejects.toThrow("A Collection write failed.");
    expect(change).not.toHaveBeenCalled();
    for (const each of [a, b])
      expect(each.heard.at(-1)).toEqual({ kind: "end", roundId: 1, changed: false });
  });

  it("refuses when a window stays silent, and ignores its late answer", async () => {
    vi.useFakeTimers();
    const a = window(1);
    const { run, answer } = rounds([a], 50);
    const change = vi.fn(async () => undefined);
    const result = run("workspace", change, { done: () => ({}) });
    const refused = expect(result).rejects.toThrow("didn't save its open edits in time");
    await vi.advanceTimersByTimeAsync(50);
    await refused;
    answer(1, 1, { ready: true });
    expect(change).not.toHaveBeenCalled();
    expect(a.heard.at(-1)).toEqual({ kind: "end", roundId: 1, changed: false });
  });

  it("stops waiting for a window that goes away while it is asked", async () => {
    const [a, b] = [window(1), window(2)];
    const { run, answer, join } = rounds([a, b]);
    const change = vi.fn(async () => undefined);
    const result = run("workspace", change, { done: () => ({}) });
    join(1, null);
    await settled();
    expect(change).not.toHaveBeenCalled();
    answer(2, 1, { ready: true });
    await result;
    expect(change).toHaveBeenCalledOnce();
  });

  it("doesn't ask a window that hasn't opened the canvas, or opened another workspace's", async () => {
    const [opening, elsewhere] = [window(1), window(2)];
    const { run, join } = rounds([opening, elsewhere], undefined, []);
    join(2, "another");
    await run("workspace", async () => undefined, { done: () => ({}) });
    expect(opening.heard).toEqual([]);
    expect(elsewhere.heard).toEqual([]);
  });

  it("asks a window that opens while the change waits, counts its answer, and tells it the end", async () => {
    const [a, b] = [window(1), window(2)];
    const { run, answer, join } = rounds([a, b], undefined, [a]);
    const change = vi.fn(async () => ({ activeVersionId: "draft" }));
    const result = run("workspace", change, { done: (value) => value });
    join(2, "workspace");
    expect(b.heard).toEqual([{ kind: "begin", roundId: 1, workspaceId: "workspace" }]);
    answer(1, 1, { ready: true });
    await settled();
    expect(change).not.toHaveBeenCalled();
    answer(2, 1, { ready: true });
    await result;
    expect(b.heard.at(-1)).toMatchObject({ kind: "end", activeVersionId: "draft" });

    const refused = run("workspace", change, { done: (value) => value });
    join(2, null);
    join(2, "workspace");
    answer(1, 2, { ready: true });
    answer(2, 2, { ready: false, reason: "A Collection write failed." });
    await expect(refused).rejects.toThrow("A Collection write failed.");
    expect(change).toHaveBeenCalledOnce();
  });

  it("tells a window that opens during the change itself where it ended", async () => {
    const a = window(1);
    const { run, join } = rounds([a], undefined, []);
    await run(
      "workspace",
      async () => {
        join(1, "workspace");
        return { activeVersionId: "draft" };
      },
      { done: (value) => value },
    );
    expect(a.heard.map(({ kind }) => kind)).toEqual(["begin", "end"]);
  });
});
