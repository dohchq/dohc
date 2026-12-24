import { createHash } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import {
  closeTestStorages,
  createShare,
  jsonBody,
  request,
  testHandler,
  testStorage,
  type HandlerOverrides,
} from "../../../../services/sync-relay/src/testing";
import { readIncomingWebhooks } from "../workspaces/incomingWebhooksRelay";
import { createRelayShareResponses } from "../workspaces/relayShareResponses";
import {
  webhookListingOf,
  webhooksAShareReaches,
  webhooksAShareWouldPause,
} from "./incomingWebhookShareReach";

const CANVAS = "canvas-11111111-2222-4333-8444-555555555555";
const hook = (name: string, collectionPath: string) => ({ name, collectionPath, paused: false });

describe("which incoming webhooks a new share pauses", () => {
  it("pauses the webhook on a list of files the canvas includes, and on no list inside its folder", () => {
    const hooks = [
      hook("Leads", "Work/Leads"),
      hook("Old leads", "Work/Leads/Old"),
      hook("Inside", `${CANVAS}/Notes`),
    ];
    const paused = (...collections: string[]) =>
      webhooksAShareReaches(hooks, [CANVAS], [`${CANVAS}/Notes`], collections).map((w) => w.name);
    expect(paused()).toEqual([]);
    expect(paused("Work/Leads")).toEqual(["Leads"]);
    expect(paused("work/leads", `${CANVAS}/Notes`)).toEqual(["Leads", "Inside"]);
    expect(paused("Work")).toEqual([]);
  });
});

afterEach(async () => {
  await closeTestStorages();
});

const ownerSession: NonNullable<HandlerOverrides["resolvePhoneCapableAccountSession"]> = async (
  req,
) => {
  const userId = /^Bearer user:([^ ]+)$/u.exec(req.headers.get("authorization") ?? "")?.[1];
  if (!userId) throw new Error("no session");
  return {
    userId,
    sessionId: `desktop:${userId}`,
    expiresAtMs: Number.MAX_SAFE_INTEGER,
    clientKind: "desktop",
  };
};

// A real relay holding `files` on main, with an incoming webhook on each list in
// `hooks`.
async function relayHome(input: { files: string[]; hooks: string[]; automationServer?: boolean }) {
  const storage = await testStorage();
  storage.workspaces.claim({ workspaceId: "ws-1", ownerUserId: "owner", createdAtMs: 1 });
  const handler = testHandler(storage, {
    nowMs: () => 1_760_000_000_000,
    relayPublicOrigin: "https://sync.example.com",
    resolvePhoneCapableAccountSession: ownerSession,
    ...(input.automationServer === false ? {} : { automationServer: { label: "dohc server" } }),
  });
  let seq = 0;
  const append = (payload: Record<string, unknown>) => {
    const originSeq = seq++;
    storage.appendLogBatch({
      workspaceId: "ws-1",
      originId: "owner-origin",
      ops: [
        {
          originSeq,
          opKind: "moment.append",
          payloadJson: JSON.stringify({
            versionId: "main",
            momentId: `mom_${originSeq}`,
            recordedAtMs: 1_000 + originSeq,
            ...payload,
          }),
          recordedAtMs: 1_000 + originSeq,
        },
      ],
    });
  };
  const write = (path: string) => {
    const bytes = new TextEncoder().encode(path.endsWith(".yaml") ? "id: col_x\nname: X\n" : "{}");
    const sha = createHash("sha256").update(bytes).digest("hex");
    storage.putBlob({ workspaceId: "ws-1", sha256: sha, content: bytes, createdAtMs: 1_000 });
    append({
      objectId: `obj_${seq}`,
      operation: "write",
      path,
      payloadAfterPath: path,
      payloadAfterBlobSha256: sha,
      payloadAfterContentKind: "text",
      payloadAfterByteLength: bytes.byteLength,
    });
  };
  for (const path of [`${CANVAS}/canvas.dohc.json`, ...input.files]) write(path);
  for (const collectionPath of input.hooks) {
    const created = await handler(
      request("owner", "/sync/ws-1/webhooks", {
        ...jsonBody({ name: collectionPath, collectionPath }),
        method: "POST",
      }),
    );
    expect(created.status, await created.clone().text()).toBe(201);
  }
  // The desktop reads the owner's webhooks from this relay as it does from any server.
  const relay = createRelayShareResponses({
    fetch: async (url, init) => handler(new Request(url, init)),
    unauthorized: async () => false,
    sessionEnded: () => false,
  });
  const list = async () =>
    webhookListingOf(
      await readIncomingWebhooks(
        {
          workspaceId: "ws-1",
          credentials: {
            serverUrl: "https://sync.example.com",
            relayUrl: "https://sync.example.com",
            userId: "owner",
            token: "user:owner",
          },
          credentialGeneration: 0,
          serverOrigin: "https://sync.example.com",
        },
        { relay, currentGeneration: () => 0, timeoutMs: 5_000 },
      ),
    );
  return {
    // The desktop's preview.
    preview: async (paths: string[]) => {
      const paused = await webhooksAShareWouldPause(paths, { pushRecorded: async () => {}, list });
      return paused === "unknown" ? paused : paused.map((webhook) => webhook.name);
    },
    // What the relay pauses once the share exists.
    share: async (paths: string[]) => {
      await createShare(handler, "owner", "ws-1", {
        recipientUserId: "recipient",
        paths,
        access: "edit",
      });
      return storage.incomingWebhooks
        .list("ws-1")
        .filter((webhook) => webhook.paused)
        .map((webhook) => webhook.name);
    },
  };
}

// The preview must name exactly the webhooks the relay pauses.
async function expectRelayAgrees(
  home: Parameters<typeof relayHome>[0],
  paths: string[],
  paused: string[],
) {
  const relay = await relayHome(home);
  expect(await relay.preview(paths)).toEqual(paused);
  expect(await relay.share(paths)).toEqual(paused);
}

describe("the preview against the relay's own decision", () => {
  const STOCK = `${CANVAS}/Stock`;

  it("reads a shared path the way the relay stores it", async () => {
    const home = { files: [`${STOCK}/collection.yaml`], hooks: [STOCK] };
    await expectRelayAgrees(home, [`${CANVAS}/`], []);
    await expectRelayAgrees(home, [`${CANVAS}\\`], []);
    await expectRelayAgrees(home, [`${CANVAS.toUpperCase()}/stock`], [STOCK]);
    await expectRelayAgrees(home, [`${CANVAS}/./Stock`], [STOCK]);
  });

  it("knows a server without hosted automations has none, and can't tell when the listing fails", async () => {
    const none = await relayHome({ files: [], hooks: [], automationServer: false });
    expect(await none.preview([CANVAS])).toEqual([]);
    const failing = await webhooksAShareWouldPause([CANVAS], {
      pushRecorded: async () => undefined,
      list: () => Promise.reject(new Error("server error")),
    });
    expect(failing).toBe("unknown");
    expect(
      webhookListingOf({
        state: { kind: "unavailable", message: "x" },
        canvasListFolders: null,
        none: false,
      }),
    ).toEqual({ kind: "unknown" });
  });
});
