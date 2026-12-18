import { createHash } from "node:crypto";
import { parseHostEpoch } from "@dohc/live-session-contract/host-control";
import type { LiveUpdateReceipt } from "@dohc/live-session-contract/live-update-admission";
import { describe, expect, it } from "vitest";
import type { DaemonRequesterClient } from "../live/daemonLiveAdapter";
import type { JsonValue, Request, Response, WorkspaceHandle } from "../protocol";
import { OwnerYDocOutbox, OwnerYDocOutboxReadChangedError } from "./ownerYDocOutbox.js";

const WORKSPACE = "owner-outbox-receipt-test" as WorkspaceHandle;
const SENTINEL = new Error("invalid receipt reached sendRequest");

class RecordingRequester implements DaemonRequesterClient {
  readonly requests: Request[] = [];

  constructor(private readonly refuseRequests = false) {}

  async sendRequest(request: Request): Promise<Response> {
    this.requests.push(request);
    if (this.refuseRequests) throw SENTINEL;
    return {
      id: request.id,
      result: {
        acknowledged: 2,
        pendingBytes: 0,
        oldestEntryAtMs: null,
      },
    };
  }
}

function receipt(
  acceptingHostEpoch: number,
  journalCursor: number,
  suffix = "1",
): LiveUpdateReceipt {
  return {
    deliveryId: `delivery-${suffix}`,
    updateDigest: suffix.repeat(64).slice(0, 64),
    acceptingHostEpoch: parseHostEpoch(acceptingHostEpoch),
    journalCursor,
  };
}

function outbox(client: DaemonRequesterClient): OwnerYDocOutbox {
  return new OwnerYDocOutbox(client, WORKSPACE);
}

describe("OwnerYDocOutbox Try again", () => {
  const binding = {
    workspaceId: "workspace",
    mainVersionId: "main",
    objectId: "object",
    lineageClaimId: "a".repeat(64),
    currentPath: "a.md",
    selectorPaths: ["a.md"],
    restoreFenceGeneration: 3,
  };

  it("asks the engine for one more attempt at the binding generation the owner saw", async () => {
    const requests: Request[] = [];
    const client: DaemonRequesterClient = {
      async sendRequest(request) {
        requests.push(request);
        return { id: request.id, result: { retryDeliveryId: "delivery-1" } };
      },
    };
    expect(await outbox(client).retry({ outboxId: "outbox", binding })).toEqual({
      retryDeliveryId: "delivery-1",
    });
    expect(requests).toMatchObject([
      {
        workspace: WORKSPACE,
        method: "ydoc.ownerOutbox.retry",
        params: { outboxId: "outbox", binding },
      },
    ]);
  });

  it("records a refusal with the head it refused and its key, and other quarantines without one", async () => {
    const requests: Request[] = [];
    const client: DaemonRequesterClient = {
      async sendRequest(request) {
        requests.push(request);
        return { id: request.id, result: { quarantined: true } };
      },
    };
    await outbox(client).quarantine({
      outboxId: "outbox",
      reason: "invalid-update",
      refusal: { deliveryId: "delivery-1", key: "refusal-1" },
    });
    await outbox(client).quarantine({
      outboxId: "outbox",
      reason: "binding-changed",
      observedBinding: binding,
    });
    expect(requests.map((request) => request.params)).toEqual([
      {
        outboxId: "outbox",
        reason: "invalid-update",
        refusal: { deliveryId: "delivery-1", key: "refusal-1" },
      },
      { outboxId: "outbox", reason: "binding-changed", observedBinding: binding },
    ]);
  });
});

describe("OwnerYDocOutbox restore-fenced discovery", () => {
  const binding = {
    workspaceId: "workspace",
    mainVersionId: "main",
    objectId: "object",
    lineageClaimId: "a".repeat(64),
    currentPath: "a.md",
    selectorPaths: ["a.md"],
    restoreFenceGeneration: 3,
  };
  const row = { outboxId: "old-queue", binding, pendingBytes: 12 };
  function requester(reply: JsonValue, requests: Request[] = []): DaemonRequesterClient {
    return {
      async sendRequest(request) {
        requests.push(request);
        return { id: request.id, result: reply };
      },
    };
  }

  it("lists retained queues with their earlier binding and a continuation", async () => {
    const requests: Request[] = [];
    const client = outbox(requester({ queues: [row], next: row.outboxId }, requests));
    expect(await client.listRestoreFenced({ after: "earlier", limit: 1 })).toEqual({
      queues: [row],
      next: row.outboxId,
    });
    expect(requests).toMatchObject([
      {
        workspace: WORKSPACE,
        method: "ydoc.ownerOutbox.listRestoreFenced",
        params: { after: "earlier", limit: 1 },
      },
    ]);
  });

  it("rejects malformed or unbounded discovery responses", async () => {
    for (const reply of [
      { queues: [{ ...row, pendingBytes: 0 }], next: null },
      { queues: [{ ...row, oldestEntryAtMs: null }], next: null },
      { queues: [{ ...row, binding: { ...binding, restoreFenceGeneration: -1 } }], next: null },
      { queues: [row, row], next: null },
      { queues: [row], next: "another-queue" },
      { queues: [], next: "old-queue" },
      { queues: [row], next: null, extra: true },
    ]) {
      await expect(outbox(requester(reply)).listRestoreFenced({ limit: 1 })).rejects.toThrow(
        TypeError,
      );
    }
  });
});

describe("OwnerYDocOutbox receipt boundary", () => {
  it("sends a taken receipt as one, and checks it before sendRequest", async () => {
    const client = new RecordingRequester();
    await expect(outbox(client).acknowledgeTaken("outbox-1", receipt(1, 7))).resolves.toEqual({
      acknowledged: 2,
      pendingBytes: 0,
      oldestEntryAtMs: null,
    });
    expect(client.requests).toHaveLength(1);
    expect(client.requests[0]).toMatchObject({
      method: "ydoc.ownerOutbox.acknowledgeTaken",
      params: { outboxId: "outbox-1", receipt: receipt(1, 7) },
      workspace: WORKSPACE,
    });
    await expect(
      outbox(client).acknowledgeTaken("outbox-1", { ...receipt(1, 1), journalCursor: 0 as never }),
    ).rejects.toThrow(TypeError);
    expect(client.requests).toHaveLength(1);
  });

  it("refuses the complete receipt array when one receipt is invalid", async () => {
    const client = new RecordingRequester(true);
    const invalid = {
      ...receipt(2, 2, "2"),
      acceptingHostEpoch: 0 as never,
    };

    await expect(outbox(client).acknowledge("outbox-1", [receipt(1, 1), invalid])).rejects.toThrow(
      TypeError,
    );
    expect(client.requests).toEqual([]);
  });
});

describe("OwnerYDocOutbox pending byte boundary", () => {
  const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
  function pendingResult() {
    return {
      outboxId: "outbox-1",
      binding: {
        workspaceId: "workspace-1",
        mainVersionId: "main",
        objectId: "object-1",
        lineageClaimId: "lineage-1",
        currentPath: "notes/owner.md",
        selectorPaths: ["notes/owner.md"],
        restoreFenceGeneration: 1,
      },
      baseUpdateDigest: sha(new Uint8Array([0, 1])),
      baseUpdateBase64: "AAE=",
      state: "active",
      pendingBytes: 3,
      oldestEntryAtMs: 1,
      entries: [
        {
          sequence: 1,
          appendKey: "append-1",
          deliveryId: "delivery-1",
          updateDigest: sha(new Uint8Array([2, 3, 4])),
          updateBase64: "AgME",
          byteLength: 3,
          createdAtMs: 1,
        },
      ],
      quarantineReason: null as string | null,
      observedBinding: null,
      retryDeliveryId: null as string | null,
    };
  }

  function pages(result: ReturnType<typeof pendingResult>, chunkSize = 31) {
    const { entries, baseUpdateBase64, ...header } = result;
    const base = Buffer.from(baseUpdateBase64, "base64");
    const snapshot = "a".repeat(64);
    const parts = [
      {
        part: "header",
        sequence: 0,
        bytes: Buffer.from(
          JSON.stringify({
            frozenAtRefusedSeed: false,
            checkpointDigest: null,
            recoveryCheckpointDigest: null,
            ...header,
            baseByteLength: base.length,
            pendingEntryCount: entries.length,
            nextSequence: Math.max(0, ...entries.map((entry) => entry.sequence)) + 1,
            firstEntryCursor: entries[0]
              ? { snapshot, part: "entryHeader", sequence: entries[0].sequence, offset: 0 }
              : null,
          }),
        ),
      },
      { part: "base", sequence: 0, bytes: base },
      ...entries.flatMap(({ updateBase64, ...entry }) => [
        {
          part: "entryHeader",
          sequence: entry.sequence,
          bytes: Buffer.from(JSON.stringify(entry)),
        },
        { part: "update", sequence: entry.sequence, bytes: Buffer.from(updateBase64, "base64") },
      ]),
    ];
    const resultPages = parts.flatMap(({ part, sequence, bytes }) => {
      const offsets = Array.from(
        { length: Math.max(1, Math.ceil(bytes.length / chunkSize)) },
        (_, i) => i * chunkSize,
      );
      return offsets.map((offset) => ({
        kind: "page",
        snapshot,
        part,
        sequence,
        offset,
        totalBytes: bytes.length,
        digest: sha(bytes),
        bytesBase64: bytes.subarray(offset, offset + chunkSize).toString("base64"),
        nextCursor: null as null | {
          snapshot: string;
          part: string;
          sequence: number;
          offset: number;
        },
      }));
    });
    resultPages.forEach((page, index) => {
      const next = resultPages[index + 1];
      if (next !== undefined)
        page.nextCursor = {
          snapshot,
          part: next.part,
          sequence: next.sequence,
          offset: next.offset,
        };
    });
    return resultPages;
  }

  function reader(responses: ReturnType<typeof pages>, changedAt?: number) {
    const requests: Request[] = [];
    const client = outbox({
      async sendRequest(request) {
        const index = requests.push(request) - 1;
        const expected =
          index === 0
            ? { outboxId: "outbox-1" }
            : {
                outboxId: "outbox-1",
                cursor: responses[index - 1]?.nextCursor,
              };
        expect(request.params).toEqual(expected);
        if (index === changedAt) return { id: request.id, result: { kind: "readChanged" } };
        const result = responses[index];
        if (result === undefined) throw new Error("Read exceeded the finite fixture.");
        return { id: request.id, result };
      },
    });
    return {
      read: () => client.readPending("outbox-1"),
      readHead: () => client.readHead("outbox-1"),
      requests,
    };
  }

  function read(result: ReturnType<typeof pendingResult>) {
    return reader(pages(result)).read();
  }

  function deliveryReader(
    responses: ReturnType<typeof pages>,
    binding: ReturnType<typeof pendingResult>["binding"],
    changedAt?: number,
  ) {
    const requests: Request[] = [];
    const client = outbox({
      async sendRequest(request) {
        requests.push(request);
        if (requests.length === changedAt)
          return { id: request.id, result: { kind: "readChanged" } };
        const cursor = (
          request.params as { cursor?: { part: string; sequence: number; offset: number } }
        ).cursor;
        const page =
          cursor === undefined
            ? responses[0]
            : responses.find(
                (page) =>
                  page.part === cursor.part &&
                  page.sequence === cursor.sequence &&
                  page.offset === cursor.offset,
              );
        if (!page) throw new Error("Cursor is outside the fixture.");
        return { id: request.id, result: page };
      },
    });
    return { requests, read: () => client.readDeliveryHead("outbox-1", binding) };
  }

  it("preserves non-empty base and update bytes with matching accounting", async () => {
    const pending = await read(pendingResult());
    expect(pending.baseUpdate).toEqual(new Uint8Array([0, 1]));
    expect(pending.entries[0]?.update).toEqual(new Uint8Array([2, 3, 4]));
    expect(pending.entries[0]?.byteLength).toBe(3);
  });

  it("assembles individually split blobs and multiple entries without returning partial bytes", async () => {
    const result = pendingResult();
    const base = Buffer.alloc(257, 17);
    const update = Buffer.alloc(263, 23);
    result.baseUpdateBase64 = base.toString("base64");
    result.baseUpdateDigest = sha(base);
    result.entries[0]!.updateBase64 = update.toString("base64");
    result.entries[0]!.updateDigest = sha(update);
    result.entries[0]!.byteLength = update.length;
    result.entries.push({
      ...result.entries[0]!,
      sequence: 3,
      deliveryId: "delivery-3",
      appendKey: "append-3",
    });
    result.pendingBytes = update.length * 2;
    const responses = pages(result, 11);
    const run = reader(responses);
    const pending = await run.read();
    expect(pending.baseUpdate).toEqual(new Uint8Array(base));
    expect(pending.entries.map((entry) => entry.sequence)).toEqual([1, 3]);
    expect(pending.entries.map((entry) => entry.update)).toEqual([
      new Uint8Array(update),
      new Uint8Array(update),
    ]);
    expect(run.requests).toHaveLength(responses.length);
  });

  function nativeSourceOf(
    result: ReturnType<typeof pendingResult>,
    origin: Record<string, unknown>,
  ) {
    return {
      binding: result.binding,
      adoptionId: "adoption-1",
      nativeSequence: 4,
      updateDigest: result.entries[0]!.updateDigest,
      origin,
    };
  }

  it("refuses a native source recorded for other bytes", async () => {
    const result = pendingResult();
    Object.assign(result.entries[0]!, {
      nativeSource: {
        ...nativeSourceOf(result, { kind: "adoptionSeed" }),
        updateDigest: "f".repeat(64),
      },
    });
    await expect(read(result)).rejects.toThrow("Invalid native source.");
  });

  function checkpointPages(checkpoint: Buffer) {
    const snapshot = "a".repeat(64);
    const offsets = [0, 4].filter((offset) => offset < checkpoint.length);
    return offsets.map((offset, index) => ({
      kind: "page",
      snapshot,
      part: "checkpoint",
      sequence: 0,
      offset,
      totalBytes: checkpoint.length,
      digest: sha(checkpoint),
      bytesBase64: checkpoint.subarray(offset, offset + 4).toString("base64"),
      nextCursor:
        offsets[index + 1] === undefined
          ? null
          : { snapshot, part: "checkpoint", sequence: 0, offset: offsets[index + 1]! },
    }));
  }

  function cursorReader(responses: ReturnType<typeof pages>) {
    const parts: string[] = [];
    const client = outbox({
      async sendRequest(request) {
        const cursor = (
          request.params as { cursor?: { part: string; sequence: number; offset: number } }
        ).cursor;
        const page =
          cursor === undefined
            ? responses[0]
            : responses.find(
                (page) =>
                  page.part === cursor.part &&
                  page.sequence === cursor.sequence &&
                  page.offset === cursor.offset,
              );
        if (!page) throw new Error("Cursor is outside the fixture.");
        parts.push(page.part);
        return { id: request.id, result: page };
      },
    });
    return { client, parts };
  }

  it("reads a recovery's checkpoint after the whole queue, and none for a queue without a binding", async () => {
    const checkpoint = Buffer.from([9, 8, 7, 6, 5, 4]);
    const bound = {
      ...pendingResult(),
      state: "quarantined",
      quarantineReason: "invalid-update",
      checkpointDigest: sha(checkpoint),
    };
    const recovering = cursorReader([...pages(bound, 5), ...checkpointPages(checkpoint)]);
    const recovery = await recovering.client.readRecovery("outbox-1");
    expect(recovery.checkpoint).toEqual(new Uint8Array(checkpoint));
    expect(recovery.checkpointDigest).toBe(sha(checkpoint));
    expect(recovery.entries[0]?.update).toEqual(new Uint8Array([2, 3, 4]));
    expect(recovering.parts.slice(-2)).toEqual(["checkpoint", "checkpoint"]);
    expect(recovering.parts.indexOf("checkpoint")).toBeGreaterThan(
      recovering.parts.lastIndexOf("update"),
    );
    const withoutBinding = { ...pendingResult(), checkpointDigest: null };
    const unbound = cursorReader(pages(withoutBinding, 5));
    expect(await unbound.client.readRecovery("outbox-1")).toMatchObject({
      checkpoint: null,
      checkpointDigest: null,
    });
    expect(unbound.parts).not.toContain("checkpoint");
    const delivering = cursorReader([...pages(bound, 5), ...checkpointPages(checkpoint)]);
    expect(await delivering.client.readPending("outbox-1")).not.toHaveProperty("checkpoint");
    expect(delivering.parts).not.toContain("checkpoint");
  });

  it("reads a checkpoint that changed since the header, or between its pages, as a changed read", async () => {
    const checkpoint = Buffer.from([9, 8, 7, 6, 5, 4]),
      successor = Buffer.from([1, 2, 3, 4, 5, 6, 7]);
    const bound = {
      ...pendingResult(),
      state: "quarantined",
      quarantineReason: "invalid-update",
      checkpointDigest: sha(checkpoint),
    };
    const [first] = checkpointPages(checkpoint),
      [, second] = checkpointPages(successor);
    const betweenPages = cursorReader([...pages(bound, 5), first!, second!]);
    await expect(betweenPages.client.readRecovery("outbox-1")).rejects.toBeInstanceOf(
      OwnerYDocOutboxReadChangedError,
    );
    const sinceHeader = cursorReader([...pages(bound, 5), ...checkpointPages(successor)]);
    await expect(sinceHeader.client.readRecovery("outbox-1")).rejects.toBeInstanceOf(
      OwnerYDocOutboxReadChangedError,
    );
    const [header] = pages(bound, 5),
      advanced = { ...bound, checkpointDigest: sha(successor) };
    const duringHeader = cursorReader([
      header!,
      ...pages(advanced, 5).slice(1),
      ...checkpointPages(successor),
    ]);
    await expect(duringHeader.client.readRecovery("outbox-1")).rejects.toBeInstanceOf(
      OwnerYDocOutboxReadChangedError,
    );
    const presenceOnly = { ...bound, checkpointDigest: "present" };
    const malformed = cursorReader([...pages(presenceOnly, 5), ...checkpointPages(checkpoint)]);
    await expect(malformed.client.readRecovery("outbox-1")).rejects.toThrow(
      "checkpointDigest must be a SHA-256 digest.",
    );
  });

  it("refuses a damaged delivery head before returning an entry", async () => {
    for (const damage of [
      "binding",
      "base-digest",
      "base-length",
      "cursor-snapshot",
      "cursor-sequence",
      "missing-cursor",
      "update-hash",
      "changed",
    ]) {
      const result = pendingResult();
      result.binding.lineageClaimId = result.baseUpdateDigest;
      const expected = { ...result.binding };
      if (damage === "binding") result.binding.objectId = "other";
      if (damage === "base-digest") result.baseUpdateDigest = "f".repeat(64);
      const responses = pages(result, 4096),
        header = responses[0]!;
      const raw = JSON.parse(Buffer.from(header.bytesBase64, "base64").toString());
      if (damage === "base-length") raw.baseByteLength = 0;
      if (damage === "cursor-snapshot") raw.firstEntryCursor.snapshot = "f".repeat(64);
      if (damage === "cursor-sequence") raw.firstEntryCursor.sequence = raw.nextSequence;
      if (damage === "missing-cursor") delete raw.firstEntryCursor;
      const bytes = Buffer.from(JSON.stringify(raw));
      header.bytesBase64 = bytes.toString("base64");
      header.digest = sha(bytes);
      header.totalBytes = bytes.length;
      if (damage === "update-hash")
        responses.find((page) => page.part === "update")!.bytesBase64 = "BQYH";
      const run = deliveryReader(responses, expected, damage === "changed" ? 3 : undefined);
      await expect(run.read()).rejects.toThrow();
      expect(run.requests.length).toBeLessThanOrEqual(3);
    }
  });

  it("refuses corrupt blob bytes even when the advertised length is unchanged", async () => {
    const responses = pages(pendingResult());
    const update = responses.find((page) => page.part === "update")!;
    update.bytesBase64 = "BQYH";
    await expect(reader(responses).read()).rejects.toThrow("digest does not match");
    await expect(reader(responses).readHead()).rejects.toThrow("digest does not match");
  });
});
