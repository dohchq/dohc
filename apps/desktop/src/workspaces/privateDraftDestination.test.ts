import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { lstat, mkdir, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { join, win32 } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { createWorkspaceFolder } from "./createWorkspaceFolder";
import { createMachineRoots, machineRoots, MachineRootsError } from "./machineRoots";
import {
  checkPrivateDraftDestination,
  type PrivateDraftDestinationHost,
  type PrivateDraftRefusal,
  withSafePrivateDraftDestination,
} from "./privateDraftDestination";
import { createTestScratch } from "./testTemp";

const failure = (code: string) => Object.assign(new Error(code), { code });

type Entry = "folder" | "file" | "link" | { dev: bigint } | { fails: string };

/** A Windows disk in memory, so each rule is checked on every platform. */
function computer(entries: Record<string, Entry> = {}, real: Record<string, string> = {}) {
  const all: Record<string, Entry> = {
    "C:\\": "folder",
    "C:\\Users": "folder",
    "C:\\Users\\ada": "folder",
    "C:\\Users\\ada\\Rescued": "folder",
    ...entries,
  };
  const find = (path: string) => {
    const index = Object.keys(all).findIndex((key) => key.toLowerCase() === path.toLowerCase());
    if (index < 0) throw failure("ENOENT");
    const entry = Object.values(all)[index]!;
    if (typeof entry === "object" && "fails" in entry) throw failure(entry.fails);
    return { entry, ino: BigInt(index + 1) };
  };
  const host: PrivateDraftDestinationHost = {
    platform: "win32",
    lstat: async (path) => {
      const { entry, ino } = find(path);
      return {
        dev: typeof entry === "object" && "dev" in entry ? entry.dev : 1n,
        ino,
        isDirectory: () => entry !== "file" && entry !== "link",
        isSymbolicLink: () => entry === "link",
      };
    },
    realpath: async (path) => {
      const known = real[path];
      if (known) return known;
      find(path);
      return path;
    },
    cloud: async () => ({ kind: "clear" }),
    machine: {
      withLock: (work) => work(),
      withReservations: (work) => work(async () => undefined),
      anyReserved: async () => false,
    },
    waitMs: 50,
  };
  return { host, entries: all };
}

const RESCUED = "C:\\Users\\ada\\Rescued\\Plan.md";
const ask = (path = RESCUED, roots: string[] = [], app: string[] = []) => ({
  path,
  workspaceRoots: () => roots,
  appFolders: () => app,
});

async function refusal(
  path: string | undefined,
  { host }: { host: PrivateDraftDestinationHost },
  roots?: string[],
  app?: string[],
): Promise<PrivateDraftRefusal | "allowed"> {
  return checkPrivateDraftDestination(ask(path, roots, app), host).then(
    () => "allowed" as const,
    (error: { code: PrivateDraftRefusal }) => error.code,
  );
}

describe("checkPrivateDraftDestination", () => {
  it("allows an ordinary local folder and names every folder above it", async () => {
    const found = await checkPrivateDraftDestination(ask(), computer().host);
    expect(found).toMatchObject({
      path: RESCUED,
      folder: "C:\\Users\\ada\\Rescued",
      name: "Plan.md",
    });
    expect(found.ancestors.map(({ path }) => path)).toEqual([
      "C:\\Users\\ada\\Rescued",
      "C:\\Users\\ada",
      "C:\\Users",
      "C:\\",
    ]);
  });

  it("refuses off Windows", async () => {
    const { host } = computer();
    expect(await refusal(RESCUED, { host: { ...host, platform: "darwin" } })).toBe("unsupported");
  });

  it.each([
    "\\\\nas\\ada\\Plan.md",
    "\\\\?\\C:\\Users\\ada\\Plan.md",
    "\\\\.\\C:\\Users\\Plan.md",
    "Plan.md",
    "C:Plan.md",
    "/home/ada/Plan.md",
  ])("refuses %s, which isn't a plain local path", async (path) => {
    expect(await refusal(path, computer())).toBe("not-local");
  });

  it.each(["Plan.md:hidden", "Plan.", "Plan ", "nul", "COM1.txt", "a?b", ".dohc"])(
    "refuses the name %s",
    async (name) => {
      expect(await refusal(`C:\\Users\\ada\\Rescued\\${name}`, computer())).toBe("name");
    },
  );

  it("refuses mapped and substituted drives, links and mounted disks", async () => {
    const drive = { "Z:\\": "folder", "Z:\\Docs": "folder" } as const;
    const share = computer(drive, { "Z:\\Docs": "\\\\nas\\ada\\Docs" });
    expect(await refusal("Z:\\Docs\\a.md", share)).toBe("not-local");
    const substituted = computer(drive, { "Z:\\Docs": "C:\\Users\\ada\\Docs" });
    expect(await refusal("Z:\\Docs\\a.md", substituted)).toBe("not-local");
    expect(await refusal(RESCUED, computer({ "C:\\Users\\ada": "link" }))).toBe("linked");
    expect(await refusal(RESCUED, computer({ "C:\\Users\\ada\\Rescued": { dev: 2n } }))).toBe(
      "linked",
    );
  });

  it("returns the full name for a folder chosen by its short one", async () => {
    const machine = computer(
      { "C:\\Users\\ada\\RESCUE~1": "folder" },
      { "C:\\Users\\ada\\RESCUE~1": "C:\\Users\\ada\\Rescued" },
    );
    const found = await checkPrivateDraftDestination(
      ask("C:\\Users\\ada\\RESCUE~1\\Plan.md"),
      machine.host,
    );
    expect(found.path).toBe(RESCUED);
  });

  it("refuses a missing folder and a taken name", async () => {
    expect(await refusal("C:\\Gone\\a.md", computer())).toBe("missing-folder");
    expect(await refusal(RESCUED, computer({ [RESCUED]: "file" }))).toBe("taken");
  });

  it("refuses listed roots at any depth, whatever their spelling, but not a sibling", async () => {
    const machine = computer();
    expect(await refusal(RESCUED, machine, ["c:/users/ADA/rescued/"])).toBe("workspace");
    expect(await refusal(RESCUED, machine, ["C:\\Users\\ada"])).toBe("workspace");
    expect(await refusal(RESCUED, machine, ["C:\\Users\\ada\\Rescue"])).toBe("allowed");
    expect(await refusal(RESCUED, machine, ["C:\\Users\\ada\\Rescued\\Home"])).toBe("allowed");
  });

  it("refuses a root that is the same folder under another path", async () => {
    const machine = computer({}, { "D:\\Alias": "C:\\Users\\ada" });
    expect(await refusal(RESCUED, machine, ["D:\\Alias"])).toBe("workspace");
  });

  it("refuses dohc's own folders and any other profile's", async () => {
    expect(await refusal(RESCUED, computer(), [], ["C:\\Users\\ada"])).toBe("app-storage");
    const profile = computer({ "C:\\Users\\ada\\dohc-workspaces.json": "file" });
    expect(await refusal(RESCUED, profile)).toBe("app-storage");
  });

  it.each(["folder", "file", "link"] as const)(
    "refuses a parent with a .dohc %s, listed or forgotten",
    async (kind) => {
      expect(await refusal(RESCUED, computer({ "C:\\Users\\ada\\.dohc": kind }))).toBe("workspace");
    },
  );

  it("refuses whatever it can't read instead of guessing", async () => {
    const denied = { fails: "EACCES" };
    expect(await refusal(RESCUED, computer({ "C:\\Users\\ada\\.dohc": denied }))).toBe("uncertain");
    expect(await refusal(RESCUED, computer({ "C:\\Users\\ada": denied }))).toBe("uncertain");
    expect(await refusal(RESCUED, computer({ [RESCUED]: denied }))).toBe("uncertain");
    expect(await refusal(RESCUED, computer({ "D:\\Home": denied }), ["D:\\Home"])).toBe(
      "uncertain",
    );
    // A listed folder that is simply gone holds nothing.
    expect(await refusal(RESCUED, computer(), ["D:\\Gone"])).toBe("allowed");
  });

  it("refuses when a disk doesn't answer", async () => {
    const { host } = computer();
    const hung = {
      ...host,
      realpath: (path: string) =>
        path.startsWith("\\\\") ? new Promise<string>(() => undefined) : host.realpath(path),
    };
    expect(await refusal(RESCUED, { host: hung }, ["\\\\nas\\Home"])).toBe("uncertain");
  });

  it("refuses cloud folders, unread cloud settings and reserved folders", async () => {
    const { host } = computer();
    const match = { service: "OneDrive", syncRoot: "C:\\Users\\ada" };
    const synced = { ...host, cloud: async () => ({ kind: "synced" as const, match }) };
    expect(await refusal(RESCUED, { host: synced })).toBe("cloud");
    const unread = {
      ...host,
      cloud: async () => ({ kind: "uncertain" as const, sources: ["hklmSyncRoots"] }),
    };
    await expect(checkPrivateDraftDestination(ask(), unread)).rejects.toMatchObject({
      code: "uncertain",
      detail: "cloud: hklmSyncRoots",
    });
    const failed = { ...host, cloud: () => Promise.reject(new Error("no answer")) };
    expect(await refusal(RESCUED, { host: failed })).toBe("uncertain");

    const anyReserved = vi.fn(async () => true);
    const reserved = { ...host, machine: { ...host.machine, anyReserved } };
    expect(await refusal(RESCUED, { host: reserved })).toBe("workspace");
    expect(anyReserved).toHaveBeenCalledWith([
      "C:\\Users\\ada\\Rescued",
      "C:\\Users\\ada",
      "C:\\Users",
      "C:\\",
    ]);
    const unlisted = {
      ...host,
      machine: {
        ...host.machine,
        anyReserved: () => Promise.reject(new MachineRootsError("unavailable")),
      },
    };
    expect(await refusal(RESCUED, { host: unlisted })).toBe("uncertain");
  });
});

describe("withSafePrivateDraftDestination", () => {
  it("never commits when something changed while it waited for the lock", async () => {
    const changes: [PrivateDraftRefusal, (entries: Record<string, Entry>) => void][] = [
      ["workspace", (entries) => (entries["C:\\Users\\ada\\.dohc"] = "folder")],
      ["taken", (entries) => (entries[RESCUED] = "file")],
      ["linked", (entries) => (entries["C:\\Users\\ada\\Rescued"] = "link")],
      ["missing-folder", (entries) => delete entries["C:\\Users\\ada\\Rescued"]],
    ];
    for (const [code, change] of changes) {
      const { host, entries } = computer();
      const commit = vi.fn(async () => undefined);
      const machine = {
        ...host.machine,
        withLock: <T>(work: () => Promise<T>) => (change(entries), work()),
      };
      await expect(
        withSafePrivateDraftDestination(ask(), commit, { ...host, machine }),
      ).rejects.toMatchObject({ code });
      expect(commit).not.toHaveBeenCalled();
    }
  });

  it("reads the workspace list again under the lock and at each recheck", async () => {
    const { host } = computer();
    let roots: string[] = [];
    const input = { ...ask(), workspaceRoots: () => roots };
    await expect(
      withSafePrivateDraftDestination(
        input,
        async ({ recheck }) => {
          await recheck();
          roots = ["C:\\Users\\ada"];
          await recheck();
        },
        host,
      ),
    ).rejects.toMatchObject({ code: "workspace" });
  });

  it("refuses without a lock and passes the commit's own error through", async () => {
    const { host } = computer();
    const commit = vi.fn(async () => undefined);
    for (const [code, expected] of [
      ["busy", "busy"],
      ["unavailable", "uncertain"],
    ] as const) {
      const machine = {
        ...host.machine,
        withLock: () => Promise.reject(new MachineRootsError(code)),
      };
      await expect(
        withSafePrivateDraftDestination(ask(), commit, { ...host, machine }),
      ).rejects.toMatchObject({ code: expected });
    }
    expect(commit).not.toHaveBeenCalled();
    const stopped = new MachineRootsError("busy");
    await expect(
      withSafePrivateDraftDestination(ask(), () => Promise.reject(stopped), host),
    ).rejects.toBe(stopped);
  });
});

describe.runIf(process.platform === "win32")("on a Windows disk", () => {
  const live = (machine = createMachineRoots({ namespace: `dohc-test-${randomUUID()}` })) =>
    ({
      platform: "win32",
      lstat: (path) => lstat(path, { bigint: true }),
      realpath: (path) => realpath(path),
      cloud: async () => ({ kind: "clear" }),
      machine,
      waitMs: 5_000,
    }) satisfies PrivateDraftDestinationHost;

  it("saves beside a workspace, never in one, even after its folder loses its listing", async () => {
    const root = await createTestScratch("dohc-private-draft-");
    await mkdir(join(root, "Home", ".dohc"), { recursive: true });
    await mkdir(join(root, "Home", "Notes"));
    await symlink(join(root, "Home"), join(root, "Link"), "junction");
    const host = live();
    const save = (path: string) =>
      withSafePrivateDraftDestination(
        ask(path),
        ({ destination }) => writeFile(destination.path, "mine", { flag: "wx" }),
        host,
      );
    await save(join(root, "Plan.md"));
    await expect(save(join(root, "Plan.md"))).rejects.toMatchObject({ code: "taken" });
    await expect(save(join(root, "Home", "Notes", "a.md"))).rejects.toMatchObject({
      code: "workspace",
    });
    await expect(save(join(root, "Link", "a.md"))).rejects.toMatchObject({ code: "linked" });
  });

  it("notices a folder replaced by another one with the same name", async () => {
    const root = await createTestScratch("dohc-private-draft-");
    const folder = join(root, "Rescued");
    await mkdir(folder);
    await expect(
      withSafePrivateDraftDestination(
        ask(join(folder, "a.md")),
        async ({ recheck }) => {
          await rename(folder, join(root, "Moved"));
          await mkdir(folder);
          await recheck();
        },
        live(),
      ),
    ).rejects.toMatchObject({ code: "changed" });
  });

  it("holds off a real new workspace until the save is placed, then lets it be made", async () => {
    const root = await createTestScratch("dohc-private-draft-");
    const stateDir = join(root, "state");
    await mkdir(stateDir);
    const make = async (name: string) => {
      await mkdir(join(root, name));
      const started = performance.now();
      await createWorkspaceFolder({
        rootPath: join(root, name),
        homeDir: join(root, "home"),
        stateDir,
        kind: "personal",
        computer: { installId: "computer", label: "Computer" },
      });
      return performance.now() - started;
    };
    const usual = await make("First");
    const marker = join(root, "Later", ".dohc");
    let making!: Promise<unknown>;
    // The app's own lock, which createWorkspaceFolder takes.
    await withSafePrivateDraftDestination(
      ask(join(root, "Plan.md")),
      async ({ destination }) => {
        making = make("Later");
        await new Promise((resolve) => setTimeout(resolve, 200 + usual * 3));
        expect(existsSync(marker)).toBe(false);
        await writeFile(destination.path, "mine", { flag: "wx" });
      },
      live(machineRoots),
    );
    await making;
    expect(existsSync(marker)).toBe(true);
    await expect(
      checkPrivateDraftDestination(ask(join(root, "Later", "b.md")), live(machineRoots)),
    ).rejects.toMatchObject({ code: "workspace" });
  });

  it("refuses a folder reserved for a workspace that isn't made yet", async () => {
    const root = await createTestScratch("dohc-private-draft-");
    const host = live();
    const home = join(root, "Home");
    await host.machine.withReservations(async (reserve) => {
      await reserve(home);
      await mkdir(home);
      await expect(
        checkPrivateDraftDestination(ask(join(home, "a.md")), host),
      ).rejects.toMatchObject({ code: "workspace" });
    });
    await expect(
      checkPrivateDraftDestination(ask(join(home, "a.md")), host),
    ).resolves.toMatchObject({ folder: win32.normalize(home) });
    await rm(home, { recursive: true });
  });
});
