import { existsSync } from "node:fs";
import {
  lstat,
  mkdir,
  readFile,
  readlink,
  readdir,
  rename,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DISK_ROOT_REFUSAL, stateFolderRefusal } from "@dohc/workspace-core";
import {
  canonicalWorkspaceRoot,
  createWorkspaceFolder,
  joinFolderIdentity,
  movableWorkspaceFolder,
  DOHC_FOLDER_REFUSAL,
} from "./createWorkspaceFolder";
import {
  joinedThroughServer,
  readSyncHistory,
  recordSynced,
  scheduleComputer,
} from "./syncHistory";
import { createTestScratch } from "./testTemp";

// The refusal's name crosses IPC, so the screen that shows it offers
// another folder, or Remove from list, and no Try again.
const refusal = (message: string) => ({ name: "WorkspaceFolderRefusalError", message });

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    lstat: vi.fn(actual.lstat),
    mkdir: vi.fn(actual.mkdir),
    readFile: vi.fn(actual.readFile),
    stat: vi.fn(actual.stat),
  };
});
const actualFs = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");

const computer = { installId: "install-here", label: "This Mac" };
let base: string;
let homeDir: string;
let stateDir: string;
const linkType = process.platform === "win32" ? "junction" : "dir";

beforeEach(async () => {
  base = await createTestScratch("dohc-create-");
  homeDir = await createTestScratch("dohc-create-home-");
  stateDir = await createTestScratch("dohc-create-state-");
});

afterEach(() => {
  for (const seam of [lstat, mkdir, readFile, stat]) vi.mocked(seam).mockReset();
});

function statOf(
  path: string,
  answer: (real: import("node:fs").BigIntStats) => Promise<import("node:fs").BigIntStats>,
) {
  vi.mocked(stat).mockImplementation((async (target: string, options?: { bigint?: boolean }) => {
    const real = await actualFs.stat(target, options);
    return target === path && options?.bigint
      ? answer(real as import("node:fs").BigIntStats)
      : real;
  }) as typeof stat);
}

describe("createWorkspaceFolder", () => {
  it.each(["link"])(
    "refuses a manifest with reserved id %s without changing it",
    async (workspaceId) => {
      const root = join(base, workspaceId);
      await mkdir(join(root, ".dohc"), { recursive: true });
      const manifestPath = join(root, ".dohc", "manifest.json");
      const manifest = JSON.stringify({
        version: 1,
        workspaceId,
        kind: "personal",
        mode: "local-first",
      });
      await writeFile(manifestPath, manifest);

      await expect(
        createWorkspaceFolder({ rootPath: root, homeDir, stateDir, computer, kind: "personal" }),
      ).rejects.toMatchObject({
        name: "ReservedWorkspaceIdError",
        message: `This folder's workspace ID, ${workspaceId}, is reserved. Change workspaceId in .dohc/manifest.json, then open the folder again.`,
      });
      expect(await readFile(manifestPath, "utf8")).toBe(manifest);
      expect(await readdir(join(root, ".dohc"))).toEqual(["manifest.json"]);
    },
  );

  it.each([
    ["not JSON", "{ version: 1", "unreadable", "this folder has a corrupt .dohc/manifest.json"],
  ])(
    "refuses a manifest %s by its code, without changing it",
    async (_case, manifest, code, message) => {
      const root = join(base, "refused");
      await mkdir(join(root, ".dohc"), { recursive: true });
      const manifestPath = join(root, ".dohc", "manifest.json");
      await writeFile(manifestPath, manifest);

      await expect(
        createWorkspaceFolder({ rootPath: root, homeDir, stateDir, computer, kind: "personal" }),
      ).rejects.toMatchObject({
        name: "WorkspaceManifestError",
        code,
        message,
      });
      expect(await readFile(manifestPath, "utf8")).toBe(manifest);
      expect(await readdir(join(root, ".dohc"))).toEqual(["manifest.json"]);
    },
  );

  it.each([false])(
    "refuses linked metadata before creating or adopting a manifest (manifest present: %s)",
    async (hasManifest) => {
      const root = join(base, "linked-workspace");
      const outside = join(base, "outside");
      await mkdir(root);
      await mkdir(outside);
      const manifestPath = join(outside, "manifest.json");
      const manifest = JSON.stringify({
        version: 1,
        workspaceId: "outside-workspace",
        kind: "personal",
        mode: "local-first",
      });
      if (hasManifest) await writeFile(manifestPath, manifest);
      await symlink(outside, join(root, ".dohc"), linkType);

      await expect(
        createWorkspaceFolder({ rootPath: root, homeDir, stateDir, computer, kind: "personal" }),
      ).rejects.toThrow();

      expect(await readdir(outside)).toEqual(hasManifest ? ["manifest.json"] : []);
      if (hasManifest) expect(await readFile(manifestPath, "utf8")).toBe(manifest);
    },
  );

  it("recognizes a pending download by its physical folder and manifest without recreating missing metadata", async () => {
    const root = join(base, "Studio");
    const input = {
      rootPath: root,
      homeDir,
      stateDir,
      computer,
      kind: "personal" as const,
      workspaceId: "studio",
      newFolderOnly: true,
    };
    const created = await createWorkspaceFolder(input);
    const original = await joinFolderIdentity(created);
    expect(original).toBeTruthy();
    expect(await joinFolderIdentity({ ...created, workspaceId: "other" })).toBeNull();
    await rename(root, join(base, "prior"));
    await mkdir(root);
    expect(await joinFolderIdentity(created)).toBeNull();
    expect(await readdir(root)).toEqual([]);
    await createWorkspaceFolder(input);
    expect(await joinFolderIdentity(created)).not.toBe(original);
  });

  it("creates a fresh workspace with its manifest and nothing else in the folder", async () => {
    const root = join(base, "personal");
    const created = await createWorkspaceFolder({
      rootPath: root,
      homeDir,
      stateDir,
      computer,
      kind: "personal",
    });
    const manifest = JSON.parse(await readFile(join(root, ".dohc", "manifest.json"), "utf8"));
    expect(manifest).toMatchObject({
      version: 1,
      kind: "personal",
      mode: "local-first",
      workspaceId: created.workspaceId,
    });
    expect(await readdir(root)).toEqual([".dohc"]);
    expect(await readSyncHistory(root), "a new folder never synced").toBe("never-synced");
    const otherComputer = { installId: "install-desk", label: "Desk" };
    for (const readingComputer of [computer, otherComputer]) {
      expect(await scheduleComputer(root, readingComputer)).toEqual({
        kind: "computer",
        computer,
      });
    }
    expect(JSON.parse(await readFile(join(root, ".dohc", "collections.json"), "utf8"))).toEqual({
      version: 1,
      workspaceId: created.workspaceId,
      installId: computer.installId,
      label: computer.label,
      storeId: null,
    });
  });

  it("names the computer that keeps Collections only for a workspace it makes, never one it adopts or joins", async () => {
    const root = join(base, "kept");
    await createWorkspaceFolder({ rootPath: root, homeDir, stateDir, computer, kind: "personal" });
    const record = await readFile(join(root, ".dohc", "collections.json"), "utf8");
    await createWorkspaceFolder({
      rootPath: root,
      homeDir,
      stateDir,
      computer: { installId: "install-desk", label: "Desk" },
      kind: "personal",
    });
    expect(
      await readFile(join(root, ".dohc", "collections.json"), "utf8"),
      "attaching again keeps the record",
    ).toBe(record);
    const joined = join(base, "joined-collections");
    await createWorkspaceFolder({
      rootPath: joined,
      homeDir,
      stateDir,
      computer,
      kind: "personal",
      workspaceId: "ws-synced-elsewhere",
    });
    expect(await readdir(join(joined, ".dohc"))).not.toContain("collections.json");
  });

  it("marks a join before its manifest, so a join cut short and tried again is still marked", async () => {
    const root = join(base, "joined-again");
    const join_ = () =>
      createWorkspaceFolder({
        rootPath: root,
        homeDir,
        stateDir,
        computer,
        kind: "personal",
        workspaceId: "ws-synced-elsewhere",
      });
    // The first join stops where the mark's folder is made, as a crash would.
    let stopped = false;
    vi.mocked(mkdir).mockImplementation(async (path, options) => {
      if (stopped || basename(String(path)) !== "sync-history")
        return actualFs.mkdir(path, options);
      stopped = true;
      throw Object.assign(new Error(`EPERM: ${String(path)}`), { code: "EPERM" });
    });
    await expect(join_()).rejects.toThrow("EPERM");
    await join_();
    expect(await joinedThroughServer(root)).toBe(true);
  });

  it("keeps a workspace's sync history in its folder, so a reattach still knows it synced", async () => {
    const root = join(base, "reattached");
    await createWorkspaceFolder({ rootPath: root, homeDir, stateDir, computer, kind: "personal" });
    await recordSynced(root);
    await createWorkspaceFolder({ rootPath: root, homeDir, stateDir, computer, kind: "personal" });
    expect(await readSyncHistory(root)).toBe("synced");

    const joined = join(base, "joined-history");
    await createWorkspaceFolder({
      rootPath: joined,
      homeDir,
      stateDir,
      computer,
      kind: "personal",
      workspaceId: "ws-synced-elsewhere",
    });
    expect(await readSyncHistory(joined), "a join synced").toBe("synced");
    expect(await joinedThroughServer(joined), "and joined").toBe(true);
    expect(await joinedThroughServer(root), "a folder made here did not").toBe(false);

    const legacy = join(base, "legacy");
    await mkdir(join(legacy, ".dohc"), { recursive: true });
    expect(await readSyncHistory(legacy), "no record is no answer").toBe("absent");
    await writeFile(join(legacy, ".dohc", "sync-history.json"), '{"version": 2, "synced": false}');
    expect(await readSyncHistory(legacy)).toBe("unknown");
  });

  it("adopts an existing workspace instead of overwriting its identity", async () => {
    const root = join(base, "existing");
    await mkdir(join(root, ".dohc"), { recursive: true });
    const existing = {
      version: 1,
      workspaceId: "ws-existing-identity",
      kind: "personal",
      mode: "local-first",
    };
    await writeFile(join(root, ".dohc", "manifest.json"), JSON.stringify(existing));

    const adopted = await createWorkspaceFolder({
      rootPath: root,
      homeDir,
      stateDir,
      computer,
      kind: "personal",
    });

    expect(adopted.workspaceId).toBe("ws-existing-identity");
    const manifest = JSON.parse(await readFile(join(root, ".dohc", "manifest.json"), "utf8"));
    expect(manifest.workspaceId).toBe("ws-existing-identity");
  });

  it("never rebinds an existing manifest to a requested identity", async () => {
    const root = join(base, "existing-vs-requested");
    await mkdir(join(root, ".dohc"), { recursive: true });
    await writeFile(
      join(root, ".dohc", "manifest.json"),
      JSON.stringify({
        version: 1,
        workspaceId: "ws-already-here",
        kind: "personal",
        mode: "local-first",
      }),
    );
    const created = await createWorkspaceFolder({
      rootPath: root,
      homeDir,
      stateDir,
      computer,
      kind: "personal",
      workspaceId: "ws-somewhere-else",
    });
    expect(created.workspaceId).toBe("ws-already-here");
  });

  it("refuses dohc's state folder and a folder that holds it, by any path, and writes nothing there", async () => {
    const appData = join(base, "AppData");
    const state = join(appData, "Roaming", "dohc");
    await mkdir(state, { recursive: true });
    await writeFile(join(state, "dohc-settings.json"), "{}");
    const toAppData = join(base, "app-data-link");
    await symlink(appData, toAppData, linkType);
    const stateLink = join(base, "state-link");
    await symlink(state, stateLink, linkType);
    for (const rootPath of [appData, join(appData, "Roaming"), state, toAppData]) {
      await expect(
        createWorkspaceFolder({ rootPath, homeDir, stateDir: state, computer, kind: "personal" }),
        rootPath,
      ).rejects.toMatchObject(refusal(stateFolderRefusal("holds")));
    }
    // dohc may name its state folder through a link too.
    await expect(
      createWorkspaceFolder({
        rootPath: appData,
        homeDir,
        stateDir: stateLink,
        computer,
        kind: "personal",
      }),
    ).rejects.toMatchObject(refusal(stateFolderRefusal("holds")));
    expect(await readdir(appData)).toEqual(["Roaming"]);
    expect(await readdir(state)).toEqual(["dohc-settings.json"]);
    await expect(
      createWorkspaceFolder({
        rootPath: join(appData, "notes"),
        homeDir,
        stateDir: state,
        computer,
        kind: "personal",
      }),
    ).resolves.toMatchObject({ kind: "personal" });
  });

  it("refuses a folder inside a workspace's .dohc folder, by any path, and makes nothing there", async () => {
    const workspace = join(base, "Trip");
    await createWorkspaceFolder({
      rootPath: workspace,
      homeDir,
      stateDir,
      computer,
      kind: "personal",
    });
    const records = join(workspace, ".dohc");
    const engine = join(records, "engine");
    await mkdir(engine);
    const recordsLink = join(base, "records-link");
    await symlink(records, recordsLink, linkType);
    for (const rootPath of [
      records,
      engine,
      join(records, "missing"),
      recordsLink,
      join(recordsLink, "engine"),
      join(recordsLink, "missing"),
    ]) {
      await expect(
        createWorkspaceFolder({ rootPath, homeDir, stateDir, computer, kind: "personal" }),
        rootPath,
      ).rejects.toMatchObject(refusal(DOHC_FOLDER_REFUSAL));
    }
    expect(existsSync(join(records, "missing"))).toBe(false);
    expect(await readdir(engine)).toEqual([]);
  });

  it("writes nothing when a link to the home folder replaces the folder while its manifest is inspected", async () => {
    const root = join(base, "swapped");
    const moved = join(base, "moved");
    await mkdir(root);
    // The home folder has a .dohc folder, so a write that followed the link would land.
    vi.mocked(lstat).mockImplementation((async (...args: Parameters<typeof lstat>) => {
      if (basename(String(args[0])) === "manifest.json") {
        await rename(root, moved);
        await mkdir(join(homeDir, ".dohc"), { recursive: true });
        await symlink(homeDir, root, linkType);
      }
      return actualFs.lstat(...args);
    }) as typeof lstat);

    await expect(
      createWorkspaceFolder({ rootPath: root, homeDir, stateDir, computer, kind: "personal" }),
    ).rejects.toThrow("The folder changed while dohc was opening it. Open it again.");
    expect(await readdir(join(homeDir, ".dohc"))).toEqual([]);
    expect(await readdir(join(moved, ".dohc"))).toEqual([]);
  });

  it("refuses a folder where another disk is mounted, wherever it is, and writes nothing", async () => {
    const mounted = join(homeDir, "disk");
    await mkdir(mounted);
    // The folder's parent reports another device, as a disk mounted in home or /mnt does.
    statOf(dirname(canonicalWorkspaceRoot(mounted)), async (parent) => {
      parent.dev += 1n;
      return parent;
    });

    await expect(
      createWorkspaceFolder({ rootPath: mounted, homeDir, stateDir, computer, kind: "personal" }),
    ).rejects.toMatchObject(refusal(DISK_ROOT_REFUSAL));
    expect(await readdir(mounted)).toEqual([]);
  });
});

describe("movableWorkspaceFolder", () => {
  const look = (rootPath: string, workspaceId = "copy") =>
    movableWorkspaceFolder({ workspaceId, rootPath, homeDir, stateDir });

  async function copyAt(root: string) {
    await mkdir(root, { recursive: true });
    await createWorkspaceFolder({
      ...{ rootPath: root, homeDir, stateDir, computer },
      ...{ kind: "personal", workspaceId: "copy" },
    });
    return canonicalWorkspaceRoot(root);
  }

  it("names one folder, and another once it is replaced by a copy of itself", async () => {
    const root = await copyAt(join(base, "copy"));
    const first = await look(root);
    expect(first).not.toBeNull();
    expect(await look(root)).toBe(first);
    await rename(root, join(base, "moved"));
    await copyAt(root);
    expect(await look(root)).not.toBe(first);
  });

  it("refuses another workspace's folder, one with no records, and one reached through a link", async () => {
    const root = await copyAt(join(base, "copy"));
    expect(await look(root, "another")).toBeNull();
    await mkdir(join(base, "plain"));
    expect(await look(canonicalWorkspaceRoot(join(base, "plain")))).toBeNull();
    await symlink(root, join(base, "linked"), linkType);
    expect(await look(join(base, "linked"))).toBeNull();
    await rename(join(root, ".dohc"), join(base, "records"));
    await symlink(join(base, "records"), join(root, ".dohc"), linkType);
    expect(await look(root).catch(() => null)).toBeNull();
  });

  it("refuses the home folder and one that holds dohc's own state", async () => {
    const root = await copyAt(join(base, "copy"));
    await expect(
      movableWorkspaceFolder({ workspaceId: "copy", rootPath: root, homeDir: root, stateDir }),
    ).rejects.toMatchObject({ name: "WorkspaceFolderRefusalError" });
    // Another spelling of the home folder is the home folder.
    await expect(
      movableWorkspaceFolder({
        ...{ workspaceId: "copy", rootPath: root, stateDir },
        homeDir: join(base, "COPY"),
      }),
    ).rejects.toMatchObject({ name: "WorkspaceFolderRefusalError" });
    await mkdir(join(root, "state"));
    await expect(
      movableWorkspaceFolder({
        ...{ workspaceId: "copy", rootPath: root, homeDir },
        stateDir: join(root, "state"),
      }),
    ).rejects.toMatchObject({ name: "WorkspaceFolderRefusalError" });
  });
});

describe("manifest entry custody", () => {
  it.each([false])(
    "refuses a linked manifest without changing its target (target exists: %s)",
    async (exists) => {
      const root = join(base, "workspace"),
        path = join(root, ".dohc", "manifest.json");
      const target = join(base, "outside.json");
      const content = JSON.stringify({
        version: 1,
        workspaceId: "outside",
        kind: "personal",
        mode: "local-first",
      });
      await mkdir(dirname(path), { recursive: true });
      if (exists) await writeFile(target, content);
      await symlink(target, path, "file");
      const link = await readlink(path);
      const error = await createWorkspaceFolder({
        rootPath: root,
        homeDir,
        stateDir,
        computer,
        kind: "personal",
      }).then(
        () => null,
        (error: unknown) => error,
      );
      expect((await lstat(path)).isSymbolicLink()).toBe(true);
      expect(await readlink(path)).toBe(link);
      if (exists) expect(await readFile(target, "utf8")).toBe(content);
      else await expect(lstat(target)).rejects.toMatchObject({ code: "ENOENT" });
      expect(await readdir(join(root, ".dohc"))).toEqual(["manifest.json"]);
      expect(error).toMatchObject({
        name: "WorkspaceManifestError",
        code: "unreadable",
        message:
          "dohc didn't open .dohc/manifest.json because it isn't a regular file. Replace it with this workspace's manifest file.",
      });
    },
  );
});
