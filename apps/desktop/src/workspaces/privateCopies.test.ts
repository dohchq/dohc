import { createHash } from "node:crypto";
import { readdir, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import {
  ApprovedFilesChangedError,
  writeApprovedFiles,
  type FileContent,
} from "./privateCopyFiles";
import { createTestScratch } from "./testTemp";
import type { CaptureVersionedTextStore } from "./workspaceEngineCaptureLiveStore";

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

const CHANGED = { name: "ApprovedFilesChangedError", paths: ["readme.md"] };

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
  await expect(move(rootPath, "new.md")).rejects.toMatchObject(CHANGED);
});

it("never moves a file that changed after dohc checked it", async () => {
  const rootPath = await createTestScratch("dohc-changed-");
  await writeFile(join(rootPath, "readme.md"), "# Shop, typed just now\n");
  await expect(move(rootPath, "new.md")).rejects.toMatchObject(CHANGED);
  expect(await readdir(rootPath)).toEqual(["readme.md"]);
});
