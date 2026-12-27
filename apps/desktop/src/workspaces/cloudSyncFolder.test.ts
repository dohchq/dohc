import { afterEach, describe, expect, it, vi } from "vitest";
import { join } from "node:path";
import { mkdir, readdir, rename } from "node:fs/promises";
import { createTestScratch } from "./testTemp";
import { readCloudRegistry, type CloudRegistry } from "./cloudRegistry";
import {
  type CloudSyncFolderProbe,
  type GoogleDriveSqliteRoots,
  detectCloudSyncFolder,
  createCloudSyncConfirmationTracker,
  matchesRegisteredWorkspaceRoot,
  readGoogleDriveRootsFromSqlite,
} from "./cloudSyncFolder";

const command = vi.hoisted(() => vi.fn());
afterEach(() => {
  command.mockReset();
});
vi.mock("node:child_process", async (original) => ({
  ...(await original<typeof import("node:child_process")>()),
  execFile: command,
}));

vi.mock("node:fs/promises", async (original) => {
  const fs = await original<typeof import("node:fs/promises")>();
  return { ...fs, rename: vi.fn(fs.rename) };
});

function windowsComputer(
  options: {
    env?: Record<string, string | undefined>;
    reg?: CloudRegistry;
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
    readRegistry: async () => options.reg ?? {},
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
  it("warns about a registered folder outside the legacy code page", async () => {
    const root = "D:\\Zoë\\同步\\Équipe";
    const header = "HKEY_CURRENT_USER\\Software\\Microsoft\\OneDrive\\Accounts\\Business1";
    command.mockImplementation((_file, _args, _options, done) =>
      done(
        null,
        JSON.stringify({
          hklmSyncRoots: "",
          hkcuSyncRoots: "",
          oneDriveAccounts: header + "\r\n    UserFolder    REG_SZ    " + root,
          googleDriveHkcu: "",
          googleDrivePolicy: "",
          googleDriveHklm: "",
          boxPrefs: "",
          boxCustomLocation: "",
        }),
      ),
    );
    const probe = { ...windowsComputer(), readRegistry: readCloudRegistry };
    expect(await detectCloudSyncFolder(root + "\\Work", probe)).toEqual({
      service: "OneDrive",
      syncRoot: root,
    });
    expect(command).toHaveBeenCalledWith(
      expect.stringMatching(/powershell\.exe$/i),
      [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        expect.stringContaining("[Console]::OutputEncoding = [Text.UTF8Encoding]"),
      ],
      expect.objectContaining({ encoding: "utf8", windowsHide: true }),
      expect.any(Function),
    );
    expect(command).toHaveBeenCalledTimes(1);
  });

  it("keeps other providers when PowerShell and one fallback query are blocked", async () => {
    command.mockImplementation((_file, args, _options, done) => {
      if (args[0] !== "query" || args[1].endsWith("\\DriveFS")) throw new Error("Blocked");
      done(
        null,
        args[3] === "sync_directory_path" ? "    sync_directory_path    REG_SZ    D:\\Box" : "",
      );
    });
    const probe = {
      ...windowsComputer({ env: { OneDrive: "D:\\Personal" } }),
      readRegistry: readCloudRegistry,
    };
    expect(await detectCloudSyncFolder("D:\\Box\\Work", probe)).toEqual({
      service: "Box",
      syncRoot: "D:\\Box",
    });
    expect(await detectCloudSyncFolder("D:\\Personal", probe)).toEqual({
      service: "OneDrive",
      syncRoot: "D:\\Personal",
    });
  });

  it("matches OneDrive accounts and mounted libraries without treating other settings as roots", async () => {
    const probe = windowsComputer({
      env: { EMPTY: "" },
      reg: {
        oneDriveAccounts: [
          "HKEY_CURRENT_USER\\Software\\Microsoft\\OneDrive\\Accounts\\Business1",
          "    UserFolder    REG_SZ    D:\\Zoë\\Sync%empty%",
          "    OtherSetting    REG_SZ    D:\\Elsewhere",
          "HKEY_CURRENT_USER\\Software\\Microsoft\\OneDrive\\Accounts\\Business1\\ScopeIdToMountPointPathCache",
          "    library    REG_SZ    D:\\Zoë\\Équipe",
        ].join("\r\n"),
      },
    });
    for (const syncRoot of ["D:\\Zoë\\Sync", "D:\\Zoë\\Équipe"]) {
      expect(await detectCloudSyncFolder(syncRoot, probe)).toEqual({
        service: "OneDrive",
        syncRoot,
      });
    }
    expect(await detectCloudSyncFolder("D:\\Elsewhere", probe)).toBeNull();
  });

  it("matches the configured Drive mount and the Box subfolder below its custom location", async () => {
    const probe = windowsComputer({
      reg: {
        googleDriveHkcu: "    DefaultMountPoint    REG_SZ    G",
        boxCustomLocation: "    CustomBoxLocation    REG_EXPAND_SZ    %userprofile%\\同步",
      },
    });
    expect(await detectCloudSyncFolder("G:\\Photos", probe)).toEqual({
      service: "Google Drive",
      syncRoot: "G:\\",
    });
    expect(await detectCloudSyncFolder("C:\\Users\\ada\\同步\\Box\\Work", probe)).toEqual({
      service: "Box",
      syncRoot: "C:\\Users\\ada\\同步\\Box",
    });
    expect(await detectCloudSyncFolder("C:\\Users\\ada\\同步", probe)).toBeNull();
  });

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
        hklmSyncRoots: syncRootOutput,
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
