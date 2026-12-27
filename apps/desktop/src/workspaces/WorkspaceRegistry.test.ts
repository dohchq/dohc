import { mkdir, symlink } from "node:fs/promises";
import { join } from "node:path";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { canonicalWorkspaceRoot, FOLDER_CHANGED } from "./createWorkspaceFolder";
import { type RegistryEntry } from "./registryStore";
import { readSyncHistory, recordNeverSynced } from "./syncHistory";
import { createTestScratch } from "./testTemp";
import {
  findWorkspace,
  registerWorkspace,
  setWorkspaceRemote,
  setWorkspaceShareView,
} from "./WorkspaceRegistry";

const userData = vi.hoisted(() => ({ path: "" }));
vi.mock("electron", () => ({ app: { isPackaged: false, getPath: () => userData.path } }));

const selector = { paths: ["Trip"], versionId: null, access: "view" as const };
const remote = { serverUrl: "https://server.dohc.test", ownerUserId: "u-me" };
const shareView = {
  shareId: "s-view",
  granterEmail: null,
  genericChatWritable: false,
  grantedSelector: selector,
};

beforeAll(async () => {
  userData.path = await createTestScratch("dohc-registry-");
});

let next = 0;
async function neverSyncedWorkspace() {
  const rootPath = canonicalWorkspaceRoot(await createTestScratch("dohc-registry-workspace-"));
  await mkdir(join(rootPath, ".dohc"));
  await recordNeverSynced(rootPath, { installId: "install-here", label: "This Mac" });
  const workspaceId = `w-${next++}`;
  registerWorkspace({ workspaceId, rootPath, kind: "personal", mode: "local-first" });
  return { workspaceId, rootPath };
}

describe("the registry and the folder's sync record", () => {
  it("records a sync or opened share in the folder along with the registry", async () => {
    const synced = await neverSyncedWorkspace();
    await setWorkspaceRemote(synced.workspaceId, remote);
    expect(findWorkspace(synced.workspaceId)?.remote).toEqual(remote);
    expect(await readSyncHistory(synced.rootPath)).toBe("synced");

    const opened = await neverSyncedWorkspace();
    await setWorkspaceShareView(opened.workspaceId, shareView);
    expect(findWorkspace(opened.workspaceId)?.shareView).toEqual(shareView);
    expect(await readSyncHistory(opened.rootPath)).toBe("synced");
  });
});

describe("a folder reached through a link", () => {
  it("is saved only under its real path, once", async () => {
    const real = await createTestScratch("dohc-registry-real-");
    const link = join(await createTestScratch("dohc-registry-links-"), "linked");
    await symlink(real, link, process.platform === "win32" ? "junction" : "dir");
    const entry = (workspaceId: string, rootPath: string): RegistryEntry => ({
      workspaceId,
      rootPath,
      kind: "personal",
      mode: "local-first",
    });

    expect(() => registerWorkspace(entry("w-linked", link))).toThrow(FOLDER_CHANGED);
    expect(findWorkspace("w-linked")).toBeNull();

    registerWorkspace(entry("w-real", canonicalWorkspaceRoot(real)));
    expect(findWorkspace("w-real")?.rootPath).toBe(canonicalWorkspaceRoot(link));
    expect(() => registerWorkspace(entry("w-again", canonicalWorkspaceRoot(link)))).toThrow(
      "Folder is already attached",
    );
    expect(findWorkspace("w-again")).toBeNull();
  });
});
