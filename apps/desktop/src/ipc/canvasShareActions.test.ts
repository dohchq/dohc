import { expect, it, vi } from "vitest";
import { createCanvasShareActions, type CanvasShareBody } from "./canvasShareActions";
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

type Dependencies = Parameters<typeof createCanvasShareActions>[0];

// A stub relay: each call answers with the next reply.
function harness(reply: { status: number; json: unknown }) {
  const relayResponse = vi.fn(
    async (_credentials: CloudCredentials, _path: string, _init: RequestInit) =>
      new Response(JSON.stringify(reply.json), { status: reply.status }),
  );
  // The Share dialog's relay call, which answers its own refusals in dohc's words.
  const relayShareJsonWithCredentials = vi.fn(
    async (_credentials: CloudCredentials, _path: string, _init?: RequestInit) => {
      if (reply.status >= 400) throw new Error("That share is no longer available.");
      return reply.json;
    },
  );
  const sharesChanged = vi.fn();
  const actions = createCanvasShareActions<{ workspaceId: string; shareView?: unknown }>({
    remoteForWorkspace: async () => ({ credentials, credentialGeneration: 1 }),
    currentCredentialGeneration: () => 1,
    relayResponse,
    relayShareJsonWithCredentials:
      relayShareJsonWithCredentials as Dependencies["relayShareJsonWithCredentials"],
    relayShareErrorCopy: () => "dohc could not update this share.",
    sharesChanged,
  });
  const operation = (shareView?: unknown) => ({
    workspace: { workspaceId: "ws 1", shareView },
    assertCurrent: () => {},
  });
  return { actions, relayResponse, relayShareJsonWithCredentials, sharesChanged, operation };
}

it("posts the canvas share as the desktop built it and returns the share", async () => {
  const { actions, relayResponse, sharesChanged, operation } = harness({
    status: 200,
    json: {
      ok: true,
      shareId: "share-1",
      grantId: "grant-1",
      roomShareId: "share-2",
      roomGrantId: "grant-2",
      access: "view",
      browserInvitationUrl: "https://share.test/s/view/grant-1",
      generation: 1,
      createdAtMs: 1,
    },
  });
  await expect(actions.create(operation(), body)).resolves.toEqual({
    shareId: "share-1",
    grantId: "grant-1",
    access: "view",
    browserInvitationUrl: "https://share.test/s/view/grant-1",
  });
  const [, path, init] = relayResponse.mock.calls[0]!;
  expect(path).toBe("/sync/ws%201/canvas-shares");
  expect(JSON.parse(init.body as string)).toEqual(body);
  expect(sharesChanged).toHaveBeenCalledWith("ws 1");
});

it("returns a relay refusal in the relay's own words", async () => {
  const error = "Only lists you own in this home can come with a canvas.";
  const { actions, sharesChanged, operation } = harness({
    status: 404,
    json: { ok: false, code: "not_found", error },
  });
  await expect(actions.create(operation(), body)).rejects.toThrow(error);
  expect(sharesChanged).not.toHaveBeenCalled();
});

it("changes a grant's level on the Share dialog's route", async () => {
  const { actions, relayShareJsonWithCredentials, sharesChanged, operation } = harness({
    status: 200,
    json: {
      ok: true,
      grantId: "grant-1",
      access: "edit",
      generation: 2,
      status: "active",
      revokedAtMs: null,
      parentGrantId: null,
    },
  });
  await expect(
    actions.setLevel(operation(), { shareId: "share-1", grantId: "grant-1", level: "edit" }),
  ).resolves.toEqual({ grantId: "grant-1", access: "edit", status: "active" });
  const [, path, init] = relayShareJsonWithCredentials.mock.calls[0]!;
  expect(path).toBe("/sync/shares/share-1/grants/grant-1/retune");
  expect(JSON.parse(init!.body as string)).toEqual({ workspaceId: "ws 1", access: "edit" });
  expect(sharesChanged).toHaveBeenCalledWith("ws 1");
});

it("never asks the relay from a share someone gave you", async () => {
  const { actions, relayResponse, relayShareJsonWithCredentials, operation } = harness({
    status: 200,
    json: {},
  });
  const view = { shareId: "share", granterUserId: "owner" };
  await expect(actions.create(operation(view), body)).rejects.toThrow("shared view");
  await expect(actions.end(operation(view), { shareId: "s", grantId: "g" })).rejects.toThrow(
    "shared view",
  );
  expect(relayResponse).not.toHaveBeenCalled();
  expect(relayShareJsonWithCredentials).not.toHaveBeenCalled();
});
