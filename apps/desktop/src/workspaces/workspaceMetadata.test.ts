import { mkdir, readdir } from "node:fs/promises";
import { basename, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { joinedThroughServer, readSyncHistory, workspaceMadeBy } from "./syncHistory";
import { createTestScratch } from "./testTemp";
import { resolveWorkspaceMetadataDir } from "./workspaceMetadata";

// The errno an lstat of a path fails with, as when dohc may not look there.
const lstatDenied = vi.hoisted(() => ({
  current: null as ((path: string) => string | null) | null,
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    lstat: async (path: string, ...rest: []) => {
      const code = lstatDenied.current?.(String(path));
      if (code) throw Object.assign(new Error(`${code}: lstat '${String(path)}'`), { code });
      return actual.lstat(path, ...rest);
    },
  };
});

describe("resolveWorkspaceMetadataDir", () => {
  it("with create false, answers null and makes nothing when .dohc or the root is missing", async () => {
    const root = await createTestScratch("dohc-metadata-read-");
    await expect(resolveWorkspaceMetadataDir(root, { create: false })).resolves.toBeNull();
    await expect(readdir(root)).resolves.toEqual([]);
    await expect(
      resolveWorkspaceMetadataDir(join(root, "gone"), { create: false }),
    ).resolves.toBeNull();
    const dir = await resolveWorkspaceMetadataDir(root);
    await expect(resolveWorkspaceMetadataDir(root, { create: false })).resolves.toBe(dir);
  });
});

// Only a path that is not there is missing. A root or .dohc dohc may not look
// at may hold the workspace's metadata, so a lookup says it could not look.
describe("a metadata lookup dohc may not make", () => {
  afterEach(() => {
    lstatDenied.current = null;
  });

  // Denies every lookup in the root from now on.
  async function denied() {
    const root = await createTestScratch("dohc-metadata-denied-");
    await mkdir(join(root, ".dohc", "local"), { recursive: true });
    const name = basename(root);
    lstatDenied.current = (path) => (path.includes(name) && !path.endsWith(name) ? "EACCES" : null);
    return root;
  }

  it("leaves a workspace root it may not read with history dohc can't tell", async () => {
    const root = await denied();
    await expect(readSyncHistory(root)).resolves.toBe("unknown");
    await expect(joinedThroughServer(root)).resolves.toBe(true);
    await expect(workspaceMadeBy(root)).resolves.toBeNull();
    lstatDenied.current = null;
    const missing = await createTestScratch("dohc-metadata-no-history-");
    await expect(readSyncHistory(missing)).resolves.toBe("absent");
    await expect(joinedThroughServer(missing)).resolves.toBe(false);
    await expect(workspaceMadeBy(missing)).resolves.toBeNull();
  });
});
