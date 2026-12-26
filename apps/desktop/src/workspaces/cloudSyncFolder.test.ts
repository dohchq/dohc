import { describe, expect, it, vi } from "vitest";
import { join } from "node:path";
import { mkdir, readdir, rename } from "node:fs/promises";
import { createTestScratch } from "./testTemp";
import {
  type CloudSyncFolderProbe,
  type GoogleDriveSqliteRoots,
  detectCloudSyncFolder,
  createCloudSyncConfirmationTracker,
  matchesRegisteredWorkspaceRoot,
  readGoogleDriveRootsFromSqlite,
} from "./cloudSyncFolder";

vi.mock("node:fs/promises", async (original) => {
  const fs = await original<typeof import("node:fs/promises")>();
  return { ...fs, rename: vi.fn(fs.rename) };
});

function windowsComputer(
  options: {
    env?: Record<string, string | undefined>;
    reg?: Record<string, string>;
    googleDriveSqlite?: Partial<GoogleDriveSqliteRoots>;
  } = {},
): CloudSyncFolderProbe {
  const env = {
    SystemDrive: "C:",
    USERNAME: "ada",
    USERPROFILE: "C:\\Users\\ada",
    LOCALAPPDATA: "C:\\Users\\ada\\AppData\\Local",
    APPDATA: "C:\\Users\\ada\\AppData\\Roaming",
    ...options.env,
  };
  return {
    platform: "win32",
    env,
    realpath: missingFile,
    readFile: missingFile,
    regQuery: async (args) => {
      const key = args[1] ?? "";
      const hit = Object.entries(options.reg ?? {}).find(
        ([candidate]) => candidate.toLowerCase() === key.toLowerCase(),
      );
      return hit ? hit[1] : null;
    },
    readGoogleDriveSqlite: async () => ({
      mirroredRoots: options.googleDriveSqlite?.mirroredRoots ?? [],
      mountPoints: options.googleDriveSqlite?.mountPoints ?? [],
    }),
  };
}

async function missingFile(): Promise<never> {
  throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
}

it("persists confirmed roots across restarts and distinguishes similar folder names", async () => {
  const root = await createTestScratch("dohc-cloud-confirm-");
  const chosen = join(root, "Photos");
  await mkdir(chosen);
  const state = join(root, "state");
  const open = () =>
    createCloudSyncConfirmationTracker({ filePath: () => join(state, "confirmed.json") });
  if (process.platform === "win32") {
    vi.mocked(rename).mockRejectedValueOnce(
      Object.assign(new Error("File busy"), { code: "EBUSY" }),
    );
  }
  await open().confirm(chosen);
  const reopened = open();
  expect(await reopened.isConfirmed(join(chosen, "Summer"))).toBe(true);
  expect(await reopened.isConfirmed(join(root, "Photos-old"))).toBe(false);
  expect(await matchesRegisteredWorkspaceRoot(chosen, [chosen])).toBe(true);
  expect(await matchesRegisteredWorkspaceRoot(join(chosen, "Summer"), [chosen])).toBe(false);
  expect(await readdir(state)).toEqual(["confirmed.json"]);
});

it("leaves a missing Drive preferences database absent", async () => {
  const root = await createTestScratch("dohc-cloud-preferences-");
  expect(await readGoogleDriveRootsFromSqlite(join(root, "missing.db"))).toEqual({
    mirroredRoots: [],
    mountPoints: [],
  });
  expect(await readdir(root)).toEqual([]);
});

describe("detectCloudSyncFolder", () => {
  it("excludes the Windows system drive from streamed Drive mounts regardless of environment key casing", async () => {
    const probe = windowsComputer({
      env: { SystemDrive: undefined, SYSTEMDRIVE: "D:" },
      googleDriveSqlite: { mountPoints: ["D:", "G:"] },
    });
    await expect(detectCloudSyncFolder("D:\\Work", probe)).resolves.toBeNull();
    await expect(detectCloudSyncFolder("G:\\Work", probe)).resolves.toEqual({
      service: "Google Drive",
      syncRoot: "G:\\",
    });
  });

  it("detects OneDrive from environment variables and respects folder boundaries", async () => {
    const probe = windowsComputer({
      env: {
        OneDrive: "C:\\Users\\ada\\OneDrive",
        OneDriveCommercial: "D:\\Work\\OneDrive - Contoso",
      },
    });
    await expect(
      detectCloudSyncFolder("C:/Users/ADA/onedrive/Documents/Trip", probe),
    ).resolves.toEqual({
      service: "OneDrive",
      syncRoot: "C:\\Users\\ada\\OneDrive",
    });
    await expect(detectCloudSyncFolder("\\\\?\\C:\\Users\\ada\\OneDrive", probe)).resolves.toEqual({
      service: "OneDrive",
      syncRoot: "C:\\Users\\ada\\OneDrive",
    });
    await expect(
      detectCloudSyncFolder("D:\\Work\\OneDrive - Contoso\\Projects", probe),
    ).resolves.toEqual({
      service: "OneDrive",
      syncRoot: "D:\\Work\\OneDrive - Contoso",
    });
    await expect(
      detectCloudSyncFolder("C:\\Users\\ada\\OneDriveBackup\\Trip", probe),
    ).resolves.toBe(null);
    await expect(detectCloudSyncFolder("C:\\Users\\ada\\dohc\\Personal", probe)).resolves.toBe(
      null,
    );
  });

  it("detects providers registered in Windows SyncRootManager, including unknown providers", async () => {
    const syncRootOutput = `
HKEY_LOCAL_MACHINE\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Explorer\\SyncRootManager\\OneDrive!S-1-5-21-1!Personal
    DisplayNameResource    REG_SZ    OneDrive

HKEY_LOCAL_MACHINE\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Explorer\\SyncRootManager\\OneDrive!S-1-5-21-1!Personal\\UserSyncRoots
    S-1-5-21-1    REG_EXPAND_SZ    %USERPROFILE%\\OneDrive

HKEY_LOCAL_MACHINE\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Explorer\\SyncRootManager\\AppleInc.iCloud_abc!S-1-5-21-1!Default\\UserSyncRoots
    S-1-5-21-1    REG_SZ    C:\\Users\\ada\\iCloudDrive

HKEY_LOCAL_MACHINE\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Explorer\\SyncRootManager\\CustomProvider!S-1-5-21-1!Main\\UserSyncRoots
    S-1-5-21-1    REG_SZ    C:\\Users\\ada\\CloudVault
`;
    const probe = windowsComputer({
      reg: {
        "HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Explorer\\SyncRootManager":
          syncRootOutput,
      },
    });

    await expect(detectCloudSyncFolder("C:\\Users\\ada\\OneDrive\\Notes", probe)).resolves.toEqual({
      service: "OneDrive",
      syncRoot: "C:\\Users\\ada\\OneDrive",
    });
    await expect(
      detectCloudSyncFolder("C:\\Users\\ada\\iCloudDrive\\Docs", probe),
    ).resolves.toEqual({
      service: "iCloud Drive",
      syncRoot: "C:\\Users\\ada\\iCloudDrive",
    });
    await expect(detectCloudSyncFolder("C:\\Users\\ada\\CloudVault\\App", probe)).resolves.toEqual({
      service: null,
      syncRoot: "C:\\Users\\ada\\CloudVault",
    });
    await expect(detectCloudSyncFolder("C:\\Users\\ada\\Notes", probe)).resolves.toBe(null);
  });
});
