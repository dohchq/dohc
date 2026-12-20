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
import {
  parseCanvasListFolders,
  parseIncomingWebhooksList,
} from "../workspaces/incomingWebhooksRelay";
import { webhooksAShareReaches } from "./incomingWebhookShareReach";

const CANVAS = "canvas-11111111-2222-4333-8444-555555555555";
const hook = (name: string, collectionPath: string, paused = false) => ({
  name,
  collectionPath,
  paused,
});
const reached = (
  paths: string[],
  folders: string[] | null = [`${CANVAS}/Stock`],
  hooks = [hook("Stock", `${CANVAS}/Stock`)],
) => webhooksAShareReaches(hooks, paths, folders).map((entry) => entry.name);

describe("which incoming webhooks a new share pauses", () => {
  it("leaves a webhook on a list inside a shared canvas running", () => {
    expect(reached([CANVAS])).toEqual([]);
    expect(reached([CANVAS.toUpperCase()])).toEqual([]);
    expect(reached([`${CANVAS}\\`])).toEqual([]);
    // The relay refuses an absolute path, so this one only warns more.
    expect(reached([`/${CANVAS}/`])).toEqual(["Stock"]);
    expect(reached([CANVAS], [`${CANVAS}/stock`])).toEqual([]);
  });

  it("pauses it when the share names that list folder, a folder above the canvas, or a list outside", () => {
    expect(reached([`${CANVAS}/Stock`])).toEqual(["Stock"]);
    expect(reached([""])).toEqual(["Stock"]);
    expect(reached([CANVAS, "Leads"], ["Leads"], [hook("Leads", "Leads")])).toEqual(["Leads"]);
  });

  it("counts every webhook within the share when the server doesn't name its list folders", () => {
    expect(reached([CANVAS], null)).toEqual(["Stock"]);
  });

  it("skips webhooks already paused", () => {
    expect(reached([`${CANVAS}/Stock`], null, [hook("Stock", `${CANVAS}/Stock`, true)])).toEqual(
      [],
    );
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

// A real relay holding `files` on main, then `deleted` removed again, with an
// incoming webhook on each list in `hooks`.
async function relayHome(input: { files: string[]; deleted?: string[]; hooks: string[] }) {
  const storage = await testStorage();
  storage.workspaces.claim({ workspaceId: "ws-1", ownerUserId: "owner", createdAtMs: 1 });
  const handler = testHandler(storage, {
    nowMs: () => 1_760_000_000_000,
    relayPublicOrigin: "https://sync.example.com",
    resolvePhoneCapableAccountSession: ownerSession,
    automationServer: { label: "dohc server" },
  });
  let seq = 0;
  const objects = new Map<string, string>();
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
    return originSeq;
  };
  for (const path of [`${CANVAS}/canvas.dohc.json`, ...input.files]) {
    const bytes = new TextEncoder().encode(path.endsWith(".yaml") ? "id: col_x\nname: X\n" : "{}");
    const sha = createHash("sha256").update(bytes).digest("hex");
    storage.putBlob({ workspaceId: "ws-1", sha256: sha, content: bytes, createdAtMs: 1_000 });
    const objectId = `obj_${seq}`;
    objects.set(path, objectId);
    append({
      objectId,
      operation: "write",
      path,
      payloadAfterPath: path,
      payloadAfterBlobSha256: sha,
      payloadAfterContentKind: "text",
      payloadAfterByteLength: bytes.byteLength,
    });
  }
  for (const path of input.deleted ?? []) {
    append({ objectId: objects.get(path), operation: "delete" });
  }
  for (const collectionPath of input.hooks) {
    const created = await handler(
      request("owner", "/sync/ws-1/webhooks", {
        ...jsonBody({ name: collectionPath, collectionPath }),
        method: "POST",
      }),
    );
    expect(created.status, await created.clone().text()).toBe(201);
  }
  const listed = await handler(request("owner", "/sync/ws-1/webhooks"));
  expect(listed.status).toBe(200);
  const body: unknown = await listed.json();
  const state = parseIncomingWebhooksList(body, "https://sync.example.com");
  if (state.kind !== "ready") throw new Error("webhooks not ready");
  return {
    folders: parseCanvasListFolders(body),
    // The desktop's preview, then what the relay pauses once the share exists.
    preview: (paths: string[], folders = parseCanvasListFolders(body)) =>
      webhooksAShareReaches(state.webhooks, paths, folders).map((webhook) => webhook.name),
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
  expect(relay.preview(paths)).toEqual(paused);
  expect(await relay.share(paths)).toEqual(paused);
}

describe("the preview against the relay's own decision", () => {
  const STOCK = `${CANVAS}/Stock`;

  it("leaves a list inside the canvas running", async () => {
    await expectRelayAgrees({ files: [`${STOCK}/collection.yaml`], hooks: [STOCK] }, [CANVAS], []);
  });

  it("pauses everything below a canvas whose root once held a list", async () => {
    const home = {
      files: [`${CANVAS}/dataset.json`, `${STOCK}/collection.yaml`],
      deleted: [`${CANVAS}/dataset.json`],
      hooks: [STOCK],
    };
    expect((await relayHome(home)).folders).toEqual(expect.arrayContaining([CANVAS, STOCK]));
    await expectRelayAgrees(home, [CANVAS], [STOCK]);
  });

  it("pauses a list whose folder once held another list when that folder is shared", async () => {
    const home = {
      files: [`${STOCK}/collection.yaml`, `${STOCK}/Inner/collection.yaml`],
      deleted: [`${STOCK}/collection.yaml`],
      hooks: [`${STOCK}/Inner`],
    };
    await expectRelayAgrees(home, [CANVAS], []);
    await expectRelayAgrees(home, [STOCK], [`${STOCK}/Inner`]);
  });

  it("reads a shared path the way the relay stores it", async () => {
    await expectRelayAgrees(
      { files: [`${STOCK}/collection.yaml`], hooks: [STOCK] },
      [`${CANVAS}/`],
      [],
    );
    await expectRelayAgrees(
      { files: [`${STOCK}/collection.yaml`], hooks: [STOCK] },
      [`${CANVAS}\\`],
      [],
    );
    await expectRelayAgrees(
      { files: [`${STOCK}/collection.yaml`], hooks: [STOCK] },
      [`${CANVAS.toUpperCase()}/stock`],
      [STOCK],
    );
  });

  it("leaves a list under a plain subfolder running, and counts a marker at the canvas root", async () => {
    await expectRelayAgrees(
      { files: [`${CANVAS}/Plain/Stock/collection.yaml`], hooks: [`${CANVAS}/Plain/Stock`] },
      [CANVAS],
      [],
    );
    await expectRelayAgrees(
      { files: [`${CANVAS}/collection.yaml`], hooks: [CANVAS] },
      [CANVAS],
      [CANVAS],
    );
  });

  it("warns for every webhook in the share when the folders can't be read", async () => {
    const relay = await relayHome({ files: [`${STOCK}/collection.yaml`], hooks: [STOCK] });
    expect(relay.preview([CANVAS], null)).toEqual([STOCK]);
  });
});
