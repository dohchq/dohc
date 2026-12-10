import { describe, expect, it } from "vitest";
import { type NetworkShareProbe, onNetworkShare } from "./networkShare";

const HOME = "/Users/ada";

const MOUNTS = `/dev/disk3s3s1 on / (apfs, sealed, local, read-only, journaled)
devfs on /dev (devfs, local, nobrowse)
/dev/disk3s1 on /System/Volumes/Data (apfs, local, journaled, nobrowse, protect, root data)
map auto_home on /System/Volumes/Data/home (autofs, automounted, nobrowse)
/dev/disk4s1 on /Volumes/VS Code (hfs, local, nodev, nosuid, read-only, noowners, quarantine, mounted by ada)
//ada@nas.local/Team on /Volumes/Team (smbfs, nodev, nosuid, mounted by ada)
nas.local:/export/home/ada on /System/Volumes/Data/home/ada (nfs, nodev, nosuid, automounted)
//ada@nas.local/Team on /Users/ada/Documents/Team (smbfs, nodev, nosuid, mounted by ada)
`;

function computer(
  options: {
    platform?: NodeJS.Platform;
    links?: Record<string, string>;
    types?: Record<string, number>;
  } = {},
): NetworkShareProbe {
  return {
    platform: options.platform ?? "darwin",
    realpath: async (path) => options.links?.[path] ?? path,
    mounts: async () => MOUNTS,
    fileSystemType: async (path) => options.types?.[path] ?? 0xef53,
  };
}

describe("onNetworkShare on a Mac", () => {
  it("finds a root on a volume the kernel does not mark local, wherever it is mounted", async () => {
    const probe = computer({ links: { "/tmp/team": "/Volumes/Team/Trip" } });
    for (const root of [
      "/Volumes/Team/Trip",
      "/System/Volumes/Data/home/ada/Trip",
      `${HOME}/Documents/Team/Trip`,
      "/tmp/team",
    ]) {
      await expect(onNetworkShare(root, probe)).resolves.toBe(true);
    }
  });

  it("leaves a root on this computer's own volumes alone", async () => {
    const probe = computer();
    for (const root of [
      HOME,
      `${HOME}/Documents/Trip`,
      "/Volumes/VS Code/Trip",
      "/Volumes/Teamwork/Trip",
      "/System/Volumes/Data/home/bob/Trip",
    ]) {
      await expect(onNetworkShare(root, probe)).resolves.toBe(false);
    }
  });
});

describe("onNetworkShare on Windows", () => {
  it("finds a server's share, including one behind a mapped drive", async () => {
    const probe = computer({ platform: "win32", links: { "Z:\\Trip": "\\\\nas\\team\\Trip" } });
    await expect(onNetworkShare("\\\\nas\\team\\Trip", probe)).resolves.toBe(true);
    await expect(onNetworkShare("Z:\\Trip", probe)).resolves.toBe(true);
  });

  it("leaves local drives and WSL's shares alone", async () => {
    const probe = computer({ platform: "win32" });
    for (const root of [
      "C:\\Users\\ada\\Trip",
      "\\\\wsl$\\Ubuntu\\home\\ada\\Trip",
      "\\\\wsl.localhost\\Ubuntu\\home\\ada\\Trip",
    ]) {
      await expect(onNetworkShare(root, probe)).resolves.toBe(false);
    }
  });
});

describe("onNetworkShare on Linux", () => {
  it("finds NFS, SMB, CIFS, Ceph, AFS and 9p volumes, and only those", async () => {
    const types = {
      "/mnt/nfs": 0x6969,
      "/mnt/smb": 0x517b,
      "/mnt/cifs": 0xff534d42,
      "/mnt/smb2": 0xfe534d42,
      "/mnt/ceph": 0x00c36400,
      "/afs/example.org": 0x5346414f,
      "/mnt/9p": 0x01021997,
    };
    const probe = computer({ platform: "linux", types, links: { "/home/ada/nfs": "/mnt/nfs" } });
    for (const root of [...Object.keys(types), "/home/ada/nfs"]) {
      await expect(onNetworkShare(root, probe)).resolves.toBe(true);
    }
    await expect(onNetworkShare("/home/ada/Trip", probe)).resolves.toBe(false);
  });
});

it("finds no network share on another platform", async () => {
  await expect(
    onNetworkShare("/mnt/nfs", computer({ platform: "freebsd", types: { "/mnt/nfs": 0x6969 } })),
  ).resolves.toBe(false);
});
