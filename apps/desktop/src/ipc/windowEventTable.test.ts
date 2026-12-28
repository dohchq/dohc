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
  recordsChanged: {
    channel: "desktop:test-records-changed",
    payload: z.strictObject({ workspaceId: z.string(), datasetId: z.string() }),
    audience: "workspace",
  },
} as const satisfies WindowEventTable;

// A window as main sees it, wired to its own preload: what main sends is what
// that window's subscriptions hear.
function testWindow(workspaceId: string | undefined, events = table) {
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
    isDestroyed: () => false,
    send(channel: string, ...payload: unknown[]) {
      ipc.emit(channel, {}, ...payload);
    },
  };
  return {
    isDestroyed: () => false,
    webContents,
    bridge: windowEventBridge(events, subscribe),
  };
}

function harness(...workspaces: (string | undefined)[]) {
  const windows = workspaces.map((id) => testWindow(id));
  const emit = windowEventEmitter(table, {
    all: () => windows,
    workspaceIdOf: (contents) => contents.workspaceId,
  });
  return { windows, emit };
}

describe("window events", () => {
  it("waits for a delivery to read the payload schema", () => {
    let reads = 0;
    const row = {
      ...table.recordsChanged,
      get payload() {
        reads++;
        return table.recordsChanged.payload;
      },
    };
    const { bridge, webContents } = testWindow("a", { recordsChanged: row });
    const heard: string[] = [];
    const off = bridge.onRecordsChanged(({ datasetId }) => heard.push(datasetId));
    expect(reads).toBe(0);
    webContents.send(row.channel, { workspaceId: "a", datasetId: "d" });
    expect(heard).toEqual(["d"]);
    off();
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
});
