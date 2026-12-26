import { createHash } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { markdownToYDoc } from "@dohc/ydoc-projection";
import { bodySequenceReading } from "@dohc/ydoc-projection/body-sequence-yjs";
import { parseHostEpoch } from "@dohc/live-session-contract/host-control";
import { testBrowserLimits } from "../../src/testing/liveLimits";
import {
  createNamedLiveFrameSession,
  type NamedFrameAppliedUpdate,
  type NamedFrameHostSession,
  type NamedFrameSubmissionResult,
} from "../../../sync-relay/src/namedLiveFrameSession.js";
import { createNamedLiveProvider } from "@dohc/ydoc-projection/named-live-provider";

const hash = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const { frames } = testBrowserLimits().provider;
const binding = {
  workspaceId: "workspace",
  mainVersionId: "main",
  objectId: "document",
  lineageClaimId: "lineage",
  currentPath: "document.md",
  selectorPaths: ["document.md"],
  restoreFenceGeneration: 0,
};
const stops: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const stop of stops.splice(0).reverse()) await stop();
});
function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}
function fixture(result: "success" | "refused" = "success") {
  const provider = createNamedLiveProvider(testBrowserLimits().provider);
  const doc = markdownToYDoc("base");
  const content = doc.getText("sequence");
  const invalidated = new AbortController(),
    watchers = new Set<() => void>();
  const pulse = () => {
    for (const watch of [...watchers]) watch();
  };
  function until(condition: () => boolean) {
    if (condition()) return Promise.resolve();
    return new Promise<void>((resolve) => {
      const watch = () => {
        if (condition()) {
          watchers.delete(watch);
          resolve();
        }
      };
      watchers.add(watch);
    });
  }
  provider.subscribe(pulse);
  const serverReady = deferred<ReturnType<typeof createNamedLiveFrameSession>>();
  const clientReady = deferred<ReturnType<typeof provider.connect>>();
  const submitted: { deliveryId: string; updateDigest: string; updateBytes: Uint8Array }[] = [];
  let pull = deferred<NamedFrameAppliedUpdate>(),
    pulls = 0,
    releases = 0,
    cursor = 0;
  const hostClosed = vi.fn();
  const host: NamedFrameHostSession = {
    hostEpoch: parseHostEpoch(1),
    invalidated: invalidated.signal,
    assertCurrent() {
      invalidated.signal.throwIfAborted();
    },
    close: hostClosed,
    async openSync(vector) {
      return {
        binding,
        hostVector: Y.encodeStateVector(doc),
        missingStateUpdate: Y.encodeStateAsUpdate(doc, vector),
        appliedThroughJournalCursor: cursor,
        close() {},
        async nextApplied(signal) {
          pulls++;
          pulse();
          const held = pull;
          const aborted = () => held.reject(signal.reason);
          signal.addEventListener("abort", aborted, { once: true });
          try {
            signal.throwIfAborted();
            const value = await held.promise;
            pull = deferred();
            pulse();
            let released = false;
            return {
              value,
              release() {
                if (!released) {
                  released = true;
                  releases++;
                  pulse();
                }
              },
            };
          } finally {
            signal.removeEventListener("abort", aborted);
          }
        },
      };
    },
    async submit(input): Promise<NamedFrameSubmissionResult> {
      submitted.push({ ...input, updateBytes: input.updateBytes.slice() });
      pulse();
      expect(hash(input.updateBytes)).toBe(input.updateDigest);
      if (result === "refused") return { result, reason: "restore-fenced" };
      Y.applyUpdate(doc, input.updateBytes);
      return {
        result,
        ack: {
          deliveryId: input.deliveryId,
          updateDigest: input.updateDigest,
          journalCursor: ++cursor,
          acceptingHostEpoch: parseHostEpoch(1),
          localYDocSequence: cursor + 5,
          applicationReplayed: false,
        },
      };
    },
  };
  const route = provider.connect({
    async send(bytes) {
      const server = await serverReady.promise;
      server.receive(bytes);
      pulse();
    },
    close() {
      serverReady.promise.then((server) => server.close());
    },
  });
  clientReady.resolve(route);
  const server = createNamedLiveFrameSession({
    host,
    frames,
    transport: {
      async send(bytes) {
        await (await clientReady.promise).receive(bytes);
        pulse();
      },
      close() {
        route.disconnect();
        pulse();
      },
    },
  });
  serverReady.resolve(server);
  stops.push(async () => {
    server.close();
    provider.close();
    await server.settled();
    await route.settled();
    doc.destroy();
    provider.doc.destroy();
  });
  return {
    provider,
    doc,
    server,
    submitted,
    until,
    hostClosed,
    metrics: () => ({ pulls, releases }),
    edit(text: string) {
      const sequence = provider.doc.getText("sequence");
      sequence.insert(sequence.length, text);
    },
    peerEdit(text: string) {
      const vector = Y.encodeStateVector(doc);
      content.insert(content.length, text);
      pull.resolve({ journalCursor: ++cursor, updateBytes: Y.encodeStateAsUpdate(doc, vector) });
    },
  };
}

it("round-trips canonical V1 bytes and exact application ACK identity through the real provider and server", async () => {
  const f = fixture();
  await f.until(() => f.provider.state().status === "live");
  expect(bodySequenceReading(f.provider.doc)).toBe(bodySequenceReading(f.doc));
  let original: Uint8Array | undefined;
  f.provider.doc.once("update", (bytes) => {
    original = bytes.slice();
  });
  f.edit(" local");
  await f.until(() => f.provider.state().lastApplied !== null);
  expect(f.submitted).toHaveLength(1);
  expect(f.submitted[0]!.updateBytes).toEqual(original);
  expect(f.provider.state().lastApplied).toMatchObject({
    deliveryId: f.submitted[0]!.deliveryId,
    updateDigest: hash(original!),
    journalCursor: 1,
    localYDocSequence: 6,
  });
  expect(f.provider.state().pendingUpdates).toBe(0);
  await f.until(() => f.metrics().pulls === 1);
  f.peerEdit(" peer");
  await f.until(() => f.metrics().releases === 1);
  expect(bodySequenceReading(f.provider.doc)).toBe(bodySequenceReading(f.doc));
  expect(f.submitted).toHaveLength(1);
});

it("closes a terminal refusal and retains the browser draft", async () => {
  const f = fixture("refused");
  await f.until(() => f.provider.state().status === "live");
  f.edit(" draft");
  await f.until(() => f.provider.state().status === "quarantined");
  expect(f.provider.state()).toMatchObject({ pendingUpdates: 1, lastApplied: null });
  expect(bodySequenceReading(f.provider.doc)).toContain("draft");
  await f.server.settled();
  expect(f.server.usage().closed).toBe(true);
  expect(f.hostClosed).toHaveBeenCalledTimes(1);
});
