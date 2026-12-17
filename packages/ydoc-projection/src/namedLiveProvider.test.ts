import { createHash } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import * as Y from "yjs";
import {
  createLiveFrameSession,
  encodeLiveFrameSync,
  type LiveFrame,
  type LiveFrameSessionPolicy,
} from "@dohc/live-session-contract/live-frame";
import { parseHostEpoch } from "@dohc/live-session-contract/host-control";
import { parseLiveObjectBinding } from "@dohc/live-session-contract/live-object-binding";
import { createNamedLiveProvider } from "./namedLiveProvider.js";

const policy: LiveFrameSessionPolicy = {
  maxControlBytes: 64 * 1024,
  maxControlFrames: 64,
  maxQueuedBytes: 1024 * 1024,
  maxQueuedFrames: 128,
  maxAssemblyBytes: 512 * 1024,
  receive: {
    maxFrameBytes: 64 * 1024,
    maxUpdateBytes: 256 * 1024,
    maxStateVectorBytes: 64 * 1024,
    maxSyncBytes: 256 * 1024,
  },
};

const binding = parseLiveObjectBinding({
  workspaceId: "ws-1",
  mainVersionId: "main",
  objectId: "obj-1",
  lineageClaimId: "a".repeat(64),
  currentPath: "notes/hello.md",
  selectorPaths: ["notes/hello.md"],
  restoreFenceGeneration: 1,
});

const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

afterEach(() => {
  vi.useRealTimers();
});

it("backs off exponentially on admission-unavailable retries and resets after success", async () => {
  vi.useFakeTimers();
  const provider = createNamedLiveProvider({
    frames: policy,
    maxPendingUpdateBytes: 256 * 1024,
    maxPendingUpdates: 16,
    maxDeliveryAttempts: 16,
  });

  const server = createLiveFrameSession("server", policy);
  const submits: { deliveryId: string; digest: string }[] = [];
  let sawHello = false;
  let sawVector = false;

  const conn = provider.connect({
    async send(bytes) {
      const lease = server.receive(bytes);
      try {
        if (lease.value.frame.kind === "hello") sawHello = true;
        if (lease.value.transfer?.value.begin.purpose === "client-vector") sawVector = true;
        if (lease.value.transfer?.value.begin.purpose === "submit-update") {
          submits.push({
            deliveryId: lease.value.transfer.value.begin.deliveryId!,
            digest: lease.value.transfer.value.begin.digest,
          });
        }
      } finally {
        lease.release();
      }
    },
    close() {},
  });

  const sendToClient = async (frame: LiveFrame) => {
    const lease = server.send(frame);
    try {
      await conn.receive(lease.value);
    } finally {
      lease.release();
    }
  };

  // Complete handshake + initial sync.
  await vi.waitFor(() => expect(sawHello).toBe(true));
  await sendToClient({
    kind: "welcome",
    hostEpoch: parseHostEpoch(1),
    receivePolicy: policy.receive,
  });
  await sendToClient({ kind: "credit", grantedBytes: 1024 * 1024, grantedFrames: 128 });
  await vi.waitFor(() => expect(sawVector).toBe(true));

  const seed = new Y.Doc();
  const syncBytes = encodeLiveFrameSync(
    {
      binding,
      hostVector: Y.encodeStateVector(seed),
      missingStateUpdate: Y.encodeStateAsUpdate(seed),
    },
    policy.receive,
  );
  await sendToClient({
    kind: "begin",
    purpose: "initial-sync",
    transferId: 1,
    totalBytes: syncBytes.byteLength,
    digest: sha256(syncBytes),
    appliedThroughJournalCursor: 0,
  });
  await sendToClient({ kind: "chunk", transferId: 1, offset: 0, bytes: syncBytes });
  await vi.waitFor(() => expect(provider.state().status).toBe("live"));

  const sendRetry = () => {
    const latest = submits.at(-1)!;
    return sendToClient({
      kind: "result",
      result: "retry",
      deliveryId: latest.deliveryId,
      updateDigest: latest.digest,
      reason: "admission-unavailable",
    });
  };

  // Local edit triggers first submit.
  provider.doc.getMap("frontmatter").set("title", "Draft");
  await vi.waitFor(() => expect(submits).toHaveLength(1));

  // Retry 1 -> waits 250ms.
  await sendRetry();
  await vi.advanceTimersByTimeAsync(249);
  expect(submits).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(1);
  await vi.waitFor(() => expect(submits).toHaveLength(2));

  // Retry 2 -> backs off to 500ms (not 250ms!).
  await sendRetry();
  await vi.advanceTimersByTimeAsync(499);
  expect(submits).toHaveLength(2);
  await vi.advanceTimersByTimeAsync(1);
  await vi.waitFor(() => expect(submits).toHaveLength(3));

  // Retry 3 -> backs off to 1000ms.
  await sendRetry();
  await vi.advanceTimersByTimeAsync(999);
  expect(submits).toHaveLength(3);
  await vi.advanceTimersByTimeAsync(1);
  await vi.waitFor(() => expect(submits).toHaveLength(4));

  // Success resets backoff back to 250ms.
  const latest = submits.at(-1)!;
  await sendToClient({
    kind: "result",
    result: "success",
    ack: {
      deliveryId: latest.deliveryId,
      updateDigest: latest.digest,
      journalCursor: 1,
      acceptingHostEpoch: parseHostEpoch(1),
      localYDocSequence: 1,
      applicationReplayed: false,
    },
  });

  provider.doc.getMap("frontmatter").set("title", "Next");
  await vi.waitFor(() => expect(submits).toHaveLength(5));
  await sendRetry();
  await vi.advanceTimersByTimeAsync(249);
  expect(submits).toHaveLength(5);
  await vi.advanceTimersByTimeAsync(1);
  await vi.waitFor(() => expect(submits).toHaveLength(6));

  provider.close();
  server.close();
});
