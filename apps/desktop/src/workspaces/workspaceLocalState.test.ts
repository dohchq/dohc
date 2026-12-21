import {
  chmod,
  link,
  lstat,
  mkdir,
  readdir,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DaemonRefusalError, type Request, type Response } from "@dohc/workspace-engine-client";
import {
  EngineWorkspaceSessions,
  type EngineDaemonClient,
} from "@dohc/workspace-engine-client/daemon";
import {
  existingLocalStateDir,
  localStateDir,
  LocalStateUnavailableError,
  ownedSqliteFiles,
  readLocalStateFrom,
  readOwnedLocalState,
  readOwnedLocalStateFolder,
} from "./workspaceLocalState";
import { canOpenWithoutStore } from "./collectionsHolder";
import { recordJoined } from "./syncHistory";
import { createTestScratch } from "./testTemp";

const ownedLocalStateDir = (rootPath: string) => readOwnedLocalState(rootPath, async (dir) => dir);
const existingLocalStateFolder = (rootPath: string, name: string) =>
  readOwnedLocalStateFolder(rootPath, name, async (dir) => dir);

// A daemon whose opens answer as the engine's do: it prepares the folder,
// then says whether it is ready.
class Daemon implements EngineDaemonClient {
  ready = true;
  hold: Promise<void> | null = null;
  fail = false;
  busy = 0;

  async sendRequest(request: Request): Promise<Response> {
    if (request.method === "workspace.open") {
      await this.hold;
      if (this.busy > 0) {
        this.busy -= 1;
        throw new DaemonRefusalError(
          { code: "OVERLOADED", message: "engine-store-busy", retry: "afterBackoff" },
          undefined,
        );
      }
      if (this.fail) throw new Error("open refused");
      const { rootDir } = request.params as { rootDir: string };
      await mkdir(join(rootDir, ".dohc", "local"), { recursive: true });
      return { id: request.id, result: { workspace: "handle", localStateReady: this.ready } };
    }
    if (request.method === "workspace.close") return { id: request.id, result: { closed: true } };
    throw new Error(`Unexpected method: ${request.method}`);
  }

  close(): void {}
}

const opened: EngineWorkspaceSessions[] = [];
afterEach(async () => {
  for (const sessions of opened.splice(0)) await sessions.closeAll();
});

let workspaces = 0;
async function engine(sleep: (ms: number) => Promise<void> = async () => undefined) {
  const daemon = new Daemon();
  const sessions = new EngineWorkspaceSessions({ currentClient: () => daemon }, { sleep });
  opened.push(sessions);
  readLocalStateFrom(sessions);
  workspaces += 1;
  const workspace = {
    workspaceId: `local-state-${workspaces}`,
    rootPath: await createTestScratch("dohc-local-state-"),
  };
  const open = () => sessions.run(workspace, async () => undefined);
  return { daemon, sessions, workspace, open };
}

async function refusal(promise: Promise<unknown>) {
  const error = await promise.then(
    () => null,
    (caught: unknown) => caught,
  );
  expect(error).toBeInstanceOf(LocalStateUnavailableError);
  return (error as LocalStateUnavailableError).refusal;
}

describe("an older home with no list storage or staged app decisions", () => {
  it("checks without creating files and refuses a joined home or a holder", async () => {
    const { workspace, open } = await engine();
    await open();
    const check = () => canOpenWithoutStore(workspace.rootPath, workspace.workspaceId);
    const metadata = join(workspace.rootPath, ".dohc");
    const before = await readdir(metadata, { recursive: true });
    expect(await check()).toBe(true);
    expect(await readdir(metadata, { recursive: true })).toEqual(before);
    await writeFile(join(metadata, "collections.json"), "invalid");
    expect(await check()).toBe(false);
    await rm(join(metadata, "collections.json"));
    await recordJoined(workspace.rootPath);
    expect(await check()).toBe(false);
  });
  it.each(["local/datasets", "datasets", "local/staged-apps"])(
    "blocks every remnant in %s",
    async (folder) => {
      const { workspace, open } = await engine();
      await open();
      const check = () => canOpenWithoutStore(workspace.rootPath, workspace.workspaceId);
      const directory = join(workspace.rootPath, ".dohc", folder);
      await mkdir(directory, { mode: 0o700 });
      expect(await check()).toBe(true);
      for (const name of [
        "state.sqlite",
        "state.sqlite-wal",
        "state.sqlite-shm",
        "state.sqlite-journal",
        "state.sqlite.moving",
        "state.sqlite.moving-wal",
        "unknown",
      ]) {
        const file = join(directory, name);
        await writeFile(file, "kept");
        expect(await check(), name).toBe(false);
        expect(await readFile(file, "utf8")).toBe("kept");
        await rm(file);
      }
      await rm(directory, { recursive: true });
      await writeFile(directory, "not a folder");
      expect(await check()).toBe(false);
      await rm(directory);
      const outside = await createTestScratch("dohc-outside-");
      await symlink(outside, directory, "dir");
      expect(await check()).toBe(false);
    },
  );
});

describe("this computer's .dohc/local", () => {
  it("refuses a writer until this workspace's engine open finished, and creates nothing", async () => {
    const { workspace, open } = await engine();
    expect(await refusal(localStateDir(workspace))).toBe("not-opened");
    expect(await lstat(join(workspace.rootPath, ".dohc")).catch(() => null)).toBeNull();

    await mkdir(join(workspace.rootPath, ".dohc", "local"), { recursive: true });
    expect(await refusal(localStateDir(workspace))).toBe("not-opened");

    await open();
    const dir = await localStateDir(workspace);
    expect(await readdir(dir)).toEqual([]);
    const elsewhere = { ...workspace, rootPath: await createTestScratch("dohc-local-state-") };
    await mkdir(join(elsewhere.rootPath, ".dohc", "local"), { recursive: true });
    expect(await refusal(localStateDir(elsewhere))).toBe("not-opened");
  });

  it("refuses a writer once the workspace closes, and until a reopen finishes", async () => {
    const { daemon, sessions, workspace, open } = await engine();
    await open();
    await expect(localStateDir(workspace)).resolves.toMatch(/local$/);
    await sessions.closeWorkspaceBinding(workspace);
    expect(await refusal(localStateDir(workspace))).toBe("not-opened");

    const held = Promise.withResolvers<void>();
    daemon.hold = held.promise;
    const reopening = open();
    expect(await refusal(localStateDir(workspace))).toBe("not-opened");
    held.resolve();
    await reopening;
    await expect(localStateDir(workspace)).resolves.toMatch(/local$/);
  });

  it("refuses a link at .dohc/local to writers and readers, and leaves its target alone", async () => {
    const { workspace, open } = await engine();
    await open();
    const outside = await createTestScratch("dohc-local-state-outside-");
    await rm(join(workspace.rootPath, ".dohc", "local"), { recursive: true });
    await symlink(outside, join(workspace.rootPath, ".dohc", "local"), "dir");
    expect(await refusal(localStateDir(workspace))).toBe("not-opened");
    expect(await existingLocalStateDir(workspace.rootPath)).toBeNull();
    expect(await readdir(outside)).toEqual([]);
  });

  // Root ignores modes, and Windows has none.
  it
    .skipIf(process.platform === "win32" || process.getuid?.() === 0)
    .each([".dohc", "root"] as const)(
    "tells a writer it may not read the workspace's %s, not that it is still opening",
    async (at) => {
      const { workspace, open } = await engine();
      await open();
      const locked = at === "root" ? workspace.rootPath : join(workspace.rootPath, ".dohc");
      await chmod(locked, 0o000);
      try {
        expect(await refusal(localStateDir(workspace))).toBe("denied");
      } finally {
        await chmod(locked, 0o700);
      }
      await expect(localStateDir(workspace)).resolves.toMatch(/local$/);
    },
  );

  // A SQLite database in `.dohc/local` can decide what dohc does, such as the
  // next operation number, so each of its files must be one only this user can change.
  it.skipIf(process.platform === "win32")(
    "trusts a SQLite database only when it and each of its files is this user's alone",
    async () => {
      const folder = await createTestScratch("dohc-local-sqlite-");
      const elsewhere = await createTestScratch("dohc-local-sqlite-elsewhere-");
      expect(await ownedSqliteFiles(folder, "state.sqlite")).toBe(true);
      for (const name of [
        "state.sqlite",
        "state.sqlite-wal",
        "state.sqlite-shm",
        "state.sqlite-journal",
      ])
        await writeFile(join(folder, name), "", { mode: 0o644 });
      expect(await ownedSqliteFiles(folder, "state.sqlite")).toBe(true);
      const someoneElse = vi.spyOn(process, "getuid").mockReturnValue(process.getuid!() + 1);
      try {
        expect(await ownedSqliteFiles(folder, "state.sqlite")).toBe(false);
      } finally {
        someoneElse.mockRestore();
      }
      for (const [name, untrust, restore] of [
        [
          "state.sqlite",
          () => chmod(join(folder, "state.sqlite"), 0o664),
          () => chmod(join(folder, "state.sqlite"), 0o644),
        ],
        [
          "state.sqlite-wal",
          () => link(join(folder, "state.sqlite-wal"), join(elsewhere, "wal")),
          () => rm(join(elsewhere, "wal")),
        ],
        [
          "state.sqlite-shm",
          async () => {
            await rm(join(folder, "state.sqlite-shm"));
            await symlink(join(elsewhere, "shm"), join(folder, "state.sqlite-shm"));
          },
          async () => {
            await rm(join(folder, "state.sqlite-shm"));
            await writeFile(join(folder, "state.sqlite-shm"), "");
          },
        ],
        [
          "state.sqlite-journal",
          () => chmod(join(folder, "state.sqlite-journal"), 0o646),
          () => chmod(join(folder, "state.sqlite-journal"), 0o644),
        ],
      ] as const) {
        await untrust();
        expect(await ownedSqliteFiles(folder, "state.sqlite"), name).toBe(false);
        await restore();
        expect(await ownedSqliteFiles(folder, "state.sqlite"), name).toBe(true);
      }
    },
  );
});

// Node can't see who may change a folder on Windows, so there a reader trusts
// `.dohc/local` only while the engine's open holds it.
describe("this computer's .dohc/local for a reader on Windows", () => {
  const platform = process.platform;
  const runOn = (system: NodeJS.Platform) =>
    Object.defineProperty(process, "platform", { value: system });
  afterEach(() => runOn(platform));
  // The test scratch is made for the system the tests run on.
  async function windowsEngine(sleep?: (ms: number) => Promise<void>) {
    const made = await engine(sleep);
    runOn("win32");
    return made;
  }

  it("refuses a reader until this workspace's engine open holds the folder, and again once it closes", async () => {
    const { sessions, workspace, open } = await windowsEngine();
    await mkdir(join(workspace.rootPath, ".dohc", "local", "automations"), { recursive: true });
    expect(await refusal(ownedLocalStateDir(workspace.rootPath))).toBe("not-opened");
    expect(await refusal(existingLocalStateFolder(workspace.rootPath, "automations"))).toBe(
      "not-opened",
    );

    await open();
    expect(await ownedLocalStateDir(workspace.rootPath)).toMatch(/local$/);
    expect(await existingLocalStateFolder(workspace.rootPath, "automations")).toMatch(
      /automations$/,
    );

    await sessions.closeWorkspace(workspace);
    expect(await refusal(ownedLocalStateDir(workspace.rootPath))).toBe("not-opened");
  });

  it("drops what a reader found when the open closes before the read ends, even if another open follows", async () => {
    const { sessions, workspace, open } = await windowsEngine();
    const local = join(workspace.rootPath, ".dohc", "local");
    await mkdir(local, { recursive: true });
    await writeFile(join(local, "settings.local.json"), "{}");
    const settings = (dir: string | null) => readFile(join(dir!, "settings.local.json"), "utf8");
    await open();
    expect(
      await refusal(
        readOwnedLocalState(workspace.rootPath, async (dir) => {
          await sessions.closeWorkspaceBinding(workspace);
          return settings(dir);
        }),
      ),
    ).toBe("not-opened");

    await open();
    expect(
      await refusal(
        readOwnedLocalState(workspace.rootPath, async (dir) => {
          await sessions.closeWorkspaceBinding(workspace);
          await open();
          return settings(dir);
        }),
      ),
    ).toBe("not-opened");
    expect(await readOwnedLocalState(workspace.rootPath, settings)).toBe("{}");
  });

  it("refuses a local-state read before an open or once it closes", async () => {
    const { sessions, workspace, open } = await windowsEngine();
    const local = join(workspace.rootPath, ".dohc", "local");
    await mkdir(local, { recursive: true });
    await writeFile(join(local, "settings.local.json"), JSON.stringify({ privacy: {} }));
    const readLocalJson = () =>
      readOwnedLocalState(workspace.rootPath, async (dir) =>
        dir ? JSON.parse(await readFile(join(dir, "settings.local.json"), "utf8")) : null,
      );
    expect(await refusal(readLocalJson())).toBe("not-opened");
    await open();
    expect(await readLocalJson()).toEqual({ privacy: {} });
    await sessions.closeWorkspace(workspace);
    expect(await refusal(readLocalJson())).toBe("not-opened");
  });
});
