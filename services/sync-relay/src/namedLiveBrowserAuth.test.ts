import { describe, expect, it, vi } from "vitest";
import type { ResolveActor } from "@dohc/workspace-auth/session";
import { createNamedLiveBrowserResolver } from "./namedLiveBrowserAuth";
import type { SyncRelayShareGrantRow, SyncRelayShareRow } from "./storage";

const scope = { workspaceId: "workspace", shareId: "share", grantId: "alice-edit" };
const share: SyncRelayShareRow = {
  shareId: scope.shareId,
  workspaceId: scope.workspaceId,
  granterUserId: "owner",
  selectorJson: JSON.stringify({ paths: ["docs"], versionId: null }),
  createdAtMs: 1,
};
const grant: SyncRelayShareGrantRow = {
  grantId: scope.grantId,
  shareId: scope.shareId,
  principalKind: "user",
  principalUserId: "alice",
  principalEmail: null,
  access: "edit",
  generation: 1,
  status: "active",
  createdAtMs: 1,
  revokedAtMs: null,
  parentGrantId: null,
};

function fixture(
  resolveActor: ResolveActor = async (_request, workspaceId) => ({ userId: "alice", workspaceId }),
) {
  const currentGrant = { ...grant };
  const storage = {
    getShare: (id: string) => (id === share.shareId ? share : null),
    getShareGrant: vi.fn((id: string) => (id === currentGrant.grantId ? currentGrant : null)),
    workspaces: { isOwnedBy: () => true },
    findChannelCreateKind: () => null,
    canvasListFolders: () => [],
  };
  return {
    currentGrant,
    storage,
    resolve: createNamedLiveBrowserResolver({ storage, resolveActor }),
  };
}

function request() {
  return new Request("https://share.example.test/api/live/ticket?grantId=bob-edit", {
    method: "POST",
    headers: {
      cookie: "session=alice",
      authorization: "Bearer bob",
      "x-user-id": "bob",
      "content-type": "application/json",
    },
    body: JSON.stringify({ objectId: "doc", userId: "bob", grantId: "bob-edit" }),
  });
}

describe("named live browser authentication", () => {
  it("binds the validated cookie account to the exact trusted grant without consuming the browser body", async () => {
    const resolveActor = vi.fn<ResolveActor>(async (incoming, workspaceId) => {
      expect([...incoming.headers]).toEqual([["cookie", "session=alice"]]);
      return { userId: "alice", workspaceId };
    });
    const { resolve, storage } = fixture(resolveActor);
    const incoming = request();
    expect(await resolve(incoming, scope)).toEqual({ kind: "named", userId: "alice", ...scope });
    expect(incoming.bodyUsed).toBe(false);
    expect(storage.getShareGrant).toHaveBeenCalledWith(scope.grantId);
  });

  it("reads grant standing after the asynchronous session lookup", async () => {
    const state = fixture(async (_request, workspaceId) => {
      state.currentGrant.status = "revoked";
      return { userId: "alice", workspaceId };
    });
    expect(await state.resolve(request(), scope)).toBeNull();
  });

  it.each(["comment"])("refuses %s grants", async (access) => {
    const state = fixture();
    state.currentGrant.access = access;
    expect(await state.resolve(request(), scope)).toBeNull();
  });

  it("refuses a link Edit grant", async () => {
    const state = fixture();
    state.currentGrant.principalKind = "link";
    state.currentGrant.principalUserId = null;
    expect(await state.resolve(request(), scope)).toBeNull();
  });
});
