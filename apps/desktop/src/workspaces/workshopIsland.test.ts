import { ISLAND_APP_ROOT } from "../ipc/bridgeConstants";
import { copyFile, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, expect, it, vi } from "vitest";

import { isCloudSyncFolderCancelled } from "../ipc/errorWords";
import { deferred } from "../testing/deferred";
import { createWorkspaceFolderWithFreshness, type CreatedWorkspace } from "./createWorkspaceFolder";
import { addWorkshopIsland, createWorkshopIslandPlay } from "./workshopIsland";

vi.mock(import("node:fs/promises"), async (original) => {
  const fs = await original();
  return { ...fs, copyFile: vi.fn(fs.copyFile) };
});

const EXAMPLE_ROOT = resolve(import.meta.dirname, "../../../../examples/workshop-island");
const roots: string[] = [];

afterEach(async () => {
  vi.mocked(copyFile).mockClear();
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function scratch(): Promise<{ home: string; base: string; state: string }> {
  const home = await mkdtemp(join(tmpdir(), "dohc-island-"));
  roots.push(home);
  const state = join(home, ".state");
  await mkdir(state);
  return { home, base: `${home.replaceAll("\\", "/")}/dohc`, state };
}

function island(
  dirs: { home: string; base: string; state: string },
  overrides: Partial<Parameters<typeof createWorkshopIslandPlay<null>>[0]> = {},
) {
  const registered: CreatedWorkspace[] = [];
  const trusted: string[] = [];
  const play = createWorkshopIslandPlay<null>({
    exampleRoot: EXAMPLE_ROOT,
    usableRoot: (rootPath) => rootPath,
    confirmNewWorkspaceFolder: async () => true,
    create: (rootPath) =>
      createWorkspaceFolderWithFreshness({
        rootPath,
        homeDir: dirs.home,
        stateDir: dirs.state,
        kind: "personal",
        computer: { installId: "install-1", label: "Test computer" },
      }),
    trustNewWorkspace: async (workspace) => {
      trusted.push(workspace.workspaceId);
    },
    register: (workspace) => registered.push(workspace),
    ...overrides,
  });
  return { play: (name = "Trip") => play(`${dirs.base}/${name}`, null), registered, trusted };
}

it("makes the workspace in the folder the person named and copies the example into it, without its tests", async () => {
  const dirs = await scratch();
  const { play, registered, trusted } = island(dirs);
  const workspace = await play();
  expect(workspace.rootPath.endsWith("/dohc/Trip")).toBe(true);
  expect(registered).toEqual([workspace]);
  expect(trusted).toEqual([workspace.workspaceId]);
  const app = join(workspace.rootPath, ISLAND_APP_ROOT);
  expect(await readFile(join(app, "world.json"), "utf8")).toBe(
    await readFile(join(EXAMPLE_ROOT, "world.json"), "utf8"),
  );
  expect(await readdir(join(app, "game"))).toContain("laws.ts");
  expect((await readdir(app)).some((name) => name.endsWith(".test.mts"))).toBe(false);
});

it("trusts a folder only once the island is in it", async () => {
  const dirs = await scratch();
  let seen: string[] = [];
  const { play } = island(dirs, {
    trustNewWorkspace: async (workspace) => {
      seen = await readdir(join(workspace.rootPath, ISLAND_APP_ROOT));
    },
  });
  await play();
  expect(seen).toContain("app.publish.json");
});

it.each([
  ["a folder with files", ["notes.md"]],
  ["an empty folder", []],
])("refuses %s already under that name before writing anything", async (_kind, files) => {
  const dirs = await scratch();
  await mkdir(`${dirs.base}/Trip`, { recursive: true });
  for (const file of files) await writeFile(`${dirs.base}/Trip/${file}`, "mine");
  const confirm = vi.fn(async () => true);
  const { play, registered } = island(dirs, { confirmNewWorkspaceFolder: confirm });
  await expect(play()).rejects.toThrow(
    "A folder named Trip is already there. Choose another name.",
  );
  expect(confirm).not.toHaveBeenCalled();
  expect(registered).toEqual([]);
  expect(await readdir(`${dirs.base}/Trip`)).toEqual(files);
});

it("makes nothing when the folder check refuses the path", async () => {
  const dirs = await scratch();
  const { play } = island(dirs, {
    usableRoot: () => {
      throw new Error("Workspace root must be chosen through dohc.");
    },
  });
  await expect(play()).rejects.toThrow("chosen through dohc");
  expect(await stat(dirs.base).catch(() => null)).toBeNull();
});

it("seeds nothing into a folder that something else wrote into while dohc made it", async () => {
  const dirs = await scratch();
  const { play, registered } = island(dirs, {
    create: async (rootPath) => {
      await writeFile(join(rootPath, "arrived.txt"), "not dohc's");
      return createWorkspaceFolderWithFreshness({
        rootPath,
        homeDir: dirs.home,
        stateDir: dirs.state,
        kind: "personal",
        computer: { installId: "install-1", label: "Test computer" },
      });
    },
  });
  await expect(play()).rejects.toThrow("The folder changed");
  expect(registered).toEqual([]);
  expect((await readdir(`${dirs.base}/Trip`)).toSorted()).toEqual([".dohc", "arrived.txt"]);
});

it("leaves no folder behind when the person declines a cloud-synced location", async () => {
  const dirs = await scratch();
  const { play, registered } = island(dirs, { confirmNewWorkspaceFolder: async () => false });
  const refused = await play().catch((error: unknown) => error);
  expect(isCloudSyncFolderCancelled(refused)).toBe(true);
  expect(registered).toEqual([]);
  expect(await stat(`${dirs.base}/Trip`).catch(() => null)).toBeNull();
});

it("removes the folder after a failed copy, so the same name works next time", async () => {
  const dirs = await scratch();
  const copy = vi.mocked(copyFile).getMockImplementation()!;
  vi.mocked(copyFile)
    .mockImplementationOnce(copy)
    .mockRejectedValueOnce(new Error("The disk is full."));
  const { play, registered } = island(dirs);
  await expect(play()).rejects.toThrow("The disk is full.");
  expect(registered).toEqual([]);
  expect(await readdir(dirs.base)).toEqual([]);
  const workspace = await play();
  expect(workspace.rootPath.endsWith("/dohc/Trip")).toBe(true);
  expect(registered).toEqual([workspace]);
});

it("keeps a file that arrives in the folder while a failed copy runs", async () => {
  const dirs = await scratch();
  vi.mocked(copyFile).mockImplementationOnce(async () => {
    // A sync client drops the person's file into the new folder mid-copy.
    await writeFile(`${dirs.base}/Trip/notes.txt`, "mine");
    throw new Error("The disk is full.");
  });
  const { play, registered } = island(dirs);
  await expect(play()).rejects.toThrow("The disk is full.");
  expect(registered).toEqual([]);
  expect(await readdir(`${dirs.base}/Trip`)).toEqual(["notes.txt"]);
  expect(await readFile(`${dirs.base}/Trip/notes.txt`, "utf8")).toBe("mine");
});

it("makes one island for two presses while the first is under way", async () => {
  const dirs = await scratch();
  const confirm = deferred<boolean>();
  const { play, registered } = island(dirs, { confirmNewWorkspaceFolder: () => confirm.promise });
  const first = play();
  const second = play();
  confirm.resolve(true);
  expect(await second).toBe(await first);
  expect(registered).toHaveLength(1);
  expect(await readdir(dirs.base)).toEqual(["Trip"]);
});

it.each(["file", "folder"])("leaves a differently cased %s alone", async (kind) => {
  const { home } = await scratch();
  const metadata = join(home, ".dohc");
  await mkdir(metadata);
  const existing = join(home, "Workshop-Island");
  if (kind === "folder") await mkdir(existing);
  const file = kind === "file" ? existing : join(existing, "notes.md");
  await writeFile(file, "mine");
  await expect(addWorkshopIsland(EXAMPLE_ROOT, home, () => {})).rejects.toThrow(/already/);
  expect(await readFile(file, "utf8")).toBe("mine");
  expect(await readdir(metadata)).toEqual([]);
  expect(await readdir(home)).toContain("Workshop-Island");
});

it("copies every file exclusively and omits the example's tests and release bookkeeping", async () => {
  const { home } = await scratch();
  await mkdir(join(home, ".dohc"));
  await addWorkshopIsland(EXAMPLE_ROOT, home, () => {});
  const paths = (await readdir(EXAMPLE_ROOT, { recursive: true }))
    .filter(
      (name) =>
        !name.endsWith(".test.mts") &&
        name !== "releases.json" &&
        !name.replaceAll("\\", "/").startsWith("migrations"),
    )
    .toSorted();
  expect(paths).not.toContain("releases.json");
  expect((await readdir(join(home, ISLAND_APP_ROOT), { recursive: true })).toSorted()).toEqual(
    paths,
  );
  expect(vi.mocked(copyFile).mock.calls.every(([, , flags]) => flags === 1)).toBe(true);
});

it("cleans up a partial copy and lets the next Add succeed", async () => {
  const { home } = await scratch();
  const metadata = join(home, ".dohc");
  await mkdir(metadata);
  const copy = vi.mocked(copyFile).getMockImplementation()!;
  vi.mocked(copyFile)
    .mockImplementationOnce(copy)
    .mockRejectedValueOnce(new Error("The disk is full."));
  await expect(addWorkshopIsland(EXAMPLE_ROOT, home, () => {})).rejects.toThrow(
    "The disk is full.",
  );
  expect(copyFile).toHaveBeenCalledTimes(2);
  expect(await readdir(home)).not.toContain(ISLAND_APP_ROOT);
  expect(await readdir(metadata)).toEqual([]);
  await addWorkshopIsland(EXAMPLE_ROOT, home, () => {});
  expect(await readdir(join(home, ISLAND_APP_ROOT))).toContain("app.publish.json");
  expect(await readdir(metadata)).toEqual([]);
});
