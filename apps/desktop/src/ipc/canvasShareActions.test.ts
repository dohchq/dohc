import { expect, it, vi } from "vitest";
import { createCanvasShareActions, type CanvasShareBody } from "./canvasShareActions";
import { SHARED_THEN_CHANGED } from "./relayShareGrantActions";
import type { CloudCredentials } from "../workspaces/cloudCredentialStore";

const credentials: CloudCredentials = {
  serverUrl: "https://account.test",
  relayUrl: "https://relay.test",
  userId: "owner",
  email: "owner@test",
  token: "secret",
};
const body: CanvasShareBody = {
  canvasFolder: "canvas-1",
  channelWireId: "room-1",
  access: "view",
  subjectName: "Shop",
  lists: [],
  recipientEmail: "sam@example.com",
};
const created = {
  ok: true,
  shareId: "share-1",
  grantId: "grant-1",
  roomShareId: "share-2",
  roomGrantId: "grant-2",
  // At View the relay gives no browser link: a canvas opens in dohc.
  access: "view",
  generation: 1,
  createdAtMs: 1,
  invitationEmail: "limit",
  invitationEmailLimit: { limit: 20, windowHours: 24, sent: 20 },
};
const retuned = {
  ok: true,
  grantId: "grant-1",
  access: "edit",
  generation: 2,
  status: "active",
  revokedAtMs: null,
  parentGrantId: null,
};
const revoked = {
  ok: true,
  grantId: "grant-1",
  access: "edit",
  generation: 3,
  status: "revoked",
  revokedAtMs: 5,
  parentGrantId: null,
  undo: { undoId: "undo-1", expiresAtMs: 9 },
};
const grant = { shareId: "share-1", grantId: "grant-1" };

type Dependencies = Parameters<typeof createCanvasShareActions>[0];

// A stub relay that answers each call with `reply`. `signOutDuring` changes the
// session while the relay answers, after it made the change.
function harness(
  reply: unknown,
  signOutDuring = false,
  paused: Awaited<ReturnType<Dependencies["webhooksAShareWouldPause"]>> = [],
) {
  let generation = 1;
  const relayShareJsonWithCredentials = vi.fn(
    async (_credentials: CloudCredentials, _path: string, _init?: RequestInit) => {
      if (signOutDuring) generation += 1;
      return reply;
    },
  );
  const remoteForWorkspace = vi.fn(async (_workspace: unknown, _options?: unknown) => ({
    credentials,
    credentialGeneration: 1,
  }));
  const pushRecorded = vi.fn(async (_workspaceId: string) => {});
  const webhooksAShareWouldPause = vi.fn(
    async (
      _workspaceId: string,
      _paths: readonly string[],
      _options: { pushed: true; collections?: readonly string[] },
    ) => paused,
  );
  const sharesChanged = vi.fn();
  const actions = createCanvasShareActions<{ workspaceId: string; shareView?: unknown }>({
    remoteForWorkspace,
    currentCredentialGeneration: () => generation,
    pushRecorded,
    webhooksAShareWouldPause,
    relayShareJsonWithCredentials:
      relayShareJsonWithCredentials as Dependencies["relayShareJsonWithCredentials"],
    relayShareErrorCopy: () => "dohc could not update this share.",
    sharesChanged,
  });
  const operation = (shareView?: unknown) => ({
    workspace: { workspaceId: "ws 1", shareView },
    assertCurrent: () => {},
  });
  return {
    actions,
    relayShareJsonWithCredentials,
    remoteForWorkspace,
    pushRecorded,
    webhooksAShareWouldPause,
    sharesChanged,
    operation,
  };
}

it("checks webhooks and sends what sync recorded, then shares the canvas through the Share dialog's create", async () => {
  const hook = { webhookId: "hook-1", name: "Orders", collectionPath: "canvas-1/orders" };
  const {
    actions,
    relayShareJsonWithCredentials,
    pushRecorded,
    webhooksAShareWouldPause,
    sharesChanged,
    operation,
  } = harness(created, false, [hook]);
  await expect(actions.create(operation(), body)).resolves.toEqual({
    shareId: "share-1",
    grantId: "grant-1",
    access: "view",
    shareCode: "dohc-share:share-1:https://relay.test",
    invitationEmail: "limit",
    invitationEmailLimit: { limit: 20, windowHours: 24, sent: 20 },
    pausedWebhooks: [{ name: "Orders", collectionPath: "canvas-1/orders" }],
  });
  // Once shared, the relay has paused them, so the check comes first.
  expect(webhooksAShareWouldPause).toHaveBeenCalledWith("ws 1", ["canvas-1"], { pushed: true });
  expect(pushRecorded).toHaveBeenCalledOnce();
  const post = relayShareJsonWithCredentials.mock.invocationCallOrder[0]!;
  expect(webhooksAShareWouldPause.mock.invocationCallOrder[0]).toBeLessThan(post);
  // The relay shares a Room only once it has the Room's channel.
  expect(pushRecorded).toHaveBeenCalledWith("ws 1");
  expect(pushRecorded.mock.invocationCallOrder[0]).toBeLessThan(post);
  const [, path, init] = relayShareJsonWithCredentials.mock.calls[0]!;
  expect(path).toBe("/sync/ws%201/canvas-shares");
  expect(JSON.parse(init!.body as string)).toEqual(body);
  expect(sharesChanged).toHaveBeenCalledWith("ws 1");
});

it("says it may already be shared when the session changes after the relay shared it", async () => {
  const { actions, sharesChanged, operation } = harness(created, true);
  await expect(actions.create(operation(), body)).rejects.toThrow(SHARED_THEN_CHANGED);
  expect(sharesChanged).toHaveBeenCalledWith("ws 1");
});

it("changes a grant's level on the Share dialog's route, without reaching a paused home", async () => {
  const { actions, relayShareJsonWithCredentials, remoteForWorkspace, sharesChanged, operation } =
    harness(retuned);
  await expect(actions.setLevel(operation(), { ...grant, level: "edit" })).resolves.toEqual({
    grantId: "grant-1",
    access: "edit",
    status: "active",
  });
  const [, path, init] = relayShareJsonWithCredentials.mock.calls[0]!;
  expect(path).toBe("/sync/shares/share-1/grants/grant-1/retune");
  expect(JSON.parse(init!.body as string)).toEqual({ workspaceId: "ws 1", access: "edit" });
  expect(remoteForWorkspace.mock.calls[0]![1]).toBeUndefined();
  expect(sharesChanged).toHaveBeenCalledWith("ws 1");
});

it("ends a grant on the Share dialog's route, even while the home's sync is paused", async () => {
  const { actions, relayShareJsonWithCredentials, remoteForWorkspace, sharesChanged, operation } =
    harness(revoked);
  await expect(actions.end(operation(), grant)).resolves.toEqual({
    grantId: "grant-1",
    access: "edit",
    status: "revoked",
  });
  const [, path, init] = relayShareJsonWithCredentials.mock.calls[0]!;
  expect(path).toBe("/sync/shares/share-1/grants/grant-1/revoke");
  expect(JSON.parse(init!.body as string)).toEqual({ workspaceId: "ws 1" });
  expect(remoteForWorkspace.mock.calls[0]![1]).toEqual({ allowPaused: true });
  expect(sharesChanged).toHaveBeenCalledWith("ws 1");
});

it("never asks the relay from a share someone gave you", async () => {
  const {
    actions,
    relayShareJsonWithCredentials,
    pushRecorded,
    webhooksAShareWouldPause,
    operation,
  } = harness({});
  const view = { shareId: "share", granterUserId: "owner" };
  await expect(actions.create(operation(view), body)).rejects.toThrow("shared view");
  await expect(actions.end(operation(view), grant)).rejects.toThrow("shared view");
  expect(pushRecorded).not.toHaveBeenCalled();
  expect(webhooksAShareWouldPause).not.toHaveBeenCalled();
  expect(relayShareJsonWithCredentials).not.toHaveBeenCalled();
});
