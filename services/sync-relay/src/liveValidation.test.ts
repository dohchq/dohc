import * as childProcess from "node:child_process";
import { createRequire } from "node:module";
import { afterEach, expect, it, vi } from "vitest";
import { markdownToYDoc } from "@dohc/ydoc-projection";
import { createLiveValidationExecutor } from "./liveValidation.js";
import { nestedEmphasis } from "./liveValidation.fixture.js";

import {
  registered,
  cleanupLiveDeliveryFixtures,
} from "../../../packages/ydoc-projection/src/liveCommittedDeliveryTestSupport.js";

vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
}));

const { encodeStateAsUpdate } = createRequire(
  new URL("../../../packages/ydoc-projection/package.json", import.meta.url),
)("yjs") as {
  encodeStateAsUpdate(doc: ReturnType<typeof markdownToYDoc>): Uint8Array;
};
const policy = {
  maxStructVisits: 1_000_000,
  maxValueNodeVisits: 5_000_000,
  maxDecodedPayloadByteVisits: 100_000_000,
  maxStructClientGroupVisits: 1_000_000,
  maxDeleteClientGroupVisits: 1_000_000,
  maxDeleteIntervalVisits: 1_000_000,
  maxIndexOperations: 10_000_000,
};
const pools: ReturnType<typeof createLiveValidationExecutor>[] = [];
afterEach(async () => {
  await Promise.all(pools.splice(0).map((pool) => pool.close()));
  cleanupLiveDeliveryFixtures();
});
function fixture(checkTimeLimitMs?: number) {
  const pool = createLiveValidationExecutor(undefined, undefined, checkTimeLimitMs);
  pools.push(pool);
  const doc = markdownToYDoc("A **shared** document");
  const checkpoint = encodeStateAsUpdate(doc);
  doc.destroy();
  const input = {
    document: {
      workspaceId: "workspace",
      mainVersionId: "main",
      objectId: "object",
      lineageClaimId: "lineage",
    },
    currentPath: "note.md",
    checkpoint,
    suffix: [],
    candidate: Uint8Array.of(0, 0),
  };
  return { pool, input, validate: pool.validator(policy) };
}

it("bounds concurrent work and cancels active jobs", async () => {
  const { input, validate } = fixture(),
    abort = new AbortController();
  const first = Promise.resolve(validate(input, abort.signal));
  const rejected = expect(first).rejects.toThrow("cancelled");
  const second = Promise.resolve(validate(input));
  expect(validate.hasCapacity?.()).toBe(false);
  const busy = await validate(input);
  expect(busy).toMatchObject({ kind: "retry", reason: "admission-unavailable" });
  if (busy.kind !== "retry") throw Error("Expected busy pool");
  let ready = false;
  const available = busy.waitForCapacity().then(() => {
    ready = true;
  });
  const cancelled = new AbortController();
  const cancelWait = expect(busy.waitForCapacity(cancelled.signal)).rejects.toThrow("stop waiting");
  cancelled.abort(new Error("stop waiting"));
  await cancelWait;
  expect(ready).toBe(false);
  abort.abort(new Error("cancelled"));
  await rejected;
  expect(validate.hasCapacity?.()).toBe(false);
  await available;
  expect(validate.hasCapacity?.()).toBe(true);
  expect((await second).kind).toBe("accepted");
});

it("closes without leaving a pending validation request", async () => {
  const { pool, input, validate } = fixture();
  const fork = childProcess.fork;
  let held = false;
  const worker = vi.spyOn(childProcess, "fork").mockImplementationOnce((...args) => {
    const child = fork(...args);
    // Hold the request at the IPC boundary so a fast reply cannot beat shutdown.
    vi.spyOn(child, "send").mockImplementationOnce(() => {
      held = true;
      return true;
    });
    return child;
  });
  try {
    const active = Promise.resolve(validate(input));
    await Promise.all([expect(active).rejects.toThrow("exited"), pool.close()]);
    expect(held).toBe(true);
    await expect(validate(input)).rejects.toThrow("closed");
  } finally {
    worker.mockRestore();
  }
});

it("fails a job whose child exits abnormally, and replaces the child", async () => {
  const { input, validate } = fixture();
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  const written = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  // The child cannot read a missing input and exits with an uncaught error.
  try {
    await expect(validate(null as never)).rejects.toThrow("exited");
    await vi.waitFor(() =>
      expect(
        log.mock.calls.some(([line]) =>
          /^\[live-validation\] withheld \d+ stderr lines? that can name files\.$/.test(
            String(line),
          ),
        ),
      ).toBe(true),
    );
    expect(JSON.stringify([log.mock.calls, written.mock.calls])).not.toMatch(
      /TypeError|liveValidationWorker/,
    );
  } finally {
    log.mockRestore();
    written.mockRestore();
  }
  expect(validate.hasCapacity?.()).toBe(true);
  expect((await validate(input)).kind).toBe("accepted");
});

it("kills a child at its deadline and keeps its slot until the child exits", async () => {
  const { pool, input, validate } = fixture(60_000),
    { checkpoint } = nestedEmphasis(3000);
  const work = { document: input.document, currentPath: input.currentPath, checkpoint };
  const held = new AbortController(),
    other = Promise.resolve(pool.normalizeSettlement(work, held.signal)).catch(
      (error: unknown) => error,
    );
  await expect(pool.normalizeSettlement(work, AbortSignal.timeout(2_000))).rejects.toThrow(
    "timeout",
  );
  expect(validate.hasCapacity?.()).toBe(false);
  // The other job runs far longer than the test, so only the killed child's exit frees a slot.
  await validate.waitForCapacity!();
  expect((await validate(input)).kind).toBe("accepted");
  held.abort(new Error("released"));
  expect(await other).toMatchObject({ message: "released" });
}, 60_000);

it("commits and recovers worker evidence without changing an exact replay", async () => {
  const f = registered({ deployment: true }),
    pool = createLiveValidationExecutor();
  try {
    const template = f.capture(f.update("payload", "small"));
    const read = f.storage.readLiveUpdateJournalCut({ document: template.cutToken.document });
    if (read.kind !== "cut") throw Error("Expected journal cut");
    const input = {
      ...template,
      metadata: { ...template.metadata, deliveryId: "worker" },
      cutToken: read.cut,
    };
    const validation = await pool.validator(policy)({
      document: read.cut.document,
      currentPath: read.cut.currentPath,
      checkpoint: read.cut.checkpoint.bytes,
      suffix: read.cut.suffix.map((row) => row.bytes),
      candidate: input.updateBytes,
    });
    if (validation.kind !== "accepted") throw Error("Expected accepted worker evidence");
    expect(Object.hasOwn(validation.evidence, "stateUpdate")).toBe(false);
    const accepted = f.storage.commitLiveUpdateJournal({ ...input, validation });
    expect(accepted.result).toMatchObject({ kind: "accepted", replayed: false });
    const before = f.raw
      .prepare(
        "SELECT update_digest,validation_checkpoint_sha256,validation_checkpoint_bytes FROM sync_relay_live_update_journal WHERE journal_cursor=1",
      )
      .get()!;
    expect(before.validation_checkpoint_bytes).toBeNull();
    expect(before.validation_checkpoint_sha256).toBeNull();
    expect(f.storage.commitLiveUpdateJournal({ ...input, validation }).result).toMatchObject({
      kind: "accepted",
      replayed: true,
    });
    expect(
      f.raw
        .prepare(
          "SELECT update_digest,validation_checkpoint_sha256,validation_checkpoint_bytes FROM sync_relay_live_update_journal WHERE journal_cursor=1",
        )
        .get(),
    ).toEqual(before);
    expect(
      f.storage.readCommittedLiveUpdate({
        host: input.host,
        document: input.cutToken.document,
        journalCursor: 1,
      }),
    ).toEqual({ kind: "committed", admitted: accepted.admitted });
  } finally {
    await pool.close();
    f.close();
  }
}, 30_000);
