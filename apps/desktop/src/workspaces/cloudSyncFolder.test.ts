import { describe, expect, it } from "vitest";
import {
  type CloudSyncFolderProbe,
  type GoogleDriveSqliteRoots,
  detectCloudSyncFolder,
} from "./cloudSyncFolder";

function windowsComputer(
  options: {
    platform?: NodeJS.Platform;
    env?: Record<string, string | undefined>;
    links?: Record<string, string>;
    files?: Record<string, string>;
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
    platform: options.platform ?? "win32",
    env,
    realpath: async (path) => {
      if (options.links && path in options.links) return options.links[path]!;
      throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    },
    readFile: async (path) => {
      const hit = Object.entries(options.files ?? {}).find(
        ([candidate]) => candidate.toLowerCase() === path.toLowerCase(),
      );
      if (hit) return hit[1];
      throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    },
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

describe("detectCloudSyncFolder", () => {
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
