import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, expect, it } from "vitest";
import { isCloudSyncFolderCancelled } from "../ipc/errorWords";
import { deferred } from "../testing/deferred";
import { createWorkspaceFolderWithFreshness, type CreatedWorkspace } from "./createWorkspaceFolder";
import { createWorkshopIslandPlay, ISLAND_APP_ROOT } from "./workshopIsland";

const EXAMPLE_ROOT = resolve(import.meta.dirname, "../../../../examples/workshop-island");
const roots: string[] = [];

afterEach(async () => {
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
    baseFolder: () => dirs.base,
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
  return { play: () => play(null), registered, trusted };
}

it("makes a new trusted workspace and copies the example into it, without its tests", async () => {
  const dirs = await scratch();
  const { play, registered, trusted } = island(dirs);
  const workspace = await play();
  expect(workspace.rootPath.endsWith("/dohc/Workshop Island")).toBe(true);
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

it("never seeds a folder that already exists, even an empty one", async () => {
  const dirs = await scratch();
  await mkdir(`${dirs.base}/Workshop Island`, { recursive: true });
  await writeFile(`${dirs.base}/Workshop Island/notes.md`, "mine");
  await mkdir(`${dirs.base}/Workshop Island 2`);
  const { play } = island(dirs);
  const workspace = await play();
  expect(workspace.rootPath.endsWith("/Workshop Island 3")).toBe(true);
  expect(await readdir(`${dirs.base}/Workshop Island`)).toEqual(["notes.md"]);
  expect(await readdir(`${dirs.base}/Workshop Island 2`)).toEqual([]);
});

it("seeds nothing into a folder that something else wrote into while dohc made it", async () => {
  const dirs = await scratch();
  const { play, registered } = island(dirs, {
    confirmNewWorkspaceFolder: async (rootPath) => {
      await writeFile(join(rootPath, "arrived.txt"), "not dohc's");
      return true;
    },
  });
  await expect(play()).rejects.toThrow("The folder changed");
  expect(registered).toEqual([]);
  const folder = `${dirs.base}/Workshop Island`;
  expect((await readdir(folder)).toSorted()).toEqual([".dohc", "arrived.txt"]);
});

it("leaves no folder behind when the person declines a cloud-synced location", async () => {
  const dirs = await scratch();
  const { play, registered } = island(dirs, { confirmNewWorkspaceFolder: async () => false });
  const refused = await play().catch((error: unknown) => error);
  expect(isCloudSyncFolderCancelled(refused)).toBe(true);
  expect(registered).toEqual([]);
  expect(await readdir(dirs.base)).toEqual([]);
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
  expect(await readdir(dirs.base)).toEqual(["Workshop Island"]);
  // A later press is a new Play, in its own new folder.
  await play();
  expect((await readdir(dirs.base)).toSorted()).toEqual(["Workshop Island", "Workshop Island 2"]);
});
