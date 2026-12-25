import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { deniedReadCode, denyRead, restoreRead } from "./testing";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { scanWorkspaceFiles, scanWorkspaceFilesTolerant } from "./scan";

let root: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "dohc-scan-tolerant-"));
});

afterEach(async () => {
  // A fixture may have left an unreadable directory behind; restore modes so
  // the recursive cleanup can see it.
  await restoreRead(join(root, "locked"), 0o755).catch(() => undefined);
  await rm(root, { recursive: true, force: true });
});

async function writeFixture(path: string, text = "content\n") {
  const absolute = join(root, path);
  await mkdir(dirname(absolute), { recursive: true });
  await writeFile(absolute, text, "utf8");
}

// chmod-based fixtures cannot make a path unreadable for root (root ignores
// file modes), so the test skips gracefully under uid 0 (e.g. CI containers).
const itNonRoot = process.getuid?.() === 0 ? it.skip : it;

describe("scanWorkspaceFilesTolerant", () => {
  itNonRoot(
    "skips an unreadable subdirectory, keeps scanning, and reports the failure",
    async () => {
      await writeFixture("notes/keep.md", "# Keep\n");
      await writeFixture("docs/deep/nested.md", "# Nested\n");
      await writeFixture("locked/secret.md", "# Locked away\n");
      await denyRead(join(root, "locked"), "dir");
      try {
        const scan = await scanWorkspaceFilesTolerant(root);
        expect(scan.files.map((file) => file.path)).toEqual([
          "docs/deep/nested.md",
          "notes/keep.md",
        ]);
        expect(scan.failures).toEqual([
          { path: "locked", reason: expect.stringContaining(deniedReadCode) },
        ]);

        await expect(scanWorkspaceFiles(root)).rejects.toThrow(new RegExp(deniedReadCode));
      } finally {
        await restoreRead(join(root, "locked"), 0o755);
      }
    },
  );
});
