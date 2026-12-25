import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { createRegistryStore } from "./registryStore";
import { createTestScratch } from "./testTemp";
import { caseFoldDisk } from "../testing/caseFoldDisk";
import { folderIdentitySync } from "./workspaceRootIdentity";
import { pendingJoinFor } from "./cloudSyncedHomes";
import { workspaceSummaryFor } from "./workspaceSummaryProjection";

let store: ReturnType<typeof createRegistryStore>;
let registryPath: string;

const personal = {
  workspaceId: "ws-1",
  rootPath: "/home/sam/dohc/personal",
  kind: "personal" as const,
  mode: "local-first" as const,
};

beforeEach(async () => {
  const dir = await createTestScratch("dohc-registry-");
  registryPath = join(dir, "workspaces.json");
  store = createRegistryStore(registryPath);
});

it("persists an unfinished join across restarts without exposing recovery details in the workspace list", () => {
  const recovery = {
    sessionKey: "https://account.test#https://relay.test#owner",
    folder: "1:2",
    identity: { replicationEpoch: "epoch", streamIdentity: "stream" },
  };
  store.register({
    ...personal,
    joinedCopy: true,
    joinBootstrapPending: true,
    joinRecovery: recovery,
  });
  const restarted = createRegistryStore(registryPath);
  const unfinished = restarted.find(personal.workspaceId)!;
  expect(pendingJoinFor(unfinished, recovery.sessionKey)).toEqual(recovery);
  expect(
    pendingJoinFor(unfinished, "https://account.test#https://elsewhere.test#owner"),
  ).toBeUndefined();
  expect(
    pendingJoinFor(unfinished, "https://account.test#https://relay.test#other"),
  ).toBeUndefined();
  expect(workspaceSummaryFor(unfinished)).toEqual({ ...personal, joinBootstrapPending: true });
  restarted.completeJoinBootstrap(personal.workspaceId);
  const complete = createRegistryStore(registryPath).find(personal.workspaceId)!;
  expect(complete.joinedCopy).toBe(true);
  expect(complete).not.toHaveProperty("joinBootstrapPending");
  expect(complete).not.toHaveProperty("joinRecovery");
  expect(workspaceSummaryFor(complete)).toEqual(personal);
});

describe("registry store", () => {
  it("rejects a second root carrying an already-registered workspace identity", () => {
    store.register(personal);
    expect(() => store.register({ ...personal, rootPath: "/home/sam/dohc/personal-copy" })).toThrow(
      /identity .* already attached|already attached .* identity/i,
    );
  });

  describe("on a Linux folder that ignores capitals", () => {
    const disk = caseFoldDisk(
      {
        "/home/sam/fold/Notes/a.md": "file",
        "/home/sam/fold/Copy/a.md": "file",
        "/srv/Notes/a.md": "file",
        "/srv/notes/a.md": "file",
      },
      { foldsCase: (folder) => folder.startsWith("/home/sam/fold") },
    );
    const linuxStore = () =>
      createRegistryStore(registryPath, {
        folderIdentity: (rootPath) => folderIdentitySync(rootPath, disk.stat),
      });
    const entry = (workspaceId: string, rootPath: string) => ({
      ...personal,
      workspaceId,
      rootPath,
    });

    it("refuses the same folder under other capitals, even under another workspace id", () => {
      const linux = linuxStore();
      linux.register(entry("ws-1", "/home/sam/fold/Notes"));
      expect(() => linux.register(entry("ws-2", "/home/sam/fold/notes"))).toThrow(
        "Folder is already attached: /home/sam/fold/Notes",
      );
      expect(() => linux.register(entry("ws-1", "/home/sam/fold/NOTES"))).toThrow(
        "Folder is already attached: /home/sam/fold/Notes",
      );
      expect(linux.list().map((w) => w.workspaceId)).toEqual(["ws-1"]);
    });
  });

  it("refuses to wipe a future-version registry", async () => {
    await writeFile(registryPath, JSON.stringify({ version: 2, workspaces: [personal] }));
    const future = createRegistryStore(registryPath);
    expect(() => future.list()).toThrow(/newer than supported|refusing to overwrite/i);
  });

  it("refuses to overwrite a corrupt registry instead of collapsing it to empty", async () => {
    await writeFile(registryPath, "{ this is not json");
    const corrupt = createRegistryStore(registryPath);
    expect(() => corrupt.list()).toThrow(/corrupt|refusing to overwrite/i);
  });
});
