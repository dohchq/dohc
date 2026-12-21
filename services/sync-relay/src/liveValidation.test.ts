import * as childProcess from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, expect, it, vi } from "vitest";
import { markdownToYDoc } from "@dohc/ydoc-projection";
import { createLiveMarkdownJournalValidator } from "@dohc/ydoc-projection/live-journal-validation";
import { createLiveValidationExecutor } from "./liveValidation.js";

import {
  registered,
  cleanupLiveDeliveryFixtures,
} from "../../../packages/ydoc-projection/src/liveCommittedDeliveryTestSupport.js";

vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
}));

// The projection's own Yjs, as a note it makes is one of its documents.
const Y = createRequire(new URL("../../../packages/ydoc-projection/package.json", import.meta.url))(
  "yjs",
) as typeof import("yjs");
const { encodeStateAsUpdate } = Y;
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

/** A note's journal as the relay holds it, and one page typing into the note. */
function typedNote(objectId: string) {
  const note = markdownToYDoc("A **shared** document");
  const checkpoint = Y.encodeStateAsUpdate(note);
  const page = new Y.Doc({ gc: false });
  page.clientID = 8;
  Y.applyUpdate(page, checkpoint);
  note.destroy();
  const suffix: Uint8Array[] = [];
  return {
    suffix,
    checkpoint,
    /** The next edit, as the check is asked about it. */
    next() {
      const before = Y.encodeStateVector(page);
      page.getText("sequence").insert(1, "x");
      return {
        document: {
          workspaceId: "workspace",
          mainVersionId: "main",
          objectId,
          lineageClaimId: "lineage",
        },
        currentPath: "note.md",
        checkpoint,
        suffix: [...suffix],
        candidate: Y.encodeStateAsUpdate(page, before),
      };
    },
  };
}
/** A verdict with everything the worker sends of it. */
function sent(answer: unknown) {
  const verdict = answer as { kind: string; evidence?: Record<string, unknown> };
  if (verdict.kind !== "accepted") return verdict;
  const { stateUpdate: _state, ...evidence } = {
    ...Object.getOwnPropertyDescriptors(verdict.evidence),
  };
  return {
    kind: verdict.kind,
    evidence: Object.fromEntries(
      Object.entries(evidence).map(([name, descriptor]) => [name, descriptor.value]),
    ),
  };
}

it("checks a note's next edit from the replay its child keeps, and answers as a check from nothing does", async () => {
  const pool = createLiveValidationExecutor();
  pools.push(pool);
  const validate = pool.validator(policy);
  const fresh = createLiveMarkdownJournalValidator(policy);
  const notes = [typedNote("first"), typedNote("second")];
  const check = async (note: (typeof notes)[number]) => {
    const input = note.next();
    const answer = await validate(input);
    expect(sent(answer)).toEqual(sent(fresh(input)));
    expect(answer.kind).toBe("accepted");
    note.suffix.push(input.candidate);
  };
  const settle = async () =>
    expect(
      (
        await pool.normalizeSettlement({
          document: {
            workspaceId: "workspace",
            mainVersionId: "main",
            objectId: "first",
            lineageClaimId: "lineage",
          },
          currentPath: "note.md",
          checkpoint: notes[0]!.checkpoint,
        })
      ).kind,
    ).toBe("accepted");
  // One note: every check after its first begins from the replay its child keeps.
  for (let round = 0; round < 3; round++) await check(notes[0]!);
  expect(pool.stats).toEqual({ resumed: 2, fresh: 0 });
  // Other work goes to a child that keeps no replay, a new one and then that one again, so the
  // note's replay is still there.
  await settle();
  await settle();
  await check(notes[0]!);
  expect(pool.stats).toEqual({ resumed: 3, fresh: 0 });
  // Two notes in turn: each is checked by the child that keeps its replay.
  for (let round = 0; round < 4; round++) for (const note of notes) await check(note);
  expect(pool.stats).toEqual({ resumed: 10, fresh: 0 });
  // Both children keep a replay now, so other work costs one note its own.
  await settle();
  for (const note of notes) await check(note);
  expect(pool.stats).toEqual({ resumed: 11, fresh: 0 });
  for (const note of notes) await check(note);
  expect(pool.stats).toEqual({ resumed: 13, fresh: 0 });
  // A refused edit is answered the same. It began from the replay, and nothing of it is kept.
  const refusedInput = { ...notes[0]!.next(), candidate: Uint8Array.of(9, 9, 9) };
  expect(sent(await validate(refusedInput))).toEqual(sent(fresh(refusedInput)));
  expect(pool.stats).toEqual({ resumed: 14, fresh: 0 });
}, 120_000);

it("checks an edit once more with no replay when its child ran out of memory beside one", async () => {
  // A child in place of the validator. It runs out of memory on a check of a note named
  // `beside` while it may keep that note's replay, on any check of a note named `always`, on a
  // note named `both` in either case, and on a note named `after` whenever the check is not
  // fresh and the note has rows. Otherwise it answers, and says how it was asked.
  const root = mkdtempSync(join(tmpdir(), "dohc-validation-child-"));
  const script = join(root, "child.mjs");
  writeFileSync(
    script,
    [
      "let kept;",
      'process.on("message", (work) => {',
      "  const note = work.input.document.objectId;",
      "  const beside = kept === note && !work.fresh;",
      "  if (",
      '    note.startsWith("always") ||',
      '    (note.startsWith("beside") && beside) ||',
      '    (note.startsWith("both") && (beside || work.fresh)) ||',
      '    (note.startsWith("after") && !work.fresh && work.input.suffix.length > 0)',
      "  ) {",
      '    process.stderr.write("FATAL ERROR: Reached heap limit - JavaScript heap out of memory\\n", () =>',
      "      process.exit(134),",
      "    );",
      "    return;",
      "  }",
      "  kept = work.fresh ? undefined : note;",
      "  process.send({",
      '    kind: "refused",',
      '    reason: "invalid-update",',
      '    source: "candidate",',
      "    askedFresh: work.fresh === true,",
      "    timing: { workerMs: 0, resumed: false },",
      "  });",
      "});",
      'process.send({ kind: "ready" });',
      "",
    ].join("\n"),
  );
  const fork = childProcess.fork;
  const forked = vi
    .spyOn(childProcess, "fork")
    .mockImplementation(((_worker: string, args: string[], options: childProcess.ForkOptions) =>
      fork(script, args, options)) as typeof childProcess.fork);
  const pool = createLiveValidationExecutor();
  pools.push(pool);
  try {
    const validate = pool.validator(policy);
    const check = (objectId: string, rows = 0) =>
      validate({
        ...typedNote(objectId).next(),
        suffix: Array.from({ length: rows }, () => Uint8Array.of(1)),
        candidate: Uint8Array.of(1),
      });
    const answered = (askedFresh: boolean) => ({
      kind: "refused",
      reason: "invalid-update",
      source: "candidate",
      askedFresh,
    });
    const tooLarge = { kind: "refused", reason: "capacity-refused", source: "final" };
    // The first check of a note runs beside no replay of it.
    expect(await check("beside")).toEqual(answered(false));
    // The next runs out beside the replay its child may keep, and a fresh check answers.
    expect(await check("beside")).toEqual(answered(true));
    expect(pool.stats).toEqual({ resumed: 0, fresh: 1 });
    // The child that answered fresh keeps no replay, so the check after it is an ordinary one.
    expect(await check("beside")).toEqual(answered(false));
    expect(await check("beside")).toEqual(answered(true));
    expect(pool.stats).toEqual({ resumed: 0, fresh: 2 });
    // A check that runs out beside no replay is refused as too large, as before.
    expect(await check("always")).toEqual(tooLarge);
    expect(pool.stats).toEqual({ resumed: 0, fresh: 2 });
    // So is one whose fresh check runs out too: it is not checked a third time. Both children
    // may keep the note's replay here, and the fresh check goes to the second of them.
    expect(await Promise.all([check("both"), check("both")])).toEqual([
      answered(false),
      answered(false),
    ]);
    expect(await check("both")).toEqual(tooLarge);
    expect(pool.stats).toEqual({ resumed: 0, fresh: 3 });
    // A child that answered a fresh check keeps no replay, so a check that runs out in it next
    // ran out beside none.
    expect(await check("after")).toEqual(answered(false));
    expect(await check("after", 1)).toEqual(answered(true));
    expect(pool.stats).toEqual({ resumed: 0, fresh: 4 });
    expect(await check("after", 1)).toEqual(tooLarge);
    expect(pool.stats).toEqual({ resumed: 0, fresh: 4 });
    expect(forked).toHaveBeenCalled();
  } finally {
    forked.mockRestore();
    rmSync(root, { recursive: true, force: true });
  }
}, 120_000);

it("lets go of its replay for a check marked fresh, and keeps none of it", async () => {
  // The worker itself, asked as the executor asks it.
  const child = childProcess.fork(
    fileURLToPath(new URL("./liveValidationWorker.ts", import.meta.url)),
    [],
    {
      execArgv: ["--import", pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href],
      serialization: "advanced",
      stdio: ["ignore", "inherit", "inherit", "ipc"],
    },
  );
  try {
    const answers: { kind: string; timing?: { resumed?: boolean } }[] = [];
    let wake = () => {};
    child.on("message", (answer) => {
      answers.push(answer as (typeof answers)[number]);
      wake();
    });
    const next = async () => {
      while (!answers.length) await new Promise<void>((resolve) => (wake = resolve));
      return answers.shift()!;
    };
    expect(await next()).toEqual({ kind: "ready" });
    const note = typedNote("fresh");
    const ask = async (input: ReturnType<typeof note.next>, fresh?: boolean) => {
      child.send({ kind: "journal", policy, input, ...(fresh ? { fresh } : {}) });
      const answer = await next();
      expect(answer.kind).toBe("accepted");
      return answer.timing?.resumed;
    };
    const take = async (fresh?: boolean) => {
      const input = note.next();
      const resumed = await ask(input, fresh);
      note.suffix.push(input.candidate);
      return resumed;
    };
    expect([await take(), await take()]).toEqual([false, true]);
    // A fresh check begins from nothing, though the replay kept is the one it would begin from.
    const third = note.next();
    expect(await ask(third, true)).toBe(false);
    // And it let that replay go: the same check asked again begins from nothing too.
    expect(await ask(third)).toBe(false);
    note.suffix.push(third.candidate);
    expect(await take()).toBe(true);
    // A fresh check keeps no replay of its own: the check after it begins from nothing.
    expect(await take(true)).toBe(false);
    expect(await take()).toBe(false);
    expect(await take()).toBe(true);
  } finally {
    child.kill("SIGKILL");
  }
}, 120_000);
