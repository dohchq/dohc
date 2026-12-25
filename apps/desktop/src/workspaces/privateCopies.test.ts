import { createHash } from "node:crypto";
import { readdir, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { mergeQuestionBox } from "./privateCopies";
import {
  ApprovedFilesChangedError,
  writeApprovedFiles,
  type FileContent,
} from "./privateCopyFiles";
import { createTestScratch } from "./testTemp";
import type { CaptureVersionedTextStore } from "./workspaceEngineCaptureLiveStore";

it("asks with the files it would change, and cancels unless a person chooses to merge", () => {
  const box = mergeQuestionBox({
    name: "checkout",
    workspace: { workspaceId: "ws-1", name: "Shop", rootPath: "/work/Shop" },
    folder: "/copies/checkout",
    changes: [
      ...Array.from({ length: 14 }, (_, i) => ({ path: `${i}.md`, change: "deleted" as const })),
      { path: "b\nEdit c\u202Edm.txt", from: "a.md", change: "moved", edited: true },
      { path: "d.md", change: "added" },
      { path: "e.md", change: "added" },
    ],
    notMerged: 2,
  });
  expect(box.message).toBe("Merge “checkout” into Shop?");
  expect(box.detail).toContain("Delete 14, Move and edit 1, Add 2.\n\nDelete 0.md\n");
  expect(box.detail).toContain(
    "Delete 13.md\nMove and edit a.md to b Edit c\uFFFDdm.txt\nand 2 files more.",
  );
  expect(box.detail).toContain("2 files can’t be merged.");
  expect(box.detail).toContain("from /copies/checkout to /work/Shop.");
  expect(box).toMatchObject({ buttons: ["Merge 17 files", "Cancel"], defaultId: 1, cancelId: 1 });
});

const file: FileContent = {
  kind: "text",
  sha256: createHash("sha256").update("# Shop\n").digest("hex"),
};
// The workspace has readme.md. The engine says its new name is taken.
const move = (rootPath: string, path: string) => {
  const engine = {
    listTextFileMetadata: async () => [
      { path: "readme.md", objectId: "1", contentKind: "text", sha256: file.sha256 },
    ],
    holdCapture: async () => ({ holdId: "hold" }),
    releaseCapture: async () => true,
    moveFileUnderHold: async () => ({ moved: false, reason: "destination-exists" }),
    renameTextFile: async () => ({}),
  } as unknown as CaptureVersionedTextStore;
  return writeApprovedFiles(
    engine,
    { workspaceId: "ws", versionId: "main", rootPath, assertPublished: () => undefined },
    {
      steps: [{ change: "moved", from: "readme.md", path, before: file, after: file }],
      read: async () => "",
      ...{ summary: "Merged", correlationId: "1", author: { kind: "human", id: "me" } as never },
    },
  );
};

it("changes only a name's capitals where the engine says the new name is taken", async () => {
  const rootPath = await createTestScratch("dohc-capitals-");
  await writeFile(join(rootPath, "readme.md"), "# Shop\n");
  // Where capitals tell files apart, another file really has the name.
  const separate = process.platform === "linux";
  if (separate) await writeFile(join(rootPath, "README.md"), "mine\n");
  const merged = move(rootPath, "README.md");
  if (separate) await expect(merged).rejects.toBeInstanceOf(ApprovedFilesChangedError);
  else await merged;
  expect(await readdir(rootPath)).toEqual(separate ? ["README.md", "readme.md"] : ["README.md"]);
});

it.skipIf(process.platform === "win32")("never moves a link that took a file's place", async () => {
  const rootPath = await createTestScratch("dohc-link-");
  await writeFile(join(rootPath, "elsewhere.md"), "# Shop\n");
  await symlink("elsewhere.md", join(rootPath, "readme.md"));
  await expect(move(rootPath, "new.md")).rejects.toMatchObject({
    cause: { message: "readme.md changed after you approved the merge." },
  });
});
