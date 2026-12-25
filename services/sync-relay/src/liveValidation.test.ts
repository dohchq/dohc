import * as childProcess from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { markdownToYDoc } from "@dohc/ydoc-projection";
import { createLiveMarkdownJournalValidator } from "@dohc/ydoc-projection/live-journal-validation";
import { createLiveValidationExecutor } from "./liveValidation.js";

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
const seedClients = { seedClientId: 11, reshapedSeedClientId: 12 };
const cleanups: (() => void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
  await Promise.all(pools.splice(0).map((pool) => pool.close()));
});
function fixture() {
  const pool = createLiveValidationExecutor();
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
  // One note: a kept replay answers every check after its first.
  for (let round = 0; round < 3; round++) await check(notes[0]!);
  expect(pool.stats).toEqual({ resumed: 2, ranOut: 0 });
  // Other work goes to a child that keeps no replay, a new one and then that one again, so the
  // note's replay is still there.
  await settle();
  await settle();
  await check(notes[0]!);
  expect(pool.stats).toEqual({ resumed: 3, ranOut: 0 });
  // Two notes in turn: each is checked by the child that keeps its replay.
  for (let round = 0; round < 4; round++) for (const note of notes) await check(note);
  expect(pool.stats).toEqual({ resumed: 10, ranOut: 0 });
  // Both children keep a replay now, so other work costs one note its own.
  await settle();
  for (const note of notes) await check(note);
  expect(pool.stats).toEqual({ resumed: 11, ranOut: 0 });
  for (const note of notes) await check(note);
  expect(pool.stats).toEqual({ resumed: 13, ranOut: 0 });
  // Building a note's first state is other work too.
  const built = await pool.buildSeed("A new note\n", seedClients, new AbortController().signal);
  expect(built.kind).toBe("seed");
  for (const note of notes) await check(note);
  expect(pool.stats).toEqual({ resumed: 14, ranOut: 0 });
  // A refused edit is answered the same. It began from the replay, a check from nothing
  // answered it, and nothing of it is kept: the next edit of the note is checked from nothing.
  const refusedInput = { ...notes[0]!.next(), candidate: Uint8Array.of(9, 9, 9) };
  expect(sent(await validate(refusedInput))).toEqual(sent(fresh(refusedInput)));
  expect(pool.stats).toEqual({ resumed: 14, ranOut: 0 });
}, 120_000);

/**
 * A child in place of the validator. It says it keeps the replay of each note it answers for,
 * unless the check was marked fresh, and how it was asked. It runs out of memory as a child does
 * that cannot read its work beside what it keeps: on a note named `beside` whenever it keeps a
 * replay when the check reaches it, fresh or not; on a note named `both` then, and when the
 * check is fresh; and on any check of a note named `always`.
 */
function standIn() {
  const root = mkdtempSync(join(tmpdir(), "dohc-validation-child-"));
  const script = join(root, "child.mjs");
  writeFileSync(
    script,
    [
      "let kept;",
      'process.on("message", (work) => {',
      "  const note = work.input.document.objectId;",
      "  if (",
      '    note.startsWith("always") ||',
      '    (note.startsWith("beside") && kept !== undefined) ||',
      '    (note.startsWith("both") && (kept !== undefined || work.fresh))',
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
      "    timing: { workerMs: 0, resumed: false, holds: kept !== undefined },",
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
  cleanups.push(() => {
    forked.mockRestore();
    rmSync(root, { recursive: true, force: true });
  });
  const failures: string[] = [];
  const pool = createLiveValidationExecutor(undefined, (_document, _candidate, errorClass) =>
    failures.push(errorClass),
  );
  pools.push(pool);
  const validate = pool.validator(policy);
  const edit = (objectId: string, byte = 1) => ({
    ...typedNote(objectId).next(),
    candidate: Uint8Array.of(byte),
  });
  return {
    pool,
    failures,
    validate,
    edit,
    check: (objectId: string, byte = 1, signal?: AbortSignal) =>
      validate(edit(objectId, byte), signal),
    /** How many children were started. */
    forks: () => forked.mock.calls.length,
  };
}
const answered = (askedFresh: boolean) => ({
  kind: "refused",
  reason: "invalid-update",
  source: "candidate",
  askedFresh,
});
const tooLarge = { kind: "refused", reason: "capacity-refused", source: "final" };
const ranOut = "Live validation failed with LiveCheckRanOutBesideReplay.";

it("fails a check that ran out of memory beside a kept replay, and checks the edit again in a child that keeps none", async () => {
  const { pool, failures, validate, edit, check, forks } = standIn();
  // The first check of a note runs beside no replay.
  expect(await check("beside")).toEqual(answered(false));
  // The next runs out beside the replay its child keeps. That is no verdict on the edit: the
  // check fails as the validator failing does, and the edit is tried again.
  await expect(check("beside")).rejects.toThrow(ranOut);
  expect(pool.stats).toEqual({ resumed: 0, ranOut: 1 });
  expect(failures).toEqual(["LiveCheckRanOutBesideReplay"]);
  // The same edit again is checked with no replay, in a child that keeps none.
  expect(await check("beside")).toEqual(answered(true));
  // Its mark is gone with its answer, and a child that answers a fresh check keeps no replay:
  // the check after it is an ordinary one, beside none.
  expect(await check("beside")).toEqual(answered(false));
  expect(pool.stats).toEqual({ resumed: 0, ranOut: 1 });
  // Only the edit that ran out is checked fresh. Another edit of the note is an ordinary check.
  await expect(check("beside", 2)).rejects.toThrow(ranOut);
  expect(await check("beside", 3)).toEqual(answered(false));
  expect(await check("beside", 2)).toEqual(answered(true));
  expect(pool.stats).toEqual({ resumed: 0, ranOut: 2 });
  // A check that runs out beside no replay is refused as too large, as before. It goes to
  // the child that keeps none.
  expect(await check("always")).toEqual(tooLarge);
  expect(pool.stats).toEqual({ resumed: 0, ranOut: 2 });
  // Beside another note's replay, a check that runs out is no verdict either. Both children
  // keep a replay here.
  expect(await check("other")).toEqual(answered(false));
  await expect(check("always")).rejects.toThrow(ranOut);
  expect(pool.stats).toEqual({ resumed: 0, ranOut: 3 });
  // Checked again with none, it runs out again, and is refused as too large.
  expect(await check("always")).toEqual(tooLarge);
  expect(pool.stats).toEqual({ resumed: 0, ranOut: 3 });
  // So is an edit that runs out beside a replay and fresh: two checks, never a third.
  expect(await check("both")).toEqual(answered(false));
  await expect(check("both")).rejects.toThrow(ranOut);
  expect(await check("both")).toEqual(tooLarge);
  expect(pool.stats).toEqual({ resumed: 0, ranOut: 4 });
  // That edit's mark is gone too: asked once more, it is an ordinary check.
  expect(await check("both")).toEqual(answered(false));

  // With both children keeping a replay, a fresh check goes to neither. One of them is ended,
  // and the check is made by a new child, which answers where a child that still kept a replay
  // when the check reached it would have run out. Work that comes while that child is ending
  // goes to the other.
  await expect(check("beside", 7)).rejects.toThrow(ranOut);
  expect(await check("third")).toEqual(answered(false));
  expect(pool.stats).toEqual({ resumed: 0, ranOut: 5 });
  let started = forks();
  const [again, meanwhile] = [check("beside", 7), check("fourth")];
  expect(await again).toEqual(answered(true));
  expect(await meanwhile).toEqual(answered(false));
  expect(forks()).toBe(started + 1);
  // The new child keeps no replay, so it takes the next work and no child is started.
  expect(await check("third")).toEqual(answered(false));
  expect(forks()).toBe(started + 1);

  // A check stopped while a child is ended for it is not made, and its edit is still marked.
  await expect(check("beside", 8)).rejects.toThrow(ranOut);
  expect(await check("fifth")).toEqual(answered(false));
  started = forks();
  const stop = new AbortController();
  const stopped = validate(edit("beside", 8), stop.signal);
  stop.abort(new Error("The edit was withdrawn."));
  await expect(stopped).rejects.toThrow("The edit was withdrawn.");
  expect(forks()).toBe(started);
  expect(await check("beside", 8)).toEqual(answered(true));
  expect(forks()).toBe(started + 1);
  expect(pool.stats).toEqual({ resumed: 0, ranOut: 6 });
}, 120_000);
