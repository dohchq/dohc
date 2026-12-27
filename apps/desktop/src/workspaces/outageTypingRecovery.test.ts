import { readFile, writeFile } from "node:fs/promises";
import { basename } from "node:path";
import { expect, it, vi } from "vitest";
import { createTestScratch } from "./testTemp";
import {
  writeTypingCheckpoint,
  writeTypingCheckpointSync,
  readTypingCheckpoints,
  importTypingCheckpoints,
  type OutageTypingCheckpoint,
} from "./outageTypingRecovery";
const rename = vi.hoisted(() => vi.fn<typeof import("node:fs").renameSync>());
vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  return { ...fs, renameSync: rename.mockImplementation(fs.renameSync) };
});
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
it.skipIf(process.platform !== "win32")(
  "retries a busy checkpoint without replacing a newer quit flush",
  async () => {
    const directory = await createTestScratch("typing-retry-");
    const busy = () => {
      throw Object.assign(new Error("busy"), { code: "EPERM" });
    };
    rename.mockImplementationOnce(busy);
    await writeTypingCheckpoint(directory, checkpoint);
    expect((await readTypingCheckpoints(directory, "workspace"))[0]!.checkpoint.text).toBe(
      "typing",
    );
    rename.mockImplementationOnce(() => {
      rename.mockImplementationOnce(busy);
      writeTypingCheckpointSync(directory, { ...checkpoint, text: "quit" });
      busy();
    });
    await writeTypingCheckpoint(directory, { ...checkpoint, text: "before quit" });
    expect((await readTypingCheckpoints(directory, "workspace"))[0]!.checkpoint.text).toBe("quit");
  },
);

const cutOff = (content: string) => content.slice(0, content.indexOf('"updateBase64"'));
it.each([
  ["a record cut off on disk", cutOff, "note.md"],
  ["a record without a path", (text: string) => text.slice(0, text.search(/"path"/u)), ""],
] as const)(
  "keeps %s from the engine and still recovers the others",
  async (_name, damage, path) => {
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
      path,
      detail: "Invalid typing recovery record.",
      checkpointId: basename(file, ".json"),
    });
    expect(await readFile(file, "utf8")).toBe(damaged);

    // Another home's damaged record is not this home's to report.
    failure.mockClear();
    await importTypingCheckpoints(directory, "elsewhere", importer, failure, vi.fn());
    expect(failure).not.toHaveBeenCalled();
  },
);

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
