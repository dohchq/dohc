import { parseHostEpoch } from "@dohc/live-session-contract/host-control";
import {
  createLiveFrameSession,
  encodeLiveFrameSync,
  LIVE_FRAME_HEADER_BYTES,
  LiveFrameError,
  type LiveFrame,
  type LiveFrameBegin,
} from "@dohc/live-session-contract/live-frame";
import type { LiveObjectBinding } from "@dohc/live-session-contract/live-object-binding";
import type { NamedLiveBrowserLimits } from "@dohc/ydoc-projection/named-live-browser-limits";
import * as Y from "yjs";
import type { LiveSocket, OpenSocket } from "../server/client";
import type { SampleOps } from "../server/sample";
import type { PageRead } from "../server/workspaceReads";
import { fromBase64 } from "./liveBridge";

// Sample pages for design review only, which the shipped Page screen reads through the sample server. The packing list
// edits live against a relay in memory that keeps its edits until the app quits; the server refuses the others, as it
// does a page no computer has opened live.

export const LIVE_PAGE = "trip/packing-list.md";

export const packing = `---
Trip: Lisbon, Nov 12–19
Owner: Ice
Itinerary: itinerary/days.md
---
Pack light: the flat has a washer, and the trams are steep.

## Clothes

- Walking shoes, already broken in
- A light jacket for the evenings by the river
- Swimwear for Cascais

## Documents

1. Passports
2. The flat's check-in code, from Maya's message
3. Train tickets to Porto, once Nova books the 8:09

> Sam: bring the adapter. Portugal uses type F.

## Shared

- Sunscreen
- First-aid kit
- A deck of cards for the train

## Before leaving

- Water the plants
- Take out the bins
- Leave a key with the neighbours
`;

const budget = `Shared costs for the Lisbon trip, split four ways.

<table><tr><td>Flat</td><td>€1,120</td></tr><tr><td>Trains</td><td>€184</td></tr></table>

See the [exchange rates][rates] before paying.

[rates]: https://example.com/rates
`;

// A long page: about 2,100 lines.
const journal = Array.from(
  { length: 350 },
  (_, entry) => `## Entry ${entry + 1}

Walked from the flat down to the river, then up through Alfama for coffee. The trams were full again.

- Spent: €${(entry % 9) + 4}
- Steps: ${8000 + entry * 13}
`,
).join("\n");

/** Each sample page's read, by its view ID. `itinerary/days.md` stands in for a file over the phone's limit. */
export const samplePageReads: ReadonlyMap<string, PageRead> = new Map<string, PageRead>([
  [`page:${LIVE_PAGE}`, { kind: "page", markdown: packing }],
  ["page:trip/budget.md", { kind: "page", markdown: budget }],
  ["page:trip/journal.md", { kind: "page", markdown: journal }],
  ["page:itinerary/days.md", { kind: "too-large" }],
]);

/**
 * The packing list's live document, as `markdownToYDoc` writes it from the text above (src/pages/sample.test.ts checks
 * it), so the phone never loads the Markdown converter.
 */
export const PACKING_DOC = "AAA=";

const LIMITS: NamedLiveBrowserLimits = {
  provider: {
    frames: {
      receive: {
        maxFrameBytes: 16_384,
        maxStateVectorBytes: 4_096,
        maxUpdateBytes: 65_536,
        maxSyncBytes: 262_144,
      },
      maxQueuedBytes: 65_536,
      maxQueuedFrames: 64,
      maxControlBytes: 4_096,
      maxControlFrames: 8,
      maxAssemblyBytes: 262_144,
    },
    maxPendingUpdateBytes: 65_536,
    maxPendingUpdates: 64,
    maxDeliveryAttempts: 4,
  },
  maxHttpResponseBytes: 65_536,
  maxSocketBufferedBytes: 65_536,
  connectTimeoutMs: 30_000,
  sendTimeoutMs: 10_000,
  drainPollMs: 50,
};
const OBJECT_ID = "sample-packing-list";
const LINEAGE = "sample";

/**
 * The server's answer to opening a page: the packing list opens live. It refuses every page in the read-only sample,
 * as in a Member's workspace without writes, and every other page, as one no computer has opened live.
 */
export const samplePageOps =
  (demo: string | null): SampleOps =>
  (name, args) =>
    name !== "openPage"
      ? undefined
      : demo === "read-only"
        ? { status: "refused", reason: "read-only" }
        : args.path === LIVE_PAGE
          ? {
              status: "ready",
              objectId: OBJECT_ID,
              lineageClaimId: LINEAGE,
              ticket: "sample",
              editorLimits: LIMITS,
            }
          : { status: "refused", reason: "live-document-without-lineage" };

const hex = (bytes: ArrayBuffer) =>
  [...new Uint8Array(bytes)].map((byte) => byte.toString(16).padStart(2, "0")).join("");

/**
 * The relay's side of the packing list's live connections, as the server's would take them: it welcomes the page,
 * grants it credit again for each frame it takes, sends the document the page lacks, and applies and acknowledges each
 * edit. The document and its edits outlive each connection.
 */
export function createSampleRelay(workspaceId: string): OpenSocket {
  const doc = new Y.Doc();
  Y.applyUpdate(doc, fromBase64(PACKING_DOC));
  const binding: LiveObjectBinding = {
    workspaceId,
    mainVersionId: "main",
    objectId: OBJECT_ID,
    lineageClaimId: LINEAGE,
    currentPath: LIVE_PAGE,
    selectorPaths: [LIVE_PAGE],
    restoreFenceGeneration: 0,
  };
  const epoch = parseHostEpoch(1);
  const policy = LIMITS.provider.frames;
  // A chunk carries its transfer and offset in 16 bytes after the header.
  const chunkBytes = policy.receive.maxFrameBytes - LIVE_FRAME_HEADER_BYTES - 16;
  let cursor = 0;

  return () => {
    const session = createLiveFrameSession("server", policy);
    const waiting: LiveFrame[] = [];
    let granted = { bytes: policy.maxQueuedBytes, frames: policy.maxQueuedFrames };
    let work = Promise.resolve();
    const socket = new RelaySocket(
      (bytes) => {
        work = work.then(() => take(bytes)).catch(() => socket.end());
      },
      () => session.close(),
    );

    // Frames wait here for the page's credit, and go out in order.
    function flush() {
      for (let frame = waiting[0]; frame && socket.readyState === 1; frame = waiting[0]) {
        try {
          const lease = session.send(frame);
          socket.deliver(lease.value);
          lease.release();
        } catch (error) {
          if (error instanceof LiveFrameError && error.reason === "credit") return;
          throw error;
        }
        waiting.shift();
      }
    }

    async function take(bytes: Uint8Array) {
      const lease = session.receive(bytes);
      const { frame, transfer } = lease.value;
      const done = transfer && { ...transfer.value, bytes: transfer.value.bytes.slice() };
      transfer?.release();
      lease.release();
      if (frame.kind === "hello") {
        waiting.push(
          { kind: "welcome", hostEpoch: epoch, receivePolicy: policy.receive },
          { kind: "credit", grantedBytes: granted.bytes, grantedFrames: granted.frames },
        );
      } else if (frame.kind === "begin" || frame.kind === "chunk") {
        granted = { bytes: granted.bytes + bytes.length, frames: granted.frames + 1 };
        waiting.push({ kind: "credit", grantedBytes: granted.bytes, grantedFrames: granted.frames });
      }
      if (done) await complete(done.begin, done.bytes);
      flush();
    }

    // A transfer the page finished: its vector, answered with what it lacks, or an edit, applied and acknowledged.
    async function complete(begin: LiveFrameBegin, content: Uint8Array) {
      if (begin.purpose === "client-vector") {
        const sync = encodeLiveFrameSync(
          {
            binding,
            hostVector: Y.encodeStateVector(doc),
            missingStateUpdate: Y.encodeStateAsUpdate(doc, content),
          },
          policy.receive,
        );
        const digest = hex(await crypto.subtle.digest("SHA-256", sync as Uint8Array<ArrayBuffer>));
        waiting.push({
          kind: "begin",
          purpose: "initial-sync",
          transferId: 1,
          totalBytes: sync.length,
          digest,
          appliedThroughJournalCursor: cursor,
        });
        for (let offset = 0; offset < sync.length; offset += chunkBytes)
          waiting.push({
            kind: "chunk",
            transferId: 1,
            offset,
            bytes: sync.subarray(offset, offset + chunkBytes),
          });
      } else if (begin.purpose === "submit-update") {
        Y.applyUpdate(doc, content);
        cursor += 1;
        waiting.push({
          kind: "result",
          result: "success",
          ack: {
            deliveryId: begin.deliveryId,
            updateDigest: begin.digest,
            journalCursor: cursor,
            acceptingHostEpoch: epoch,
            localYDocSequence: cursor,
            applicationReplayed: false,
          },
        });
      }
    }

    return socket;
  };
}

/** A socket to the relay in memory: it opens once its handlers are set, and delivers each frame later, in order. */
class RelaySocket implements LiveSocket {
  binaryType = "arraybuffer";
  readonly protocol = "dohc-live-v1";
  readyState = 0;
  onopen: (() => void) | null = null;
  onmessage: ((event: { readonly data: unknown }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  private readonly closing: (() => void)[] = [];

  constructor(
    private readonly take: (bytes: Uint8Array) => void,
    private readonly ended: () => void,
  ) {
    setTimeout(() => {
      if (this.readyState !== 0) return;
      this.readyState = 1;
      this.onopen?.();
    }, 0);
  }

  send(data: ArrayBuffer) {
    if (this.readyState === 1) this.take(new Uint8Array(data));
  }

  deliver(bytes: Uint8Array) {
    const data = bytes.slice().buffer;
    void Promise.resolve().then(() => {
      if (this.readyState === 1) this.onmessage?.({ data });
    });
  }

  close() {
    this.end();
  }

  /** Either side ends the connection; the page hears the close at once, as the test socket in liveFixtures.ts does. */
  end() {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.ended();
    this.onclose?.();
    for (const listener of this.closing) listener();
  }

  addEventListener(_type: "close", listener: () => void) {
    this.closing.push(listener);
  }
}
