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

export const OBJECT_ID = "sample-packing-list";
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

[[packing-list|The packing list]]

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
  [`page:${LIVE_PAGE}`, { kind: "page", markdown: packing, objectId: OBJECT_ID }],
  ["page:trip/budget.md", { kind: "page", markdown: budget, objectId: "sample-budget" }],
  ["page:trip/journal.md", { kind: "page", markdown: journal, objectId: "sample-journal" }],
  ["page:itinerary/days.md", { kind: "too-large" }],
]);

/**
 * The packing list's live document, as `markdownToYDoc` writes it from the text above (src/pages/sample.test.ts checks
 * it), so the phone never loads the Markdown converter.
 */
export const PACKING_DOC =
  "AYABz7PK8goAKAELZnJvbnRtYXR0ZXIJSXRpbmVyYXJ5AXcRaXRpbmVyYXJ5L2RheXMubWQoAQtmcm9udG1hdHRlcgVPd25lcgF3A0ljZSgBC2Zyb250bWF0dGVyBFRyaXABdxNMaXNib24sIE5vdiAxMuKAkzE5KAEEbWV0YQ1zY2hlbWFWZXJzaW9uAX0CKAEEbWV0YRVkb2hjRnJvbnRtYXR0ZXJTb3VyY2UBd0otLS0KVHJpcDogTGlzYm9uLCBOb3YgMTLigJMxOQpPd25lcjogSWNlCkl0aW5lcmFyeTogaXRpbmVyYXJ5L2RheXMubWQKLS0tCigBBG1ldGEjZG9oY0Zyb250bWF0dGVyU291cmNlSXRlbTpJdGluZXJhcnkBdwwyOTI0NjQ4OTExOjAoAQRtZXRhH2RvaGNGcm9udG1hdHRlclNvdXJjZUl0ZW06T3duZXIBdwwyOTI0NjQ4OTExOjEoAQRtZXRhHmRvaGNGcm9udG1hdHRlclNvdXJjZUl0ZW06VHJpcAF3DDI5MjQ2NDg5MTE6MigBCmNvbnRhaW5lcnMBMAF3CmJ1bGxldExpc3QoAQpjb250YWluZXJzBzAubG9vc2UBfigBCmNvbnRhaW5lcnMHMC5zdGFydAF9ASgBCmNvbnRhaW5lcnMGMC50eXBlAX4oAQpjb250YWluZXJzATEBdwhsaXN0SXRlbSgBCmNvbnRhaW5lcnMJMS5jaGVja2VkAXkoAQpjb250YWluZXJzATIBdwhsaXN0SXRlbSgBCmNvbnRhaW5lcnMJMi5jaGVja2VkAXkoAQpjb250YWluZXJzATMBdwhsaXN0SXRlbSgBCmNvbnRhaW5lcnMJMy5jaGVja2VkAXkoAQpjb250YWluZXJzATQBdwtvcmRlcmVkTGlzdCgBCmNvbnRhaW5lcnMHNC5sb29zZQF+KAEKY29udGFpbmVycwc0LnN0YXJ0AX0BKAEKY29udGFpbmVycwY0LnR5cGUBfigBCmNvbnRhaW5lcnMBNQF3CGxpc3RJdGVtKAEKY29udGFpbmVycwk1LmNoZWNrZWQBeSgBCmNvbnRhaW5lcnMBNgF3CGxpc3RJdGVtKAEKY29udGFpbmVycwk2LmNoZWNrZWQBeSgBCmNvbnRhaW5lcnMBNwF3CGxpc3RJdGVtKAEKY29udGFpbmVycwk3LmNoZWNrZWQBeSgBCmNvbnRhaW5lcnMBOAF3CmJsb2NrcXVvdGUoAQpjb250YWluZXJzDTguY2FsbG91dFR5cGUBdwRub3RlKAEKY29udGFpbmVycwc4LnRpdGxlAXcAKAEKY29udGFpbmVycwY4LmZvbGQBdwAoAQpjb250YWluZXJzATkBdwpidWxsZXRMaXN0KAEKY29udGFpbmVycwc5Lmxvb3NlAX4oAQpjb250YWluZXJzBzkuc3RhcnQBfQEoAQpjb250YWluZXJzBjkudHlwZQF+KAEKY29udGFpbmVycwFhAXcIbGlzdEl0ZW0oAQpjb250YWluZXJzCWEuY2hlY2tlZAF5KAEKY29udGFpbmVycwFiAXcIbGlzdEl0ZW0oAQpjb250YWluZXJzCWIuY2hlY2tlZAF5KAEKY29udGFpbmVycwFjAXcIbGlzdEl0ZW0oAQpjb250YWluZXJzCWMuY2hlY2tlZAF5KAEKY29udGFpbmVycwFkAXcKYnVsbGV0TGlzdCgBCmNvbnRhaW5lcnMHZC5sb29zZQF+KAEKY29udGFpbmVycwdkLnN0YXJ0AX0BKAEKY29udGFpbmVycwZkLnR5cGUBfigBCmNvbnRhaW5lcnMBZQF3CGxpc3RJdGVtKAEKY29udGFpbmVycwllLmNoZWNrZWQBeSgBCmNvbnRhaW5lcnMBZgF3CGxpc3RJdGVtKAEKY29udGFpbmVycwlmLmNoZWNrZWQBeSgBCmNvbnRhaW5lcnMBZwF3CGxpc3RJdGVtKAEKY29udGFpbmVycwlnLmNoZWNrZWQBeQcBCHNlcXVlbmNlAwVibG9jaygAz7PK8go0BHR5cGUBdwlwYXJhZ3JhcGgoAM+zyvIKNARwYXRoAXUAhM+zyvIKNDtQYWNrIGxpZ2h0OiB0aGUgZmxhdCBoYXMgYSB3YXNoZXIsIGFuZCB0aGUgdHJhbXMgYXJlIHN0ZWVwLofPs8ryCnEDBWJsb2NrKADPs8ryCnIFbGV2ZWwBfQIoAM+zyvIKcgR0eXBlAXcHaGVhZGluZygAz7PK8gpyBHBhdGgBdQCEz7PK8gpyB0Nsb3RoZXOHz7PK8gp8AwVibG9jaygAz7PK8gp9BHR5cGUBdwlwYXJhZ3JhcGgoAM+zyvIKfQRwYXRoAXUCdwEwdwExhM+zyvIKfSBXYWxraW5nIHNob2VzLCBhbHJlYWR5IGJyb2tlbiBpbofPs8ryCp8BAwVibG9jaygAz7PK8gqgAQR0eXBlAXcJcGFyYWdyYXBoKADPs8ryCqABBHBhdGgBdQJ3ATB3ATKEz7PK8gqgASxBIGxpZ2h0IGphY2tldCBmb3IgdGhlIGV2ZW5pbmdzIGJ5IHRoZSByaXZlcofPs8ryCs4BAwVibG9jaygAz7PK8grPAQR0eXBlAXcJcGFyYWdyYXBoKADPs8ryCs8BBHBhdGgBdQJ3ATB3ATOEz7PK8grPARRTd2ltd2VhciBmb3IgQ2FzY2Fpc4fPs8ryCuUBAwVibG9jaygAz7PK8grmAQVsZXZlbAF9AigAz7PK8grmAQR0eXBlAXcHaGVhZGluZygAz7PK8grmAQRwYXRoAXUAhM+zyvIK5gEJRG9jdW1lbnRzh8+zyvIK8gEDBWJsb2NrKADPs8ryCvMBBHR5cGUBdwlwYXJhZ3JhcGgoAM+zyvIK8wEEcGF0aAF1AncBNHcBNYTPs8ryCvMBCVBhc3Nwb3J0c4fPs8ryCv4BAwVibG9jaygAz7PK8gr/AQR0eXBlAXcJcGFyYWdyYXBoKADPs8ryCv8BBHBhdGgBdQJ3ATR3ATaEz7PK8gr/AS1UaGUgZmxhdCdzIGNoZWNrLWluIGNvZGUsIGZyb20gTWF5YSdzIG1lc3NhZ2WHz7PK8gquAgMFYmxvY2soAM+zyvIKrwIEdHlwZQF3CXBhcmFncmFwaCgAz7PK8gqvAgRwYXRoAXUCdwE0dwE3hM+zyvIKrwIwVHJhaW4gdGlja2V0cyB0byBQb3J0bywgb25jZSBOb3ZhIGJvb2tzIHRoZSA4OjA5h8+zyvIK4QIDBWJsb2NrKADPs8ryCuICBHR5cGUBdwlwYXJhZ3JhcGgoAM+zyvIK4gIEcGF0aAF1AXcBOITPs8ryCuICLVNhbTogYnJpbmcgdGhlIGFkYXB0ZXIuIFBvcnR1Z2FsIHVzZXMgdHlwZSBGLofPs8ryCpEDAwVibG9jaygAz7PK8gqSAwVsZXZlbAF9AigAz7PK8gqSAwR0eXBlAXcHaGVhZGluZygAz7PK8gqSAwRwYXRoAXUAhM+zyvIKkgMGU2hhcmVkh8+zyvIKmwMDBWJsb2NrKADPs8ryCpwDBHR5cGUBdwlwYXJhZ3JhcGgoAM+zyvIKnAMEcGF0aAF1AncBOXcBYYTPs8ryCpwDCVN1bnNjcmVlbofPs8ryCqcDAwVibG9jaygAz7PK8gqoAwR0eXBlAXcJcGFyYWdyYXBoKADPs8ryCqgDBHBhdGgBdQJ3ATl3AWKEz7PK8gqoAw1GaXJzdC1haWQga2l0h8+zyvIKtwMDBWJsb2NrKADPs8ryCrgDBHR5cGUBdwlwYXJhZ3JhcGgoAM+zyvIKuAMEcGF0aAF1AncBOXcBY4TPs8ryCrgDHUEgZGVjayBvZiBjYXJkcyBmb3IgdGhlIHRyYWluh8+zyvIK1wMDBWJsb2NrKADPs8ryCtgDBWxldmVsAX0CKADPs8ryCtgDBHR5cGUBdwdoZWFkaW5nKADPs8ryCtgDBHBhdGgBdQCEz7PK8grYAw5CZWZvcmUgbGVhdmluZ4fPs8ryCukDAwVibG9jaygAz7PK8grqAwR0eXBlAXcJcGFyYWdyYXBoKADPs8ryCuoDBHBhdGgBdQJ3AWR3AWWEz7PK8grqAxBXYXRlciB0aGUgcGxhbnRzh8+zyvIK/AMDBWJsb2NrKADPs8ryCv0DBHR5cGUBdwlwYXJhZ3JhcGgoAM+zyvIK/QMEcGF0aAF1AncBZHcBZoTPs8ryCv0DEVRha2Ugb3V0IHRoZSBiaW5zh8+zyvIKkAQDBWJsb2NrKADPs8ryCpEEBHR5cGUBdwlwYXJhZ3JhcGgoAM+zyvIKkQQEcGF0aAF1AncBZHcBZ4TPs8ryCpEEH0xlYXZlIGEga2V5IHdpdGggdGhlIG5laWdoYm91cnMA";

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
const LINEAGE = "sample";

/**
 * The server's answer to opening a page: the packing list opens live. It refuses every other page, as one no computer
 * has opened live.
 */
export const samplePageOps: SampleOps = (name, args) =>
  name === "pagePeople"
    ? { ok: true, people: [], more: 0 }
    : name !== "openPage"
      ? undefined
      : args.path === LIVE_PAGE
        ? {
            status: "ready",
            objectId: OBJECT_ID,
            lineageClaimId: LINEAGE,
            ticket: "sample",
            editorLimits: LIMITS,
          }
        : { status: "refused", reason: "live-document-without-lineage" };

/** Who has the packing list open: one more person at each read, so a test can tell how often it was read. */
export function createSamplePeople(): SampleOps {
  const people = ["Sam", "Maya", null, "Lee", "Ana"].map((name) => ({ name }));
  let reads = 0;
  return (name, args) =>
    name === "pagePeople" && args.objectId === OBJECT_ID
      ? { ok: true, people: people.slice(0, ++reads), more: 0 }
      : undefined;
}

const hex = (bytes: ArrayBuffer) =>
  [...new Uint8Array(bytes)].map((byte) => byte.toString(16).padStart(2, "0")).join("");

/**
 * An edit made elsewhere while the page is open. An edit made here brings it in sooner, so a test's typing is always
 * under way when it comes.
 */
const ELSEWHERE = {
  after: "the flat has a washer",
  text: " and a dryer",
  ms: 60_000,
  soonMs: 2_000,
};

/**
 * The relay's side of the packing list's live connections, as the server's would take them: it welcomes the page,
 * grants it credit again for each frame it takes, sends the document the page lacks, and applies and acknowledges each
 * edit. The document and its edits outlive each connection. With `arrivals`, an edit also comes in from elsewhere.
 */
export function createSampleRelay(workspaceId: string, arrivals = false): OpenSocket {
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

  /** The update that puts `text` after `after` in the page, as another editor's typing would. */
  function editElsewhere(after: string, text: string): Uint8Array | null {
    const sequence = doc.getText("sequence");
    const before = Y.encodeStateVector(doc);
    let at = 0;
    for (const { insert } of sequence.toDelta() as { insert: unknown }[]) {
      const found = typeof insert === "string" ? insert.indexOf(after) : -1;
      if (found >= 0) {
        sequence.insert(at + found + after.length, text);
        return Y.encodeStateAsUpdate(doc, before);
      }
      at += typeof insert === "string" ? insert.length : 1;
    }
    return null;
  }

  return () => {
    const session = createLiveFrameSession("server", policy);
    const waiting: LiveFrame[] = [];
    let granted = { bytes: policy.maxQueuedBytes, frames: policy.maxQueuedFrames };
    let work = Promise.resolve();
    let transferId = 0;
    let arriving: ReturnType<typeof setTimeout> | undefined;
    const socket = new RelaySocket(
      (bytes) => {
        work = work.then(() => take(bytes)).catch(() => socket.end());
      },
      () => {
        clearTimeout(arriving);
        session.close();
      },
    );

    let arrived = !arrivals;
    function arriveIn(ms: number) {
      clearTimeout(arriving);
      if (arrived) return;
      arriving = setTimeout(() => {
        arrived = true;
        work = work
          .then(async () => {
            const update = editElsewhere(ELSEWHERE.after, ELSEWHERE.text);
            if (!update) return;
            cursor += 1;
            await transfer({ purpose: "applied-update", journalCursor: cursor }, update);
            flush();
          })
          .catch(() => socket.end());
      }, ms);
    }

    async function transfer(
      begin:
        | { purpose: "initial-sync"; appliedThroughJournalCursor: number }
        | { purpose: "applied-update"; journalCursor: number },
      bytes: Uint8Array,
    ) {
      const id = ++transferId;
      const digest = hex(await crypto.subtle.digest("SHA-256", bytes as Uint8Array<ArrayBuffer>));
      waiting.push({
        kind: "begin",
        transferId: id,
        totalBytes: bytes.length,
        digest,
        ...begin,
      } as LiveFrameBegin);
      for (let offset = 0; offset < bytes.length; offset += chunkBytes)
        waiting.push({
          kind: "chunk",
          transferId: id,
          offset,
          bytes: bytes.subarray(offset, offset + chunkBytes),
        });
    }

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
        waiting.push({
          kind: "credit",
          grantedBytes: granted.bytes,
          grantedFrames: granted.frames,
        });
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
        await transfer({ purpose: "initial-sync", appliedThroughJournalCursor: cursor }, sync);
        arriveIn(ELSEWHERE.ms);
      } else if (begin.purpose === "submit-update") {
        Y.applyUpdate(doc, content);
        cursor += 1;
        arriveIn(ELSEWHERE.soonMs);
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
