import { responseWaitMs } from "@dohc/cli/client";
import { expect, it, vi } from "vitest";
import { createCanvasShareActions, type CanvasShareBody } from "./canvasShareActions";
import { createRelayShareGrantActions, SHARED_THEN_CHANGED } from "./relayShareGrantActions";
import type { CloudCredentials } from "../workspaces/cloudCredentialStore";
import { createRelayShareJson } from "../workspaces/relayShareJson";
import { SERVER_SESSION_ENDED } from "../workspaces/relayShareResponses";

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

// A stub relay that answers each call with `reply`, as relayShareJson does:
// a 401 says to sign in again and a refusal comes in the relay's words.
// `signOutDuring` changes the session while the relay answers, after it made
// the change.
function harness(
  reply: { status: number; json: unknown },
  signOutDuring = false,
  paused: Awaited<ReturnType<Dependencies["webhooksAShareWouldPause"]>> = [],
) {
  let generation = 1;
  const relayShareJsonWithCredentials = vi.fn(
    async (_credentials: CloudCredentials, _path: string, _init?: RequestInit) => {
      if (signOutDuring) generation += 1;
      if (reply.status === 401) throw new Error(SERVER_SESSION_ENDED);
      if (reply.status >= 400) throw new Error((reply.json as { error: string }).error);
      return reply.json;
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
  } = harness({ status: 200, json: created }, false, [hook]);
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

it("passes on the browser link the relay gives a canvas shared at Edit", async () => {
  const atEdit = {
    ...created,
    access: "edit",
    browserInvitationUrl: "https://share.test/s/edit/grant-1",
  };
  const { actions, operation } = harness({ status: 200, json: atEdit });
  await expect(actions.create(operation(), { ...body, access: "edit" })).resolves.toMatchObject({
    access: "edit",
    browserInvitationUrl: "https://share.test/s/edit/grant-1",
  });
});

it("shares within the CLI's wait when sync, the webhook check and the relay take their longest", async () => {
  vi.useFakeTimers();
  try {
    const order: string[] = [];
    const {
      actions,
      relayShareJsonWithCredentials,
      pushRecorded,
      webhooksAShareWouldPause,
      operation,
    } = harness({ status: 200, json: created });
    const after = <T>(ms: number, value: T) =>
      new Promise<T>((resolve) => setTimeout(() => resolve(value), ms));
    // A push that never finishes is cut off at 10 s, a webhook read at 15 s,
    // and the relay gets the 30 s any relay call gets.
    pushRecorded.mockImplementation(() => {
      order.push("push");
      return new Promise<void>(() => {});
    });
    webhooksAShareWouldPause.mockImplementation(() => {
      order.push("webhooks");
      return after(15_000, []);
    });
    relayShareJsonWithCredentials.mockImplementation(() => {
      order.push("post");
      return after(30_000, created);
    });
    const started = Date.now();
    const sharing = actions.create(operation(), body);
    await vi.runAllTimersAsync();
    await expect(sharing).resolves.toMatchObject({ shareId: "share-1" });
    expect(order).toEqual(["push", "webhooks", "post"]);
    expect(webhooksAShareWouldPause).toHaveBeenCalledWith("ws 1", ["canvas-1"], { pushed: true });
    const took = Date.now() - started;
    expect(took).toBe(55_000);
    expect(took).toBeLessThan(responseWaitMs("shareCanvas")! - 20_000);
  } finally {
    vi.useRealTimers();
  }
});

it("says when dohc couldn't check the server's webhooks", async () => {
  const answers = [
    async () => "unknown" as const,
    async () => {
      throw new Error("offline");
    },
  ];
  for (const paused of answers) {
    const { actions, webhooksAShareWouldPause, operation } = harness({
      status: 200,
      json: created,
    });
    webhooksAShareWouldPause.mockImplementationOnce(paused);
    await expect(actions.create(operation(), body)).resolves.toMatchObject({
      webhooksUnchecked: true,
    });
  }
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

it("says to sign in again when the relay ends the session", async () => {
  // The real relay transport: a 401 for the current session ends it.
  let generation = 1;
  const relayShareJson = createRelayShareJson({
    fetch: async () =>
      new Response(JSON.stringify({ ok: false, code: "unauthorized", error: "Sign in." }), {
        status: 401,
      }),
    unauthorized: async () => {
      generation += 1;
      return true;
    },
    sessionEnded: () => false,
  });
  const sharesChanged = vi.fn();
  const actions = createCanvasShareActions<{ workspaceId: string; shareView?: unknown }>({
    remoteForWorkspace: async () => ({ credentials, credentialGeneration: 1 }),
    currentCredentialGeneration: () => generation,
    pushRecorded: async () => {},
    webhooksAShareWouldPause: async () => [],
    relayShareJsonWithCredentials:
      relayShareJson as unknown as Dependencies["relayShareJsonWithCredentials"],
    relayShareErrorCopy: () => "dohc could not update this share.",
    sharesChanged,
  });
  const operation = { workspace: { workspaceId: "ws 1" }, assertCurrent: () => {} };
  await expect(actions.create(operation, body)).rejects.toThrow(SERVER_SESSION_ENDED);
  expect(sharesChanged).not.toHaveBeenCalled();
});

it("says it may already be shared when the session changes after the relay shared it", async () => {
  const { actions, sharesChanged, operation } = harness({ status: 200, json: created }, true);
  await expect(actions.create(operation(), body)).rejects.toThrow(SHARED_THEN_CHANGED);
  expect(sharesChanged).toHaveBeenCalledWith("ws 1");
});

it("changes a grant's level on the Share dialog's route, without reaching a paused home", async () => {
  const { actions, relayShareJsonWithCredentials, remoteForWorkspace, sharesChanged, operation } =
    harness({ status: 200, json: retuned });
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
    harness({ status: 200, json: revoked });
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

it("tells Sharing a grant changed even when the session changes after the relay changed it", async () => {
  for (const [json, change] of [
    [retuned, "setLevel"],
    [revoked, "end"],
  ] as const) {
    const { actions, sharesChanged, operation } = harness({ status: 200, json }, true);
    const run =
      change === "setLevel"
        ? actions.setLevel(operation(), { ...grant, level: "edit" })
        : actions.end(operation(), grant);
    await expect(run).rejects.toThrow("Your server session changed.");
    expect(sharesChanged).toHaveBeenCalledWith("ws 1");
  }
});

it("never asks the relay from a share someone gave you", async () => {
  const {
    actions,
    relayShareJsonWithCredentials,
    pushRecorded,
    webhooksAShareWouldPause,
    operation,
  } = harness({ status: 200, json: {} });
  const view = { shareId: "share", granterUserId: "owner" };
  await expect(actions.create(operation(view), body)).rejects.toThrow("shared view");
  await expect(actions.end(operation(view), grant)).rejects.toThrow("shared view");
  expect(pushRecorded).not.toHaveBeenCalled();
  expect(webhooksAShareWouldPause).not.toHaveBeenCalled();
  expect(relayShareJsonWithCredentials).not.toHaveBeenCalled();
});

it("gives the Share dialog every field of a retuned or ended grant", async () => {
  for (const json of [retuned, revoked]) {
    const grants = createRelayShareGrantActions({
      remoteForWorkspace: async () => ({ credentials, credentialGeneration: 1 }),
      currentCredentialGeneration: () => 1,
      relayShareJsonWithCredentials: (async () =>
        json) as Dependencies["relayShareJsonWithCredentials"],
      relayShareErrorCopy: () => "dohc could not update this share.",
      sharesChanged: () => {},
      pushRecorded: async () => {},
    });
    const operation = { workspace: { workspaceId: "ws 1" }, assertCurrent: () => {} };
    const { ok: _ok, ...fields } = json;
    await expect(
      json === retuned
        ? grants.retune(operation, { ...grant, access: "edit" })
        : grants.revoke(operation, grant),
    ).resolves.toEqual(fields);
  }
});

it("brings lists of files along, asks about their webhooks, and returns the server's count of their records", async () => {
  const collections = [{ path: "Work/Leads", records: 3 }];
  const { actions, relayShareJsonWithCredentials, webhooksAShareWouldPause, operation } = harness({
    status: 200,
    json: { ...created, collections },
  });
  await expect(
    actions.create(operation(), { ...body, collections: ["Work/Leads"] }),
  ).resolves.toMatchObject({ collections });
  expect(webhooksAShareWouldPause).toHaveBeenCalledWith("ws 1", ["canvas-1"], {
    pushed: true,
    collections: ["Work/Leads"],
  });
  const [, , init] = relayShareJsonWithCredentials.mock.calls[0]!;
  expect(JSON.parse(init!.body as string)).toEqual({ ...body, collections: ["Work/Leads"] });
});

it("says so when the server is too old to share a list of files, and passes on any other refusal", async () => {
  const older = {
    error:
      "A canvas share accepts only canvasFolder, channelWireId, access, subjectName, lists, recipientUserId, recipientEmail.",
  };
  const withList = { ...body, collections: ["Work/Leads"] };
  const old = harness({ status: 400, json: older });
  await expect(old.actions.create(old.operation(), withList)).rejects.toThrow(
    "This server can't share a list whose records are files yet. Update it, or leave out Work/Leads.",
  );
  const missing = harness({ status: 400, json: { error: "No list is at Work/Leads." } });
  await expect(missing.actions.create(missing.operation(), withList)).rejects.toThrow(
    "No list is at Work/Leads.",
  );
});
