import { readFile } from "node:fs/promises";

import { join } from "node:path";

import { expect, it, vi } from "vitest";

import * as Y from "yjs";

import { spawnSyncRelay } from "../../e2e/helpers/syncRelay";

import { Layout, marker, newCanvas, print } from "@dohc/workspace-contracts/canvas";
import { REAL_DAEMON_DEADLINE_MS } from "../testing/realDaemonWorkspaceSessions";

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
  openIndependentPlaintextLineage,
  OpenEditor,
  openEditor,
  typeAtEnd,
  shown,
} from "./twoDaemonSync.fixture";

it.skipIf(engine.missing)(
  "preserves edits made on A while B reviews a seed conflict and converges without retries",
  async () => {
    const workspaceId = "two-daemon-diverged-seed-review";
    const token = `test:${workspaceId}`;
    const path = "notes/shared.txt";
    const textA = "seed from A\n";
    const textB = "seed from B\n";
    const savedA = `${textA}saved on A during review\n`;
    const unsaved = "unsaved on A during review\n";
    const liveA = `${savedA}${unsaved}`;
    const rootA = await createTestScratch("dohc-diverged-seed-a-");
    const rootB = await createTestScratch("dohc-diverged-seed-b-");
    const relayRoot = await createTestScratch("dohc-diverged-seed-relay-");
    const relay = await spawnSyncRelay({
      dbPath: join(relayRoot, "relay", "relay.sqlite"),
      compiledMain: compiledRelayMain,
    });
    let daemonA: LiveDaemonCapture | null = null;
    let daemonB: LiveDaemonCapture | null = null;
    const editors: OpenEditor[] = [];
    const pull = (daemon: LiveDaemonCapture) =>
      daemon.relay.pull((apply) => daemon.capture.runRelaySync(apply));
    try {
      daemonA = await openLiveDaemonCapture({
        workspaceId,
        rootPath: rootA,
        relay: { baseUrl: relay.baseUrl, token },
        // Explicit settles control this test; the timer exceeds its deadline.
        settleDebounceMs: 120_000,
      });
      await daemonA.relay.claim();
      daemonB = await openJoinedDaemonCapture({
        workspaceId,
        rootPath: rootB,
        relay: { baseUrl: relay.baseUrl, token },
      });
      const seedA = await openIndependentPlaintextLineage(daemonA, rootA, path, textA);
      const seedB = await openIndependentPlaintextLineage(daemonB, rootB, path, textB);
      expect((await pushUntilDrained(daemonA.relay)).pushed).toBeGreaterThan(0);
      expect((await pushUntilDrained(daemonB.relay)).pushed).toBeGreaterThan(0);
      await pull(daemonA);
      await pull(daemonB);
      await seedB.close({ settle: false });
      await seedA.close({ settle: false });
      const { conflicts: seedConflicts } = await daemonB.capture.listOpenConflictsPage();
      expect(seedConflicts).toHaveLength(1);
      const seedConflict = seedConflicts[0]!;
      expect(seedConflict).toMatchObject({
        path,
        current: { text: textB },
        incoming: { text: textA },
      });
      expect(await daemonA.capture.countOpenConflicts()).toBe(0);

      const editingA = await openEditor(daemonA, path);
      editors.push(editingA);
      await typeAtEnd(editingA, "saved on A during review\n");
      const before = Y.encodeStateVector(editingA.doc);
      editingA.doc.getText("plainText").insert(savedA.length, unsaved);
      await editingA.session.applyDecidedLocalUpdate(() =>
        Y.encodeStateAsUpdate(editingA.doc, before),
      );
      expect(shown(editingA)).toBe(liveA);
      expect(await readFile(join(rootA, path), "utf8")).toBe(savedA);
      expect(await daemonB.capture.countOpenConflicts()).toBe(1);

      await daemonB.capture.resolveConflict(seedConflict.id, { kind: "keep-current" });
      expect((await pushUntilDrained(daemonB.relay)).pushed).toBeGreaterThan(0);
      const deferredPull = await pull(daemonA);
      expect(deferredPull.fetched).toBeGreaterThan(0);
      expect(deferredPull.sharingDeclined).toEqual([]);
      expect(deferredPull.conflictsOpened).toBe(0);
      expect(await daemonA.capture.countOpenConflicts()).toBe(0);
      expect(shown(editingA)).toBe(liveA);
      expect(await readFile(join(rootA, path), "utf8")).toBe(savedA);
      // The live lease defers the resolution. Closing settles the draft and
      // releases the lease so the resolution can review the complete local text.
      await editingA.session.close();
      const resolutionPull = await pull(daemonA);
      const { conflicts: reviews } = await daemonA.capture.listOpenConflictsPage();
      expect(reviews).toHaveLength(1);
      expect(reviews[0]).toMatchObject({
        path,
        current: { text: liveA },
        incoming: { text: textB },
      });
      expect(await readFile(join(rootA, path), "utf8")).toBe(liveA);
      const idlePull = await pull(daemonA);
      expect(idlePull).toMatchObject({
        fetched: 0,
        applied: 0,
        conflictsOpened: 0,
        nextCursor: resolutionPull.nextCursor,
        sharingDeclined: [],
      });
      expect((await daemonA.capture.listOpenConflictsPage()).conflicts).toEqual(reviews);

      await daemonA.capture.resolveConflict(reviews[0]!.id, { kind: "keep-current" });
      expect((await pushUntilDrained(daemonA.relay)).pushed).toBeGreaterThan(0);
      await pull(daemonB);
      await pull(daemonA);
      expect(await daemonA.capture.countOpenConflicts(), "A after review resolution").toBe(0);
      expect(await daemonB.capture.countOpenConflicts(), "B after review resolution").toBe(0);
      expect(await readFile(join(rootB, path), "utf8")).toBe(liveA);
      const editorA = await openEditor(daemonA, path);
      editors.push(editorA);
      const editorB = await openEditor(daemonB, path);
      editors.push(editorB);
      expect(shown(editorA)).toBe(liveA);
      expect(shown(editorB)).toBe(liveA);
      expect(editorA.session.lineageClaimId).toMatch(/^[a-f0-9]{64}$/);
      expect(editorB.session.lineageClaimId).toBe(editorA.session.lineageClaimId);
      await typeAtEnd(editorA, "continued on A\n");
      expect((await pushUntilDrained(daemonA.relay)).pushed).toBeGreaterThan(0);
      await pull(daemonB);
      const arrival = { timeout: REAL_DAEMON_DEADLINE_MS };
      await vi.waitFor(() => expect(shown(editorB)).toBe(`${liveA}continued on A\n`), arrival);
      await typeAtEnd(editorB, "continued on B\n");
      expect((await pushUntilDrained(daemonB.relay)).pushed).toBeGreaterThan(0);
      await pull(daemonA);
      const finalText = `${liveA}continued on A\ncontinued on B\n`;
      await vi.waitFor(() => expect(shown(editorA)).toBe(finalText), arrival);
      await editorB.session.close();
      await editorA.session.close();

      // Drain both origins, then demand an empty, stable cursor on each peer.
      // Check durable refusal notices too: refused envelopes can advance cursors.
      for (const daemon of [daemonA, daemonB]) await pushUntilDrained(daemon.relay);
      for (const daemon of [daemonA, daemonB]) await pull(daemon);
      for (const [daemon, root] of [
        [daemonA, rootA],
        [daemonB, rootB],
      ] as const) {
        expect(await readFile(join(root, path), "utf8")).toBe(finalText);
        expect(await daemon.capture.countOpenConflicts()).toBe(0);
        expect(await daemon.refusalNotices()).toEqual({ notices: [] });
        expect(await pushUntilDrained(daemon.relay)).toMatchObject({
          pushed: 0,
          ownerAdmissionPending: [],
          sharingDeclined: [],
        });
        const idle = await pull(daemon);
        expect(idle).toMatchObject({
          fetched: 0,
          applied: 0,
          conflictsOpened: 0,
          sharingDeclined: [],
        });
        expect(await pull(daemon)).toMatchObject({
          fetched: 0,
          applied: 0,
          nextCursor: idle.nextCursor,
          sharingDeclined: [],
        });
      }
    } finally {
      await Promise.allSettled(editors.map((editor) => editor.session.close()));
      await Promise.allSettled([daemonB?.close(), daemonA?.close()]);
      await relay.stop();
    }
  },
  90_000,
);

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

      // A canvas changed again after its conflict opened keeps that change.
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
      expect(await a.capture.combineCanvasLayouts()).toBe(0);
      expect(await a.capture.countOpenConflicts()).toBe(2);
      expect(await savedSecond()).toBe(later);
    } finally {
      await Promise.allSettled([b?.close(), a?.close()]);
      await relay.stop();
    }
  },
  90_000,
);

it.skipIf(engine.missing)(
  "offers every move when one computer combines a canvas the other has already changed again",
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
      // A's conflict is now out of date, and B combines without this change.
      await writeAndCapture(a, rootA, path, moved(await saved(rootA), third.id, 30));
      await pullCaptured(b.relay, b.capture);
      expect(await b.capture.combineCanvasLayouts()).toBe(1);
      expect(await ys(rootB)).toEqual([10, 20, 0]);
      await pushUntilDrained(b.relay);
      await pullCaptured(a.relay, a.capture);
      expect(await a.capture.combineCanvasLayouts()).toBe(0);
      expect(await ys(rootA)).toEqual([10, 0, 30]);

      // B gets A's change on its own result, so it can combine them. Then both stop.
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
        [0, 1],
        [0, 0],
        [0, 0],
      ]);
      expect(await ys(rootB)).toEqual([10, 20, 30]);
      expect(await b.capture.countOpenConflicts()).toBe(0);

      // A had a conflict open, so it keeps its own moves until the person takes B's copy.
      expect(await ys(rootA)).toEqual([10, 0, 30]);
      const all = await saved(rootB);
      const { conflicts } = await a.capture.listOpenConflictsPage();
      const offered = conflicts.find((conflict) => conflict.incoming.text === all);
      if (!offered) throw new Error("A does not offer the copy with every move.");
      await a.capture.resolveConflict(offered.id, { kind: "apply-incoming" });
      expect(await saved(rootA)).toBe(all);
      await pushUntilDrained(a.relay);
      await pullCaptured(b.relay, b.capture);
      expect(await saved(rootB)).toBe(all);
      expect(await b.capture.countOpenConflicts()).toBe(0);
    } finally {
      await Promise.allSettled([b?.close(), a?.close()]);
      await relay.stop();
    }
  },
  90_000,
);
