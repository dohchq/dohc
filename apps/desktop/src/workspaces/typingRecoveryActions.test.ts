import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { expect, it, vi } from "vitest";
import { createTestScratch } from "./testTemp";
import { actOnTypingCopy } from "./typingRecoveryActions";
import {
  readTypingCheckpoints,
  writeTypingCheckpoint,
  type OutageTypingCheckpoint,
} from "./outageTypingRecovery";

const checkpoint: OutageTypingCheckpoint = {
  version: 2,
  checkpointId: "one",
  workspaceId: "workspace",
  versionId: "main",
  objectId: "object",
  path: "note.md",
  expectedClaimId: null,
  expectedStateVectorSha256: "a".repeat(64),
  expectedDiskSha256: null,
  text: "KEPT_TYPING",
  admittedBaseBase64: "AAA=",
  updateBase64: "AAA=",
  updates: [],
};
async function copyFixture() {
  const directory = join(await createTestScratch("typing-actions-"), "recovery");
  await writeTypingCheckpoint(directory, checkpoint);
  return {
    directory,
    workspaceId: "workspace",
    checkpointId: "one",
    assertCurrent: vi.fn(),
    copyText: vi.fn(),
  };
}
it("copies typing while retaining the only durable copy for a later retry", async () => {
  const input = await copyFixture();
  await expect(actOnTypingCopy({ ...input, action: "copy" })).resolves.toEqual({
    outcome: "copied",
  });
  expect(input.copyText).toHaveBeenCalledExactlyOnceWith("KEPT_TYPING");
  expect((await readTypingCheckpoints(input.directory, input.workspaceId))[0]!.checkpoint).toEqual(
    checkpoint,
  );
});
it("only the explicit discard operation removes the kept copy", async () => {
  const input = await copyFixture();
  await expect(actOnTypingCopy({ ...input, action: "discard" })).resolves.toEqual({
    outcome: "discarded",
  });
  expect(input.copyText).not.toHaveBeenCalled();
  expect(await readTypingCheckpoints(input.directory, input.workspaceId)).toEqual([]);
  await expect(actOnTypingCopy({ ...input, action: "copy" })).resolves.toEqual({
    outcome: "missing",
  });
  expect(input.copyText).not.toHaveBeenCalled();
});
it("does not act on a kept copy after a workspace switch", async () => {
  const input = await copyFixture();
  input.assertCurrent.mockImplementation(() => {
    throw Error("workspace changed");
  });
  await expect(actOnTypingCopy({ ...input, action: "copy" })).rejects.toThrow("workspace changed");
  expect(input.copyText).not.toHaveBeenCalled();
  expect(await readTypingCheckpoints(input.directory, input.workspaceId)).toHaveLength(1);
});
it("copies and discards a damaged record by its file's name", async () => {
  const input = await copyFixture();
  const [row] = await readTypingCheckpoints(input.directory, input.workspaceId);
  await writeFile(row!.file, row!.content.replace('"versionId":"main"', '"versionId":""'));
  const damaged = { ...input, checkpointId: basename(row!.file, ".json") };
  await expect(actOnTypingCopy({ ...damaged, action: "copy" })).resolves.toEqual({
    outcome: "copied",
  });
  expect(input.copyText).toHaveBeenCalledExactlyOnceWith("KEPT_TYPING");

  // Cut off after its text, the record still has all of it.
  await writeFile(row!.file, row!.content.slice(0, row!.content.indexOf('"admittedBaseBase64"')));
  await actOnTypingCopy({ ...damaged, action: "copy" });
  expect(input.copyText.mock.calls).toEqual([["KEPT_TYPING"], ["KEPT_TYPING"]]);

  // Cut off inside it, part of the text never passes for all of it.
  await writeFile(row!.file, row!.content.slice(0, row!.content.indexOf("_TYPING")));
  await expect(actOnTypingCopy({ ...damaged, action: "copy" })).rejects.toThrow();
  expect(input.copyText).toHaveBeenCalledTimes(2);
  expect(await readFile(row!.file, "utf8")).not.toBe("");
  await expect(actOnTypingCopy({ ...damaged, action: "discard" })).resolves.toEqual({
    outcome: "discarded",
  });
  expect(await readdir(input.directory)).toEqual([]);
});
it("does not call a kept copy missing while a file cannot be read", async () => {
  const input = await copyFixture();
  // Reading a folder fails on every platform.
  await mkdir(join(input.directory, `${"0".repeat(64)}.json`));
  await expect(
    actOnTypingCopy({ ...input, checkpointId: "unknown", action: "copy" }),
  ).rejects.toThrow();
  await expect(actOnTypingCopy({ ...input, action: "copy" })).resolves.toEqual({
    outcome: "copied",
  });
});
