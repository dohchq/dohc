import { readFile } from "node:fs/promises";

import { join } from "node:path";

import { expect, it } from "vitest";

import { spawnSyncRelay } from "../../e2e/helpers/syncRelay";

import { Layout, marker, newCanvas, print } from "@dohc/workspace-contracts/canvas";

import { createTestScratch } from "./testTemp";

import {
  engine,
  compiledRelayMain,
  LiveDaemonCapture,
  pushUntilDrained,
  openLiveDaemonCapture,
  openJoinedDaemonCapture,
  writeAndCapture,
  pullCaptured,
} from "./twoDaemonSync.fixture";

const card = (reference: string, x: number) => ({
  id: crypto.randomUUID(),
  reference,
  z: 1,
  bounds: { x, y: 0, width: 400, height: 300 },
});
const [left, right, third] = [
  card("L".repeat(43), 0),
  card("R".repeat(43), 500),
  card("T".repeat(43), 1000),
];
const moved = (from: string, id: string, y: number) => {
  const layout = Layout.parse(JSON.parse(from));
  return print({
    ...layout,
    cards: layout.cards.map((c) => (c.id === id ? { ...c, bounds: { ...c.bounds, y } } : c)),
  });
};

it.skipIf(engine.missing)(
  "combines a canvas two computers rearranged apart, and leaves one widget moved twice to the person",
  async () => {
    const workspaceId = "two-daemon-canvas-layout";
    const token = `test:${workspaceId}`;
    const canvas = { ...newCanvas("Shop"), cards: [left, right, third] };
    const path = marker(canvas.id);
    const rootA = await createTestScratch("dohc-canvas-layout-a-");
    const rootB = await createTestScratch("dohc-canvas-layout-b-");
    const relayRoot = await createTestScratch("dohc-canvas-layout-relay-");
    const relay = await spawnSyncRelay({
      dbPath: join(relayRoot, "relay", "relay.sqlite"),
      compiledMain: compiledRelayMain,
    });
    let a: LiveDaemonCapture | null = null;
    let b: LiveDaemonCapture | null = null;
    const saved = (root: string) => readFile(join(root, path), "utf8");
    const ys = async (root: string) =>
      Layout.parse(JSON.parse(await saved(root))).cards.map((c) => c.bounds.y);
    try {
      a = await openLiveDaemonCapture({
        workspaceId,
        rootPath: rootA,
        relay: { baseUrl: relay.baseUrl, token },
      });
      await a.relay.claim();
      const start = print(canvas);
      await writeAndCapture(a, rootA, path, start);
      await pushUntilDrained(a.relay);
      b = await openJoinedDaemonCapture({
        workspaceId,
        rootPath: rootB,
        relay: { baseUrl: relay.baseUrl, token },
      });
      await pullCaptured(b.relay, b.capture);
      expect(await saved(rootB)).toBe(start);

      // Each computer moves another widget before it hears from the other, and
      // each opens the conflict before either combines it.
      await writeAndCapture(a, rootA, path, moved(start, left.id, 10));
      await writeAndCapture(b, rootB, path, moved(start, right.id, 20));
      await pushUntilDrained(a.relay);
      await pushUntilDrained(b.relay);
      await pullCaptured(a.relay, a.capture);
      await pullCaptured(b.relay, b.capture);
      expect(await a.capture.countOpenConflicts()).toBe(1);
      expect(await b.capture.countOpenConflicts()).toBe(1);
      expect(await ys(rootA)).toEqual([10, 0, 0]);

      expect(await a.capture.combineCanvasLayouts()).toBe(1);
      expect(await b.capture.combineCanvasLayouts()).toBe(1);
      expect(await ys(rootA)).toEqual([10, 20, 0]);
      expect(await saved(rootB)).toBe(await saved(rootA));
      await pushUntilDrained(a.relay);
      await pushUntilDrained(b.relay);
      await pullCaptured(a.relay, a.capture);
      await pullCaptured(b.relay, b.capture);
      expect(await a.capture.countOpenConflicts(), "A after combining").toBe(0);
      expect(await b.capture.countOpenConflicts(), "B after combining").toBe(0);
      expect(await ys(rootA)).toEqual([10, 20, 0]);
      expect(await saved(rootB)).toBe(await saved(rootA));

      // Later moves still travel both ways.
      await writeAndCapture(b, rootB, path, moved(await saved(rootB), third.id, 30));
      await pushUntilDrained(b.relay);
      await pullCaptured(a.relay, a.capture);
      expect(await ys(rootA)).toEqual([10, 20, 30]);
      await writeAndCapture(a, rootA, path, moved(await saved(rootA), third.id, 31));
      await pushUntilDrained(a.relay);
      await pullCaptured(b.relay, b.capture);
      expect(await ys(rootB)).toEqual([10, 20, 31]);

      // Only B heard A's change, so B combines alone and A takes the result.
      const shared = await saved(rootA);
      await writeAndCapture(a, rootA, path, moved(shared, left.id, 40));
      await writeAndCapture(b, rootB, path, moved(shared, right.id, 50));
      await pushUntilDrained(a.relay);
      await pullCaptured(b.relay, b.capture);
      expect(await b.capture.combineCanvasLayouts()).toBe(1);
      await pushUntilDrained(b.relay);
      await pullCaptured(a.relay, a.capture);
      await a.capture.combineCanvasLayouts();
      expect(await a.capture.countOpenConflicts(), "A after B combined").toBe(0);
      expect(await ys(rootA)).toEqual([40, 50, 31]);
      expect(await saved(rootB)).toBe(await saved(rootA));

      const last = await saved(rootA);
      await writeAndCapture(a, rootA, path, moved(last, left.id, 60));
      await writeAndCapture(b, rootB, path, moved(last, left.id, 70));
      await pushUntilDrained(b.relay);
      await pullCaptured(a.relay, a.capture);
      expect(await a.capture.combineCanvasLayouts()).toBe(0);
      expect(await a.capture.countOpenConflicts()).toBe(1);
      expect(await ys(rootA)).toEqual([60, 50, 31]);

      // A canvas changed again after its conflict opened combines with that change.
      const second = { ...newCanvas("Stock"), cards: [left, right, third] };
      const secondPath = marker(second.id);
      const secondStart = print(second);
      const savedSecond = () => readFile(join(rootA, secondPath), "utf8");
      await writeAndCapture(a, rootA, secondPath, secondStart);
      await pushUntilDrained(a.relay);
      await pullCaptured(b.relay, b.capture);
      await writeAndCapture(a, rootA, secondPath, moved(secondStart, left.id, 10));
      await writeAndCapture(b, rootB, secondPath, moved(secondStart, right.id, 20));
      await pushUntilDrained(b.relay);
      await pullCaptured(a.relay, a.capture);
      expect(await a.capture.countOpenConflicts()).toBe(2);
      const later = moved(await savedSecond(), third.id, 30);
      await writeAndCapture(a, rootA, secondPath, later);
      expect(await a.capture.combineCanvasLayouts()).toBe(1);
      expect(await a.capture.countOpenConflicts()).toBe(1);
      expect(await savedSecond()).toBe(moved(later, right.id, 20));
    } finally {
      await Promise.allSettled([b?.close(), a?.close()]);
      await relay.stop();
    }
  },
  90_000,
);

it.skipIf(engine.missing)(
  "keeps every move when one computer combines a canvas the other has already changed again",
  async () => {
    const workspaceId = "two-daemon-canvas-late";
    const token = `test:${workspaceId}`;
    const canvas = { ...newCanvas("Shop"), cards: [left, right, third] };
    const path = marker(canvas.id);
    const rootA = await createTestScratch("dohc-canvas-late-a-");
    const rootB = await createTestScratch("dohc-canvas-late-b-");
    const relayRoot = await createTestScratch("dohc-canvas-late-relay-");
    const relay = await spawnSyncRelay({
      dbPath: join(relayRoot, "relay", "relay.sqlite"),
      compiledMain: compiledRelayMain,
    });
    let a: LiveDaemonCapture | null = null;
    let b: LiveDaemonCapture | null = null;
    const saved = (root: string) => readFile(join(root, path), "utf8");
    const ys = async (root: string) =>
      Layout.parse(JSON.parse(await saved(root))).cards.map((c) => c.bounds.y);
    try {
      a = await openLiveDaemonCapture({
        workspaceId,
        rootPath: rootA,
        relay: { baseUrl: relay.baseUrl, token },
      });
      await a.relay.claim();
      const start = print(canvas);
      await writeAndCapture(a, rootA, path, start);
      await pushUntilDrained(a.relay);
      b = await openJoinedDaemonCapture({
        workspaceId,
        rootPath: rootB,
        relay: { baseUrl: relay.baseUrl, token },
      });
      await pullCaptured(b.relay, b.capture);

      await writeAndCapture(a, rootA, path, moved(start, left.id, 10));
      await writeAndCapture(b, rootB, path, moved(start, right.id, 20));
      await pushUntilDrained(a.relay);
      await pushUntilDrained(b.relay);
      await pullCaptured(a.relay, a.capture);
      // A changes the canvas again, taking back its first move, and B combines
      // without this change.
      const back = moved(await saved(rootA), left.id, 0);
      await writeAndCapture(a, rootA, path, moved(back, third.id, 30));
      await pullCaptured(b.relay, b.capture);
      expect(await b.capture.combineCanvasLayouts()).toBe(1);
      expect(await ys(rootB)).toEqual([10, 20, 0]);
      await pushUntilDrained(b.relay);
      await pullCaptured(a.relay, a.capture);
      expect(await a.capture.combineCanvasLayouts()).toBe(1);
      expect(await ys(rootA)).toEqual([0, 20, 30]);

      // B takes A's result. Then both stop.
      const rounds: number[][] = [];
      for (let round = 0; round < 3; round += 1) {
        await pushUntilDrained(a.relay);
        await pushUntilDrained(b.relay);
        await pullCaptured(b.relay, b.capture);
        const onB = await b.capture.combineCanvasLayouts();
        await pushUntilDrained(b.relay);
        await pullCaptured(a.relay, a.capture);
        rounds.push([await a.capture.combineCanvasLayouts(), onB]);
      }
      expect(rounds).toEqual([
        [0, 0],
        [0, 0],
        [0, 0],
      ]);
      expect(await ys(rootB)).toEqual([0, 20, 30]);
      expect(await b.capture.countOpenConflicts()).toBe(0);

      expect(await a.capture.countOpenConflicts()).toBe(0);
      expect(await saved(rootA)).toBe(await saved(rootB));
    } finally {
      await Promise.allSettled([b?.close(), a?.close()]);
      await relay.stop();
    }
  },
  90_000,
);
