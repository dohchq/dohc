import type { ExcalidrawImperativeAPI } from "@excalidraw/excalidraw/types";
import { describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { bindDocPresence } from "./docPresence";
import { bindExcalidrawPresence } from "./excalidrawPresence";
import type { PresencePeer, PresenceSnapshot, PresenceTransport } from "./presenceChannel";

function sharedRelay() {
  const entries = new Map<string, PresencePeer>();
  let version = 0;
  const waiters = new Set<(snapshot: PresenceSnapshot) => void>();
  let publishes = 0;
  const snapshot = (): PresenceSnapshot => ({
    version,
    peers: [...entries.values()].map((peer) => ({ ...peer })),
  });
  const bump = (): void => {
    version += 1;
    const next = snapshot();
    for (const waiter of [...waiters]) waiter(next);
    waiters.clear();
  };
  const make = (): PresenceTransport => ({
    async publish({ clientId, state }) {
      publishes += 1;
      entries.set(clientId, {
        faceToken: `user-${clientId}`,
        sessionToken: clientId,
        isSelf: false,
        displayName: clientId === "bob" ? "Bob" : clientId === "alice" ? "Alice" : "Someone",
        paletteSlot: 0,
        state,
        updatedAtMs: 0,
      });
      bump();
      return snapshot();
    },
    async leave({ clientId }) {
      if (entries.delete(clientId)) bump();
    },
    poll({ since, signal }) {
      if (since !== version) return Promise.resolve(snapshot());
      return new Promise((resolve) => {
        const waiter = (next: PresenceSnapshot) => resolve(next);
        waiters.add(waiter);
        signal.addEventListener(
          "abort",
          () => {
            waiters.delete(waiter);
            resolve(snapshot());
          },
          { once: true },
        );
      });
    },
  });
  return { make, publishes: () => publishes };
}

function fakeApi() {
  const updateScene = vi.fn();
  return {
    api: { updateScene } as unknown as ExcalidrawImperativeAPI,
    updateScene,
  };
}

async function flush(): Promise<void> {
  for (let index = 0; index < 30; index += 1) await Promise.resolve();
}

describe("Excalidraw presence", () => {
  it("sanitizes malformed remote display state without unsupported colour overrides", async () => {
    const relay = sharedRelay();
    const api = fakeApi();
    const localDoc = new Y.Doc();
    const remoteDoc = new Y.Doc();
    const local = bindExcalidrawPresence({
      doc: localDoc,
      transport: relay.make(),
      topic: "scene-1",
      clientId: "local",
      displayName: "Local",
      getApi: () => api.api,
    });
    const remote = bindDocPresence({
      doc: remoteDoc,
      transport: relay.make(),
      topic: "scene-1",
      clientId: "remote",
      user: { name: "Remote" },
      onPeers: () => undefined,
    });
    remote.awareness.setLocalStateField("user", { name: "Remote", color: "url(javascript:bad)" });
    const selectedElementIds = Object.create(null) as Record<string, boolean>;
    selectedElementIds.good = true;
    selectedElementIds.falseValue = false;
    // A long valid id fits the real envelope and must survive; only an id
    // beyond the envelope-derived byte budget is dropped.
    selectedElementIds["long".padEnd(513, "x")] = true;
    selectedElementIds["x".repeat(8192)] = true;
    // Backslashes serialize as two bytes each: 2,000 of them fit a raw
    // UTF-8 count but exceed the byte budget once JSON-escaped.
    selectedElementIds["\\".repeat(2000)] = true;
    selectedElementIds.__proto__ = true;
    selectedElementIds["control\u0000id"] = true;
    selectedElementIds["surrogate\ud800id"] = true;
    remote.awareness.setLocalState({
      user: { name: `\u0000  ${"R".repeat(80)}  `, color: "url(javascript:bad)" },
      pointer: { x: 99_000_000, y: -99_000_000, tool: "pointer" },
      button: "sideways",
      selectedElementIds,
      color: "red",
    });
    await flush();

    const latest = api.updateScene.mock.calls.at(-1)?.[0] as {
      collaborators: Map<
        string,
        {
          pointer?: { x: number; y: number };
          button?: string;
          selectedElementIds?: Record<string, boolean>;
          username?: string;
          color?: { background: string; stroke: string };
        }
      >;
    };
    const collaborator = [...latest.collaborators.values()][0]!;
    expect(collaborator.username).toBe("Someone");
    expect(collaborator.pointer).toEqual({
      x: 10_000_000,
      y: -10_000_000,
      tool: "pointer",
    });
    expect(collaborator.button).toBeUndefined();
    expect(collaborator.selectedElementIds).toEqual({
      good: true,
      ["long".padEnd(513, "x")]: true,
    });
    expect(Object.getPrototypeOf(collaborator.selectedElementIds)).toBeNull();
    expect(Object.hasOwn(collaborator.selectedElementIds!, "__proto__")).toBe(false);
    expect(collaborator).not.toHaveProperty("color");

    local.destroy();
    remote.destroy();
    localDoc.destroy();
    remoteDoc.destroy();
  });

  it("does not repaint after teardown", async () => {
    const relay = sharedRelay();
    const api = fakeApi();
    const localDoc = new Y.Doc();
    const remoteDoc = new Y.Doc();
    const local = bindExcalidrawPresence({
      doc: localDoc,
      transport: relay.make(),
      topic: "scene-1",
      clientId: "local",
      displayName: "Local",
      getApi: () => api.api,
    });
    const remote = bindExcalidrawPresence({
      doc: remoteDoc,
      transport: relay.make(),
      topic: "scene-1",
      clientId: "remote",
      displayName: "Remote",
      getApi: () => null,
    });
    await flush();
    local.destroy();
    const callsAfterDestroy = api.updateScene.mock.calls.length;

    remote.updatePointer({
      pointer: { x: 1, y: 2, tool: "pointer" },
      button: "up",
    });
    await flush();
    expect(api.updateScene).toHaveBeenCalledTimes(callsAfterDestroy);

    remote.destroy();
    localDoc.destroy();
    remoteDoc.destroy();
  });
});
