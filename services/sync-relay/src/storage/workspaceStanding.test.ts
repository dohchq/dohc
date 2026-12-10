import {
  MEMBER_ACTION_ROLES,
  memberMay,
  type MemberAction,
  type WorkspaceRole,
} from "@dohc/security-contract/workspace-members";
import { afterEach, describe, expect, it } from "vitest";
import { closeTestStorages, testStorage } from "../testing";
import { fenceAccount, initializeAccountDeletion, workspaceIsDeleted } from "./accountDeletion";
import type { StorageContext } from "./context";
import {
  STANDING_ACTIONS,
  memberShare,
  standingFor,
  workspaceStanding,
  type StandingAction,
} from "./workspaceStanding";

afterEach(async () => {
  await closeTestStorages();
});

// ana owns "trip"; ben is a Member at the default level and cy an Admin.
async function trip() {
  const storage = (await testStorage()) as StorageContext;
  storage.workspaces.claim({ workspaceId: "trip", ownerUserId: "ana", createdAtMs: 1 });
  for (const name of ["ben", "cy"]) {
    expect(
      storage.inviteWorkspaceMember({
        workspaceId: "trip",
        actorUserId: "ana",
        workspaceName: "Lisbon",
        email: `${name}@dohc.test`,
        recipientUserId: name,
        newMemberId: () => `member-${name}`,
        newGrantId: () => `grant-${name}`,
        newShareId: () => "share-trip",
        nowMs: 1,
      }),
    ).toMatchObject({ ok: true });
  }
  expect(
    storage.setWorkspaceMemberRole({
      workspaceId: "trip",
      actorUserId: "ana",
      memberId: "member-cy",
      role: "admin",
    }),
  ).toEqual({ ok: true });
  return storage;
}

describe("workspaceStanding", () => {
  it("names the Owner, an Admin and a Member, and nobody else", async () => {
    const storage = await trip();
    expect(workspaceStanding(storage, "trip", "ana")).toEqual({
      role: "owner",
      memberId: "owner",
      grantId: null,
    });
    expect(workspaceStanding(storage, "trip", "cy")).toEqual({
      role: "admin",
      memberId: "member-cy",
      grantId: "grant-cy",
    });
    expect(workspaceStanding(storage, "trip", "ben")).toEqual({
      role: "member",
      memberId: "member-ben",
      grantId: "grant-ben",
    });
    expect(workspaceStanding(storage, "trip", "dee")).toBeNull();
    expect(workspaceStanding(storage, "elsewhere", "ana")).toBeNull();
  });

  it("ends with the entry, and with a grant that is not current at the role's access", async () => {
    const storage = await trip();
    storage.db
      .prepare("UPDATE sync_relay_share_grants SET access = 'comment' WHERE grant_id = 'grant-cy'")
      .run();
    expect(workspaceStanding(storage, "trip", "cy")).toBeNull();
    storage.db
      .prepare(
        "UPDATE sync_relay_share_grants SET status = 'revoked', revoked_at_ms = 2 WHERE grant_id = 'grant-ben'",
      )
      .run();
    expect(workspaceStanding(storage, "trip", "ben")).toBeNull();

    const removed = await trip();
    expect(
      removed.removeWorkspaceMember({
        workspaceId: "trip",
        actorUserId: "ana",
        memberId: "member-ben",
        nowMs: 2,
      }),
    ).toEqual({ ok: true });
    expect(workspaceStanding(removed, "trip", "ben")).toBeNull();
  });

  it("gives a fenced account no standing, and nobody any in a deleted workspace", async () => {
    const storage = await trip();
    initializeAccountDeletion(storage, "standing-key");
    fenceAccount(storage, "standing-key", "ben", "ben@dohc.test");
    expect(workspaceStanding(storage, "trip", "ben")).toBeNull();
    expect(workspaceStanding(storage, "trip", "cy")).not.toBeNull();

    // Deleting the owner's account deletes the workspace in the same
    // transaction, so a Member's reach ends with it, through every door.
    fenceAccount(storage, "standing-key", "ana", "ana@dohc.test");
    expect(workspaceIsDeleted(storage, "trip")).toBe(true);
    for (const userId of ["ana", "cy"]) {
      expect(workspaceStanding(storage, "trip", userId)).toBeNull();
      expect(memberShare(storage, "trip", userId, "read")).toBeNull();
      expect(memberShare(storage, "trip", userId, "live-edit")).toBeNull();
    }
  });
});

describe("standingFor", () => {
  const actions = Object.keys(STANDING_ACTIONS) as StandingAction[];
  const people: Array<[string, WorkspaceRole]> = [
    ["ana", "owner"],
    ["cy", "admin"],
    ["ben", "member"],
  ];

  it("answers the Members actions exactly as the client contract does", async () => {
    const storage = await trip();
    for (const action of Object.keys(MEMBER_ACTION_ROLES) as MemberAction[])
      for (const [userId, role] of people)
        expect(standingFor(storage, "trip", userId, action).ok, `${role} ${action}`).toBe(
          memberMay(role, action),
        );
  });

  it("lets only the Owner and Admins manage rules, Groups and member apps", async () => {
    const storage = await trip();
    for (const action of ["folderRules", "groups", "memberApps"] as const) {
      expect(standingFor(storage, "trip", "ana", action)).toMatchObject({ ok: true });
      expect(standingFor(storage, "trip", "cy", action)).toMatchObject({ ok: true });
      expect(standingFor(storage, "trip", "ben", action)).toEqual({
        ok: false,
        reason: "forbidden",
      });
    }
  });

  it("refuses not-found to anyone without standing, before asking about the role", async () => {
    const storage = await trip();
    for (const action of actions)
      expect(standingFor(storage, "trip", "dee", action)).toEqual({
        ok: false,
        reason: "not-found",
      });
  });
});

describe("memberShare", () => {
  it("is a Member's or Admin's authorized reach, and nothing for the Owner", async () => {
    const storage = await trip();
    expect(memberShare(storage, "trip", "ana", "read")).toBeNull();
    expect(memberShare(storage, "trip", "ben", "read")).toMatchObject({
      grantId: "grant-ben",
      shareId: "share-trip",
      ownerUserId: "ana",
      selector: { kind: "workspace", role: "member" },
    });
    // A Member at Comment cannot edit live; an Admin, at Edit, can.
    expect(memberShare(storage, "trip", "ben", "live-edit")).toBeNull();
    expect(memberShare(storage, "trip", "cy", "live-edit")).toMatchObject({
      grantId: "grant-cy",
      selector: { kind: "workspace", role: "admin" },
    });
    expect(memberShare(storage, "trip", "dee", "read")).toBeNull();
  });
});
