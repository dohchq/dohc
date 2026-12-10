import { EventEmitter } from "node:events";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  windowEventBridge,
  windowEventEmitter,
  type Subscribe,
  type WindowEventTable,
} from "./windowEventTable";

const table = {
  listChanged: {
    channel: "desktop:test-list-changed",
    payload: z.undefined(),
    audience: "every-window",
  },
  modeChanged: {
    channel: "desktop:test-mode-changed",
    payload: z.strictObject({ mode: z.enum(["light", "dark"]) }),
    audience: "every-window",
  },
  recordsChanged: {
    channel: "desktop:test-records-changed",
    payload: z.strictObject({ workspaceId: z.string(), datasetId: z.string() }),
    audience: "workspace",
  },
} as const satisfies WindowEventTable;

// A window as main sees it, wired to its own preload: what main sends is what
// that window's subscriptions hear. Like Electron's, a destroyed window throws
// when its webContents is read, and destroyed webContents throw on a send.
function testWindow(workspaceId: string | undefined) {
  const ipc = new EventEmitter();
  const subscribe: Subscribe = (channel, onRaw) => {
    const handler = (_event: unknown, raw: unknown) => onRaw(raw);
    ipc.on(channel, handler);
    return () => {
      ipc.removeListener(channel, handler);
    };
  };
  const webContents = {
    workspaceId,
    destroyed: false,
    isDestroyed() {
      return this.destroyed;
    },
    send(channel: string, ...payload: unknown[]) {
      if (this.destroyed) throw new Error("Object has been destroyed");
      ipc.emit(channel, {}, ...payload);
    },
  };
  return {
    destroyed: false,
    isDestroyed() {
      return this.destroyed;
    },
    get webContents() {
      if (this.destroyed) throw new Error("Object has been destroyed");
      return webContents;
    },
    bridge: windowEventBridge(table, subscribe),
    ipc,
  };
}

function harness(...workspaces: (string | undefined)[]) {
  const windows = workspaces.map(testWindow);
  const emit = windowEventEmitter(table, {
    all: () => windows,
    workspaceIdOf: (contents) => contents.workspaceId,
  });
  return { windows, emit };
}

describe("window events", () => {
  it("reaches every window with an every-window event", () => {
    const { windows, emit } = harness("a", "b", undefined);
    const heard: string[] = [];
    windows.forEach((window, index) =>
      window.bridge.onModeChanged(({ mode }) => heard.push(`${index} ${mode}`)),
    );

    emit.modeChanged({ mode: "dark" });

    expect(heard).toEqual(["0 dark", "1 dark", "2 dark"]);
  });

  it("reaches only the windows showing a workspace event's workspace", () => {
    const { windows, emit } = harness("a", "b", undefined, "a");
    const heard: number[] = [];
    windows.forEach((window, index) =>
      window.bridge.onRecordsChanged(() => {
        heard.push(index);
      }),
    );

    emit.recordsChanged({ workspaceId: "a", datasetId: "d" });

    expect(heard).toEqual([0, 3]);
  });

  it("reads each window's workspace when it emits, so a window that moved on hears nothing", () => {
    const { windows, emit } = harness("a");
    const heard: unknown[] = [];
    windows[0]!.bridge.onRecordsChanged((event) => heard.push(event));

    windows[0]!.webContents.workspaceId = "b";
    emit.recordsChanged({ workspaceId: "a", datasetId: "d" });

    expect(heard).toEqual([]);
  });

  it("skips closing and closed windows and still reaches the windows after them", () => {
    const { windows, emit } = harness("a", "a", "a", "a");
    windows[1]!.webContents.destroyed = true;
    windows[2]!.destroyed = true;
    const heard: string[] = [];
    windows.forEach((window, index) => {
      window.bridge.onListChanged(() => heard.push(`${index} list`));
      window.bridge.onRecordsChanged(() => heard.push(`${index} records`));
    });

    expect(() => emit.listChanged()).not.toThrow();
    expect(() => emit.recordsChanged({ workspaceId: "a", datasetId: "d" })).not.toThrow();

    expect(heard).toEqual(["0 list", "3 list", "0 records", "3 records"]);
  });

  it("sends nothing with an event that carries nothing", () => {
    const { windows, emit } = harness("a");
    const sent: unknown[][] = [];
    windows[0]!.ipc.on("desktop:test-list-changed", (...args: unknown[]) => sent.push(args));

    emit.listChanged();

    expect(sent).toEqual([[{}]]);
  });

  it("hands a listener only a payload that parses, until it unsubscribes", () => {
    const window = testWindow("a");
    const heard: unknown[] = [];
    const stop = window.bridge.onModeChanged((event) => heard.push(event));

    window.ipc.emit("desktop:test-mode-changed", {}, { mode: "sepia" });
    window.ipc.emit("desktop:test-mode-changed", {}, { mode: "dark", extra: true });
    window.ipc.emit("desktop:test-list-changed", {}, "not nothing");
    window.ipc.emit("desktop:test-mode-changed", {}, { mode: "light" });
    stop();
    window.ipc.emit("desktop:test-mode-changed", {}, { mode: "dark" });

    expect(heard).toEqual([{ mode: "light" }]);
    expect(window.ipc.listenerCount("desktop:test-mode-changed")).toBe(0);
  });

  it("names each subscription after its row", () => {
    expect(Object.keys(testWindow("a").bridge).sort()).toEqual([
      "onListChanged",
      "onModeChanged",
      "onRecordsChanged",
    ]);
  });
});
