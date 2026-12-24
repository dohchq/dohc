import { mkdir, readFile, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { expect, it, vi } from "vitest";
import { createTestScratch } from "./testTemp";
import {
  writeTypingCheckpoint,
  readTypingCheckpoints,
  importTypingCheckpoints,
  type OutageTypingCheckpoint,
} from "./outageTypingRecovery";
const checkpoint: OutageTypingCheckpoint = {
  version: 2,
  checkpointId: "session-checkpoint",
  workspaceId: "workspace",
  versionId: "main",
  objectId: "object",
  path: "note.md",
  expectedClaimId: "claim",
  expectedStateVectorSha256: "a".repeat(64),
  expectedDiskSha256: "b".repeat(64),
  text: "typing",
  updateBase64: "AAA=",
  admittedBaseBase64: "AAA=",
  updates: [
    {
      requestId: "original",
      updateBase64: "AAA=",
      actorOriginId: "person",
      attribution: { actorKind: "human", onBehalfOf: "person", depth: 0 },
    },
  ],
};
vi.mock("node:fs", async (original) => {
  const actual = await original<typeof import("node:fs")>();
  return { ...actual, rmSync: vi.fn(actual.rmSync) };
});
it("keeps a refused import for retry and reports one failure without failing workspace launch", async () => {
  const directory = await createTestScratch("typing-refused-");
  await writeTypingCheckpoint(directory, checkpoint);
  const failure = vi.fn();
  const refresh = vi.fn();
  await importTypingCheckpoints(
    directory,
    "workspace",
    async () => {
      throw Error("capture-recovery-refused:remote-human-author");
    },
    failure,
    refresh,
  );
  expect(failure).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ kind: "import", path: "note.md" }),
  );
  expect(refresh).not.toHaveBeenCalled();
  expect(await readTypingCheckpoints(directory, "workspace")).toHaveLength(1);
});
const tampered = (content: string) => content.replace('"human"', '"remote-person"');
const cutOff = (content: string) => content.slice(0, content.indexOf('"updateBase64"'));
it.each([
  ["a tampered author", tampered],
  ["a record cut off on disk", cutOff],
])("keeps %s from the engine and still recovers the others", async (_name, damage) => {
  const directory = await createTestScratch("typing-invalid-");
  await writeTypingCheckpoint(directory, checkpoint);
  const { file } = (await readTypingCheckpoints(directory, "workspace"))[0]!;
  const damaged = damage(await readFile(file, "utf8"));
  await writeFile(file, damaged);
  await writeTypingCheckpoint(directory, {
    ...checkpoint,
    checkpointId: "good",
    objectId: "other",
    path: "other.md",
  });
  const importer = vi.fn(async () => ({
    committed: true as const,
    outcome: "imported" as const,
    momentId: "moment",
  }));
  const failure = vi.fn();
  await importTypingCheckpoints(directory, "workspace", importer, failure, vi.fn());
  expect(importer).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ path: "other.md" }));
  expect(failure).toHaveBeenCalledExactlyOnceWith({
    kind: "import",
    path: "note.md",
    detail: "Invalid typing recovery record.",
    checkpointId: basename(file, ".json"),
  });
  expect(await readFile(file, "utf8")).toBe(damaged);

  // Another home's damaged record is not this home's to report.
  failure.mockClear();
  await importTypingCheckpoints(directory, "elsewhere", importer, failure, vi.fn());
  expect(failure).not.toHaveBeenCalled();
});
it("recovers the others when one file cannot be read", async () => {
  const directory = await createTestScratch("typing-unread-");
  // Reading a folder fails on every platform.
  await mkdir(join(directory, `${"0".repeat(64)}.json`));
  await writeTypingCheckpoint(directory, checkpoint);
  const failure = vi.fn();
  const refresh = vi.fn();
  await importTypingCheckpoints(
    directory,
    "workspace",
    async () => ({ committed: true, outcome: "imported", momentId: "moment" }),
    failure,
    refresh,
  );
  expect(refresh).toHaveBeenCalledOnce();
  expect(failure).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ kind: "import", path: "" }),
  );
});

it("a later session never overwrites typing whose import was refused", async () => {
  const directory = await createTestScratch("typing-retained-");
  await writeTypingCheckpoint(directory, checkpoint);
  await importTypingCheckpoints(
    directory,
    "workspace",
    async () => {
      throw Error("capture-recovery-refused:remote-human-author");
    },
    () => {},
    () => {},
  );
  await writeTypingCheckpoint(directory, {
    ...checkpoint,
    checkpointId: "next-session",
    text: "later typing",
  });
  expect(
    (await readTypingCheckpoints(directory, "workspace")).map((r) => r.checkpoint.text).sort(),
  ).toEqual(["later typing", "typing"]);
});
it("an oversized checkpoint fails alone and stays for Copy while other files recover", async () => {
  const directory = await createTestScratch("typing-oversized-");
  await writeTypingCheckpoint(directory, checkpoint);
  await writeTypingCheckpoint(directory, {
    ...checkpoint,
    checkpointId: "drawing-checkpoint",
    objectId: "drawing",
    path: "plan.excalidraw",
    text: "x".repeat(16 * 1024 * 1024 + 1),
  });
  const importer = vi.fn(async () => ({
    committed: true as const,
    outcome: "imported" as const,
    momentId: "moment",
  }));
  const failure = vi.fn();
  await importTypingCheckpoints(directory, "workspace", importer, failure, vi.fn());
  expect(importer).toHaveBeenCalledOnce();
  expect(importer).toHaveBeenCalledWith(expect.objectContaining({ path: "note.md" }));
  expect(failure).toHaveBeenCalledWith(
    expect.objectContaining({
      kind: "import",
      path: "plan.excalidraw",
      checkpointId: "drawing-checkpoint",
    }),
  );
  expect(
    (await readTypingCheckpoints(directory, "workspace")).map((row) => row.checkpoint.path),
  ).toEqual(["plan.excalidraw"]);
});
