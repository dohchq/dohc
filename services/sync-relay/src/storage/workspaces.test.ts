import { afterEach, describe, expect, it } from "vitest";
import { closeTestStorages, testStorage } from "../testing";
import { fenceAccount, initializeAccountDeletion } from "./accountDeletion";
import type { StorageContext } from "./context";
import { createWorkspaces } from "./workspaces";

afterEach(closeTestStorages);

async function trip() {
  const storage = (await testStorage()) as StorageContext;
  initializeAccountDeletion(storage, "workspaces-key");
  expect(
    storage.workspaces.claim({ workspaceId: "trip", ownerUserId: "ana", createdAtMs: 1 }),
  ).toBe("created");
  return storage;
}

describe("workspaces", () => {
  it("names the owner to the owner and nobody else, and no owner for an absent workspace", async () => {
    const { workspaces } = await trip();
    expect(workspaces.owner("trip")).toBe("ana");
    expect(workspaces.isOwnedBy("trip", "ana")).toBe(true);
    expect(workspaces.isOwnedBy("trip", "ben")).toBe(false);
    expect(workspaces.owner("absent")).toBeNull();
    expect(workspaces.isOwnedBy("absent", "ana")).toBe(false);
  });

  it("lets the owner claim again and refuses anyone else", async () => {
    const { workspaces } = await trip();
    expect(workspaces.claim({ workspaceId: "trip", ownerUserId: "ana", createdAtMs: 2 })).toBe(
      "owned",
    );
    expect(workspaces.claim({ workspaceId: "trip", ownerUserId: "ben", createdAtMs: 2 })).toBe(
      "not-owner",
    );
    expect(workspaces.owner("trip")).toBe("ana");
  });

  it("gives an account being deleted no workspace, old or new", async () => {
    const storage = await trip();
    fenceAccount(storage, "workspaces-key", "ana", "ana@dohc.test");
    const { workspaces } = storage;
    expect(workspaces.owner("trip")).toBeNull();
    expect(workspaces.isOwnedBy("trip", "ana")).toBe(false);
    expect(workspaces.claim({ workspaceId: "trip", ownerUserId: "ana", createdAtMs: 2 })).toBe(
      "not-owner",
    );
    expect(workspaces.claim({ workspaceId: "new", ownerUserId: "ana", createdAtMs: 2 })).toBe(
      "not-owner",
    );
    expect(workspaces.owner("new")).toBeNull();
  });

  it("never lets anyone claim a deleted workspace's id", async () => {
    const storage = await trip();
    fenceAccount(storage, "workspaces-key", "ana", "ana@dohc.test");
    storage.db.prepare("DELETE FROM sync_relay_workspaces WHERE workspace_id = ?").run("trip");
    expect(
      storage.workspaces.claim({ workspaceId: "trip", ownerUserId: "ben", createdAtMs: 2 }),
    ).toBe("not-owner");
    expect(storage.workspaces.owner("trip")).toBeNull();
  });

  it("answers no owner when either fence alone holds", async () => {
    const storage = await trip();
    for (const fence of [
      { account: (userId: string) => userId === "ana", workspace: () => false },
      { account: () => false, workspace: (workspaceId: string) => workspaceId === "trip" },
    ]) {
      const workspaces = createWorkspaces(storage, fence);
      expect(workspaces.owner("trip")).toBeNull();
      expect(workspaces.isOwnedBy("trip", "ana")).toBe(false);
      expect(workspaces.claim({ workspaceId: "trip", ownerUserId: "ana", createdAtMs: 2 })).toBe(
        "not-owner",
      );
    }
  });
});
