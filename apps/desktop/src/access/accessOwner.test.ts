import { expect, it, vi } from "vitest";
import { createAccessOwner, ownerAccessRoster, type ResolvedAccessObject } from "./accessOwner";
import { resolveAccessObject } from "./accessObjectResolution";
import { deferred } from "../testing/deferred";
import type { RegistryEntry } from "../workspaces/registryStore";
import type { AccessObjectRef } from "@dohc/workspace-contracts/access";
import { parseReceivedInventory, type ReceivedObservation } from "../workspaces/receivedShareStore";

const datasetId = "00000000-0000-4000-8000-000000000001",
  operationId = "00000000-0000-4000-8000-000000000002";
const path = { kind: "path" as const, path: "Notes/a.md", versionId: null };
function harness() {
  let scope = "one";
  let generation = 1;
  let signedIn = true;
  let relayUrl: string | undefined = "https://relay.test";
  const resolve = vi.fn(
    async (_workspace: string, ref: AccessObjectRef): Promise<ResolvedAccessObject> => ({
      ref,
      visibility: "visible",
    }),
  );
  const permissions = vi.fn(async () => ({
    permissions: [
      {
        kind: "data",
        principal: "recipient",
        current: true,
        metadata: {
          revision: 1,
          revisionSha256: "a".repeat(64),
          operationIds: [operationId],
          discover: true,
        },
      },
    ],
    nextCursor: null,
  }));
  const refresh = vi.fn(
    async (): Promise<import("@dohc/workspace-contracts/access").AccessRefreshResult> => ({
      status: "requested",
    }),
  );
  const received = vi.fn((): ReceivedObservation => ({
    inventory: null,
    checkedAtMs: null,
    freshness: "unknown",
  }));
  const scopePort = vi.fn(() => scope);
  const owner = createAccessOwner({
    resolve,
    permissions,
    refresh,
    account: () =>
      signedIn ? { userId: "recipient", email: "recipient@test.dev", relayUrl, generation } : null,
    roster: () => ({ listing: null, checkedAtMs: null, freshness: "unknown" }),
    received,
    scope: scopePort,
    assertCurrent: () => undefined,
    nowMs: () => 42,
  });
  return {
    removeRelay: () => {
      relayUrl = undefined;
    },
    signOut: () => {
      signedIn = false;
    },
    owner,
    permissions,
    resolve,
    refresh,
    received,
    scopePort,
    change: () => {
      scope = "two";
      generation++;
    },
  };
}
it("reads live Collection capabilities without turning them into file grants", async () => {
  const h = harness();
  const ref = { kind: "collection" as const, datasetId };
  expect(await h.owner.object("w", { ref })).toMatchObject({
    ref,
    checkedAtMs: 42,
    freshness: "fresh",
    coverage: { kind: "collection" },
    rows: [
      {
        kind: "collection",
        principal: "recipient",
        appId: null,
        operationIds: [operationId],
        compatible: true,
      },
    ],
  });
  expect(h.refresh).not.toHaveBeenCalled();
});

it("rejects a Collection answer superseded by an account switch", async () => {
  const h = harness(),
    waiting = deferred<Awaited<ReturnType<typeof h.permissions>>>();
  h.permissions.mockReturnValue(waiting.promise);
  const pending = h.owner.object("w", { ref: { kind: "collection", datasetId } });
  await vi.waitFor(() => expect(h.permissions).toHaveBeenCalledOnce());
  h.change();
  waiting.resolve({ permissions: [], nextCursor: null });
  expect(await pending).toMatchObject({ freshness: "unknown", unknownReason: "changed", rows: [] });
});
it("binds Collection cursors to the object and workspace/account scope", async () => {
  const h = harness();
  h.permissions.mockResolvedValue({ permissions: [], nextCursor: "data:recipient" } as never);
  const first = await h.owner.object("w", { ref: { kind: "collection", datasetId } });
  await h.owner.object("w", { ref: { kind: "collection", datasetId }, cursor: first.nextCursor! });
  expect(h.permissions).toHaveBeenLastCalledWith("w", datasetId, "data:recipient");
  h.change();
  expect(
    await h.owner.object("w", {
      ref: { kind: "collection", datasetId },
      cursor: first.nextCursor!,
    }),
  ).toMatchObject({ freshness: "unknown", unknownReason: "changed" });
  expect(h.permissions).toHaveBeenCalledTimes(2);
});

it("resolves mount coordinates to the source share and version, never the host's grants", async () => {
  const workspace = {
    workspaceId: "w",
    rootPath: "/w",
    shareMounts: [
      {
        shareId: "received",
        label: "friend",
        relayUrl: "https://relay.test",
        granterEmail: null,
        recipientEmail: "recipient@test.dev",
        grantedSelector: { paths: ["Notes"], versionId: "snapshot", access: "view" },
      },
    ],
  } as RegistryEntry;
  const ref = { ...path, path: "shared-with-me/friend/Notes/a.md" };
  const ports = {
    filePathForObjectId: async () => null,
    locatePath: async (path: string) => ({ path, exists: true }),
    chatKind: async () => null,
  };
  expect(await resolveAccessObject(workspace, ref, ports)).toMatchObject({
    ref: { path: "Notes/a.md", versionId: "snapshot" },
    shareId: "received",
    relayUrl: "https://relay.test",
    recipientEmail: "recipient@test.dev",
  });
  expect(
    await resolveAccessObject(workspace, { ...path, path: "shared-with-me/friend" }, ports),
  ).toMatchObject({ shareRoot: true, shareId: "received", visibility: "visible" });
  expect(
    await resolveAccessObject(workspace, { ...path, path: "Notes/.env" }, ports),
  ).toMatchObject({ visibility: "hidden" });
});

it("withholds received projection paths outside the pinned selector", async () => {
  const workspace = {
    workspaceId: "w",
    rootPath: "/w",
    shareView: {
      shareId: "received",
      relayUrl: "https://relay.test",
      recipientUserId: "recipient",
      grantedSelector: { paths: ["Notes"], versionId: null, access: "view" },
    },
  } as RegistryEntry;
  const ports = {
    filePathForObjectId: async () => null,
    locatePath: async (path: string) => ({ path, exists: true }),
    chatKind: async () => null,
  };
  expect(
    await resolveAccessObject(workspace, { ...path, path: "Private/a.md" }, ports),
  ).toMatchObject({ visibility: "hidden" });
});

it.each([undefined, null, "other@test.dev"])(
  "returns unknown for a mount account pin %s",
  async (recipientEmail) => {
    const h = harness();
    const workspace = {
      workspaceId: "w",
      rootPath: "/w",
      shareMounts: [
        {
          shareId: "received",
          label: "friend",
          relayUrl: "https://relay.test",
          granterEmail: null,
          recipientEmail,
          grantedSelector: { paths: ["Notes"], versionId: null, access: "view" },
        },
      ],
    } as RegistryEntry;
    const ports = {
      filePathForObjectId: async () => null,
      locatePath: async (path: string) => ({ path, exists: true }),
      chatKind: async () => null,
    };
    h.resolve.mockImplementation((_w, ref) => resolveAccessObject(workspace, ref, ports));
    for (const path of ["shared-with-me/friend", "shared-with-me/friend/Notes/a.md"]) {
      expect(
        await h.owner.object("w", { ref: { kind: "path", path, versionId: null } }),
      ).toMatchObject({
        freshness: "unknown",
        unknownReason: recipientEmail ? "other-account" : "unreadable",
        coverage: { complete: false },
        rows: [],
      });
    }
    expect(h.received).not.toHaveBeenCalled();
  },
);

it("answers only the pinned recipient's own share for a matching mount account", async () => {
  const h = harness();
  const inventory = parseReceivedInventory({
    received: [
      {
        shareId: "received",
        grantId: "own",
        granterUserId: "owner",
        granterEmail: null,
        selector: { paths: ["Notes"], versionId: null },
        access: "view",
        generation: 1,
        createdAtMs: 1,
        genericChatWritable: false,
      },
    ],
    removed: [],
  })!;
  h.received.mockReturnValue({ inventory, checkedAtMs: 42, freshness: "fresh" });
  h.resolve.mockResolvedValue({
    ref: path,
    visibility: "visible",
    shareId: "received",
    relayUrl: "https://relay.test",
    recipientEmail: "RECIPIENT@test.dev",
  });
  expect(await h.owner.object("w", { ref: path })).toMatchObject({
    freshness: "fresh",
    coverage: { complete: true, kind: "received-own-grant" },
    rows: [{ shareId: "received", grantId: "own", recipientUserId: "recipient" }],
  });
});

it("uses one scope capture and rejects a credential generation change during resolution", async () => {
  const h = harness(),
    waiting = deferred<ResolvedAccessObject>();
  h.resolve.mockReturnValue(waiting.promise);
  const result = h.owner.object("w", { ref: path });
  h.change();
  waiting.resolve({ ref: path, visibility: "visible" });
  expect(await result).toMatchObject({ freshness: "unknown", unknownReason: "changed" });
  expect(h.scopePort).toHaveBeenCalledOnce();
});

it("retains paused owner observations only for the owning account", () => {
  const remote = { serverUrl: "https://server.test", ownerUserId: "owner" };
  const credentials = {
    ...remote,
    userId: "owner",
    email: "owner@test",
    token: "token",
    relayUrl: "https://relay.test",
  };
  const observation = vi.fn(() => ({
    listing: { grants: [], links: [], formerGrants: [], endedGrants: [] },
    checkedAtMs: 42,
    freshness: "stale" as const,
  }));
  const workspace = { workspaceId: "w", pausedRemote: remote };
  expect(ownerAccessRoster(workspace, credentials, observation)).toEqual(observation());
  observation.mockClear();
  expect(
    ownerAccessRoster(workspace, { ...credentials, userId: "other" }, observation),
  ).toMatchObject({ freshness: "unknown", unknownReason: "other-account" });
  expect(ownerAccessRoster(workspace, null, observation)).toMatchObject({
    unknownReason: "signed-out",
  });
  expect(
    ownerAccessRoster(workspace, { ...credentials, serverUrl: "https://other.test" }, observation),
  ).toMatchObject({ unknownReason: "other-server" });
  expect(
    ownerAccessRoster(workspace, { ...credentials, relayUrl: undefined }, observation),
  ).toMatchObject({ unknownReason: "unreadable" });
  expect(observation).not.toHaveBeenCalled();
});
it("reports a different received server without reading its inventory", async () => {
  const h = harness();
  h.resolve.mockResolvedValue({
    ref: path,
    visibility: "visible",
    shareId: "received",
    relayUrl: "https://other-relay.test",
    recipientUserId: "recipient",
  });
  expect(await h.owner.object("w", { ref: path })).toMatchObject({
    unknownReason: "other-server",
    rows: [],
  });
  expect(h.received).not.toHaveBeenCalled();
});
