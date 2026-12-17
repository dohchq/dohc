import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  adoptCompletedCloudLoginSession,
  runCloudLogoutTransition,
  settleStartupAccountCaches,
} from "./cloudLogin";
import { removeDirectCache } from "./directCacheCleanup";

interface Account {
  relayUrl?: string;
  userId: string;
  token?: string;
}

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "dohc-direct-cache-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

const ANN: Account = { relayUrl: "https://relay.test", userId: "ann", token: "t1" };
const BEA: Account = { relayUrl: "https://relay.test", userId: "bea", token: "t2" };

// The file name an older dohc gave an account's plain copy of its Direct messages.
const fileOf = (account: Account) =>
  `${createHash("sha256").update(`${account.relayUrl}\n${account.userId}`).digest("hex")}.json`;

async function oldCopy(dir: string, account: Account): Promise<void> {
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, fileOf(account)), '{"version":1,"conversations":[]}', "utf8");
}

const listed = (dir: string) => readdir(dir).catch(() => null);

describe("the copy older dohc versions kept of Direct messages", () => {
  it("goes at sign-out and on a switch, and stays through a same-account token rotation", async () => {
    const dir = join(await makeTempDir(), "direct-cache");
    await oldCopy(dir, ANN);
    const rotated: Account = { ...ANN, token: "t-rotated" };

    await adoptCompletedCloudLoginSession({
      clearCachedCredentials: () => undefined,
      stopEngines: async () => undefined,
      closeRelayTransportWorkspaces: async () => undefined,
      refreshCredentialCache: () => removeDirectCache(dir, rotated),
      reconcileCloud: () => undefined,
      notifySessionChanging: () => undefined,
      notifyCloudSessionChanged: () => undefined,
    });
    expect(await listed(dir)).toEqual([fileOf(ANN)]);

    await removeDirectCache(dir, BEA);
    expect(await listed(dir)).toEqual([]);

    await oldCopy(dir, BEA);
    await runCloudLogoutTransition({
      clearCachedCredentials: () => undefined,
      logout: async () => undefined,
      clearAccountCaches: () => removeDirectCache(dir),
      stopEngines: async () => undefined,
      closeRelayTransportWorkspaces: async () => undefined,
      notifyWorkspaceActivity: () => undefined,
      notifyCloudSessionChanged: () => undefined,
    });
    expect(await listed(dir)).toBeNull();
  });

  it("goes on a signed-out startup even when sibling cleanup throws", async () => {
    const dir = await makeTempDir();
    await oldCopy(dir, ANN);
    const siblingError = Object.assign(new Error("EEXIST: collection cache locked"), {
      code: "EEXIST",
    });
    await expect(
      settleStartupAccountCaches({
        cleanupSiblingCaches: async () => {
          throw siblingError;
        },
        reconcileDirectCache: () => removeDirectCache(dir, null),
      }),
    ).rejects.toThrow("EEXIST");
    expect(await listed(dir)).toBeNull();
  });

  it("removes every file on the next login after a sign-out cleanup failed", async () => {
    const root = await makeTempDir();
    const dir = join(root, "direct-cache");
    const elsewhere = await makeTempDir();
    // A sign-out that cannot clean up: the folder is a link, so nothing is removed.
    await symlink(elsewhere, dir, process.platform === "win32" ? "junction" : "dir");
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    await removeDirectCache(dir);
    await rm(dir, { recursive: true, force: true });
    await oldCopy(dir, ANN);

    // The same account signs back in: its file goes too, because the last cleanup did not finish.
    await removeDirectCache(dir, ANN);
    expect(await listed(dir)).toBeNull();

    // Once a cleanup has finished, the signed-in account's file is kept again.
    await oldCopy(dir, ANN);
    await removeDirectCache(dir, ANN);
    expect(await listed(dir)).toEqual([fileOf(ANN)]);
  });

  it("keeps the signed-in account's file through renewals, even when one could not clean up", async () => {
    const root = await makeTempDir();
    const dir = join(root, "direct-cache");
    await oldCopy(dir, ANN);
    await oldCopy(dir, BEA);
    await removeDirectCache(dir, ANN);
    expect(await listed(dir)).toEqual([fileOf(ANN)]);

    // A renewal while the folder cannot be cleaned up.
    await rm(dir, { recursive: true, force: true });
    await symlink(await makeTempDir(), dir, process.platform === "win32" ? "junction" : "dir");
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    await removeDirectCache(dir, ANN);
    await rm(dir, { recursive: true, force: true });
    await oldCopy(dir, ANN);

    await removeDirectCache(dir, ANN);
    expect(await listed(dir)).toEqual([fileOf(ANN)]);
  });

  it("keeps the signed-in account's file at startup and removes everyone else's", async () => {
    const dir = await makeTempDir();
    await oldCopy(dir, ANN);
    await oldCopy(dir, BEA);
    await removeDirectCache(dir, ANN);
    expect(await listed(dir)).toEqual([fileOf(ANN)]);
  });

  it("never follows junctions or deletes unknown files, and leaves a linked folder alone", async () => {
    const dir = await makeTempDir();
    const externalDir = await makeTempDir();
    const preciousFile = join(externalDir, "precious.txt");
    await writeFile(preciousFile, "keep-me", "utf8");
    const annTemp = `${fileOf(ANN)}.tmp-4242-11111111-2222-4333-8444-555555555555`;
    await oldCopy(dir, ANN);
    await writeFile(join(dir, annTemp), "{}", "utf8");
    await writeFile(join(dir, "notes.txt"), "unknown-file", "utf8");
    await symlink(
      externalDir,
      join(dir, "ext-link"),
      process.platform === "win32" ? "junction" : "dir",
    );

    await removeDirectCache(dir);
    expect((await readdir(dir)).sort()).toEqual(["ext-link", "notes.txt"]);
    expect(await readFile(preciousFile, "utf8")).toBe("keep-me");

    // A cache folder that is itself a link is refused and logged; sign-out still finishes.
    const linkedRoot = join(await makeTempDir(), "direct-cache");
    await writeFile(join(externalDir, fileOf(ANN)), "{}", "utf8");
    await symlink(externalDir, linkedRoot, process.platform === "win32" ? "junction" : "dir");
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    await expect(removeDirectCache(linkedRoot)).resolves.toBeUndefined();
    expect(errorSpy).toHaveBeenCalledWith(
      "[desktop] direct cache cleanup failed:",
      expect.objectContaining({ message: "direct cache directory is not a real directory" }),
    );
    expect((await readdir(externalDir)).sort()).toEqual([fileOf(ANN), "precious.txt"]);
  });
});
