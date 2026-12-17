import { mkdir, readdir, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { localAutomationStoreFolder } from "../automations/localAutomationStore";
import { localDatasetFolder } from "./localDatasetFolders";
import { joinedThroughServer, readSyncHistory, workspaceMadeBy } from "./syncHistory";
import { createTestScratch } from "./testTemp";
import {
  LocalStateUnavailableError,
  localStateDir,
  readLocalStateFrom,
} from "./workspaceLocalState";
import { resolveWorkspaceMetadataDir } from "./workspaceMetadata";
import { DEFAULT_WORKSPACE_SETTINGS } from "./workspaceSettings";
import { writeWorkspaceSettingsFile } from "./workspaceSettingsFile";
import { workspaceTrashForWrite } from "./workspaceTrash";

// The belt-and-braces arm compares realpath(dir) against the resolved root.
// On-disk case skew cannot be staged deterministically, so these tests feed
// the guard the input class the arm exists for by steering realpath itself.
const realpathOverride = vi.hoisted(() => ({
  current: null as ((path: string) => Promise<string> | string | null) | null,
}));
// The errno an lstat of a path fails with, as when dohc may not look there.
const lstatDenied = vi.hoisted(() => ({
  current: null as ((path: string) => string | null) | null,
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    realpath: async (path: string) => {
      const steered = await realpathOverride.current?.(path);
      return steered ?? actual.realpath(path);
    },
    lstat: async (path: string, ...rest: []) => {
      const code = lstatDenied.current?.(String(path));
      if (code) throw Object.assign(new Error(`${code}: lstat '${String(path)}'`), { code });
      return actual.lstat(path, ...rest);
    },
  };
});

describe("resolveWorkspaceMetadataDir", () => {
  it("resolves and creates <root>/.dohc for an ordinary workspace", async () => {
    realpathOverride.current = null;
    const root = await createTestScratch("dohc-metadata-plain-");
    await expect(resolveWorkspaceMetadataDir(root)).resolves.toBeTruthy();
  });

  it("with create false, answers null and makes nothing when .dohc or the root is missing", async () => {
    realpathOverride.current = null;
    const root = await createTestScratch("dohc-metadata-read-");
    await expect(resolveWorkspaceMetadataDir(root, { create: false })).resolves.toBeNull();
    await expect(readdir(root)).resolves.toEqual([]);
    await expect(
      resolveWorkspaceMetadataDir(join(root, "gone"), { create: false }),
    ).resolves.toBeNull();
    const dir = await resolveWorkspaceMetadataDir(root);
    await expect(resolveWorkspaceMetadataDir(root, { create: false })).resolves.toBe(dir);
  });

  it("with create false, still refuses a .dohc that is not a real folder", async () => {
    realpathOverride.current = null;
    const root = await createTestScratch("dohc-metadata-file-");
    await writeFile(join(root, ".dohc"), "not a folder");
    await expect(resolveWorkspaceMetadataDir(root, { create: false })).rejects.toThrow();
  });

  if (process.platform === "win32") {
    it("refuses a metadata dir that resolves under a case-distinct sibling", async () => {
      // Exact canonical comparison puts a case-distinct sibling outside the
      // workspace. The old pin asserted folding, which was wrong: two
      // realpath calls for the same on-disk entry cannot return different case.
      const root = await createTestScratch("dohc-metadata-case-");
      const sibling = join(dirname(root), basename(root).toUpperCase());
      realpathOverride.current = (path) =>
        path.endsWith(".dohc") ? Promise.resolve(join(sibling, ".dohc")) : null;
      try {
        await expect(resolveWorkspaceMetadataDir(root)).rejects.toThrow(/outside/i);
      } finally {
        realpathOverride.current = null;
      }
    });
  }

  it("still refuses a metadata dir that resolves to the workspace root itself", async () => {
    // Proper-descendant on purpose: isInside counts the root as inside, and a
    // .dohc that resolves TO the root must stay refused.
    const root = await createTestScratch("dohc-metadata-self-");
    realpathOverride.current = (path) =>
      path.endsWith(".dohc") ? Promise.resolve(path.slice(0, -".dohc".length - 1)) : null;
    try {
      await expect(resolveWorkspaceMetadataDir(root)).rejects.toThrow(/outside/i);
    } finally {
      realpathOverride.current = null;
    }
  });
});

// Only a path that is not there is missing. A root or .dohc dohc may not look
// at may hold the workspace's metadata, so a lookup says it could not look.
describe("a metadata lookup dohc may not make", () => {
  afterEach(() => {
    lstatDenied.current = null;
    readLocalStateFrom(null);
  });

  // Denies every lookup in the root, or only .dohc/local, from now on.
  async function denied(code: string, at: "root" | ".dohc") {
    const root = await createTestScratch("dohc-metadata-denied-");
    await mkdir(join(root, ".dohc", "local"), { recursive: true });
    const below = at === "root" ? basename(root) : join(".dohc", "local");
    lstatDenied.current = (path) =>
      path.includes(below) && !path.endsWith(basename(root)) ? code : null;
    return root;
  }

  it.each(["EACCES", "EPERM"])("refuses with %s at either look at .dohc", async (code) => {
    const root = await denied(code, "root");
    await expect(resolveWorkspaceMetadataDir(root, { create: false })).rejects.toMatchObject({
      code,
    });
    await expect(resolveWorkspaceMetadataDir(root)).rejects.toMatchObject({ code });
    // The second look, at .dohc in the resolved root.
    let looks = 0;
    lstatDenied.current = (path) => (path.endsWith(".dohc") && looks++ > 0 ? code : null);
    await expect(resolveWorkspaceMetadataDir(root, { create: false })).rejects.toMatchObject({
      code,
    });
  });

  it("still answers null when the root is missing or a file", async () => {
    const root = await createTestScratch("dohc-metadata-gone-");
    await writeFile(join(root, "file"), "");
    await expect(
      resolveWorkspaceMetadataDir(join(root, "gone"), { create: false }),
    ).resolves.toBeNull();
    await expect(
      resolveWorkspaceMetadataDir(join(root, "file"), { create: false }),
    ).resolves.toBeNull();
  });

  it.each([
    ["EACCES", "root"],
    ["EPERM", ".dohc"],
  ] as const)(
    "tells a writer %s at the %s, not that the workspace is still opening",
    async (code, at) => {
      const root = await denied(code, at);
      const workspace = { workspaceId: "denied", rootPath: root };
      const binding = { localStateReady: true };
      readLocalStateFrom({ currentBinding: () => binding, localStateOpenAt: async () => null });
      const error = await localStateDir(workspace).catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(LocalStateUnavailableError);
      expect(error).toMatchObject({
        refusal: "denied",
        message: expect.stringMatching(/permission/),
      });
      // Each writer says what it did not do, and never blames opening or iCloud Drive.
      for (const write of [
        () => workspaceTrashForWrite(workspace, "move this to the trash"),
        () => localDatasetFolder(workspace, "store"),
        () => localAutomationStoreFolder(workspace).forWrite(),
        () => writeWorkspaceSettingsFile(workspace, DEFAULT_WORKSPACE_SETTINGS, "reset"),
      ]) {
        const words = String(await write().catch((caught: unknown) => (caught as Error).message));
        expect(words).toMatch(/^dohc did not .* permission/);
        expect(words).not.toMatch(/opening|iCloud/);
      }
      // A rebind while dohc looked still ends this open's word.
      readLocalStateFrom({
        currentBinding: () => ({ localStateReady: true }),
        localStateOpenAt: async () => null,
      });
      await expect(localStateDir(workspace)).rejects.toMatchObject({ refusal: "not-opened" });
    },
  );

  it("leaves a workspace root it may not read with history dohc can't tell", async () => {
    const root = await denied("EACCES", "root");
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
