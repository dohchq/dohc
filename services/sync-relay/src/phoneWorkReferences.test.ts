import { canvasReferences } from "./phoneWorkReferences";
import { afterEach, describe, expect, it } from "vitest";
import { PHONE_READS } from "@dohc/workspace-contracts/phone-reads";
import { parseAccessRule } from "@dohc/security-contract/access-rules";
import {
  UnauthorizedError,
  type AccountSession,
  type ResolveAccountSession,
} from "@dohc/workspace-auth/session";
import type { StorageContext } from "./storage/context";
import {
  appendLog,
  chatChannelCreate,
  chatMessageAppend,
  chatThreadCreate,
  claimWorkspace,
  closeTestStorages,
  createShare,
  denialBytes,
  json,
  jsonBody,
  moment,
  putBlob,
  request,
  resetOpSeq,
  sequenced,
  testHandler,
  testStorage,
} from "./testing";

afterEach(() => {
  resetOpSeq();
  return closeTestStorages();
});

const ws = "trip";
const refs = {
  plan: "A".repeat(43),
  secret: "B".repeat(43),
  thread: "C".repeat(43),
  message: "D".repeat(43),
  elsewhere: "E".repeat(43),
  env: "F".repeat(43),
  chat: "G".repeat(43),
  tasks: "H".repeat(43),
  app: "I".repeat(43),
  draft: "J".repeat(43),
  unknown: "Z".repeat(43),
} as const;

const resolve: ResolveAccountSession = async (req) => {
  const match = /^Bearer session:([\w-]+)$/u.exec(req.headers.get("authorization") ?? "");
  if (!match) throw new UnauthorizedError();
  return {
    userId: match[1]!,
    sessionId: "phone",
    expiresAtMs: Number.MAX_SAFE_INTEGER,
    clientKind: "phone",
  } satisfies AccountSession;
};

const ask = (workspaceId: string, userId: string, args: unknown) =>
  new Request(`http://relay.test/sync/${workspaceId}/ops/workReferences`, {
    method: "POST",
    headers: { authorization: `Bearer session:${userId}`, "content-type": "application/json" },
    body: JSON.stringify(args),
  });

async function fixture() {
  const storage = (await testStorage()) as StorageContext;
  const h = testHandler(storage, { resolvePhoneCapableAccountSession: resolve });
  for (const workspaceId of [ws, "notes"]) await claimWorkspace(h, "ana", workspaceId);
  for (const [path, objectId, versionId = "main"] of [
    ["docs/plan.md", "plan"],
    ["private/secret.md", "secret"],
    ["docs/.env", "env"],
    ["docs/Tasks/collection.yaml", "tasks"],
    ["apps/trip/app.json", "app"],
    ["docs/draft.md", "draft", "draft"],
  ] as const) {
    await putBlob(h, "ana", ws, path);
    await appendLog(h, "ana", ws, [moment(path, path, { objectId, versionId })]);
  }
  await appendLog(
    h,
    "ana",
    ws,
    sequenced([
      chatChannelCreate("group", { type: "both", folderPath: "docs" }),
      chatThreadCreate("thread", "group"),
      chatMessageAppend("message", "thread", "Plan", { authorUserId: "ana" }),
    ]),
    { originId: "chat-device" },
  );
  await putBlob(h, "ana", "notes", "Elsewhere");
  await appendLog(
    h,
    "ana",
    "notes",
    [moment("docs/plan.md", "Elsewhere", { objectId: "other", originSeq: 0 })],
    { originId: "notes-device" },
  );
  const register = async (workspaceId: string, references: unknown[]) =>
    expect(
      await json(
        await h(
          request(
            "ana",
            `/sync/${workspaceId}/log`,
            jsonBody({ originId: "reference-probe", ops: [], workReferences: references }),
          ),
        ),
      ),
    ).toMatchObject({
      registeredReferences: references.map((each) => (each as never)["reference"]),
    });
  const file = (objectId: string, kind = "file", versionId = "main") => ({
    kind,
    versionId,
    objectId,
  });
  const thread = { kind: "thread", threadId: "thread", channelId: "channel-group" };
  await register(ws, [
    { reference: refs.plan, target: file("plan"), createdAtMs: 1 },
    { reference: refs.secret, target: file("secret"), createdAtMs: 1 },
    { reference: refs.env, target: file("env"), createdAtMs: 1 },
    { reference: refs.tasks, target: file("tasks", "documentCollection"), createdAtMs: 1 },
    { reference: refs.app, target: file("app", "app"), createdAtMs: 1 },
    { reference: refs.draft, target: file("draft", "file", "draft"), createdAtMs: 1 },
    { reference: refs.chat, target: { kind: "chat", channelId: "channel-group" }, createdAtMs: 1 },
    { reference: refs.thread, target: thread, createdAtMs: 1 },
    {
      reference: refs.message,
      target: { ...thread, kind: "message", messageId: "message" },
      createdAtMs: 1,
    },
  ]);
  await register("notes", [{ reference: refs.elsewhere, target: file("other"), createdAtMs: 1 }]);
  expect(
    storage.members.invite({
      workspaceId: ws,
      actorUserId: "ana",
      workspaceName: "Lisbon",
      email: "ben@dohc.test",
      recipientUserId: "ben",
      newMemberId: () => "member-ben",
      newGrantId: () => "grant-ben",
      newShareId: () => "share-trip",
      nowMs: 1,
    }),
  ).toMatchObject({ ok: true });
  expect(
    storage.changeFolderRule({
      workspaceId: ws,
      actorUserId: "ana",
      change: {
        kind: "create",
        folder: "private",
        rule: parseAccessRule("people:\n  cara@dohc.test: edit\n")!,
      },
      nowMs: 2,
    }),
  ).toMatchObject({ ok: true });
  const read = async (userId: string, references: readonly string[], workspaceId = ws) => {
    const response = await h(ask(workspaceId, userId, { references }));
    expect(response.status, await response.clone().text()).toBe(200);
    return PHONE_READS.workReferences.parse((await json(response)).result).references;
  };
  return { h, read, storage };
}

describe("a phone's work links", () => {
  it("creates canvas references only for the selected visible work in this home", async () => {
    const { storage } = await fixture();
    const serverUrl = "https://sync.example";
    const place = (
      source: { kind: "file"; path: string; objectId: string } | { kind: "browser"; url: string },
    ) =>
      canvasReferences({ storage, serverUrl }, "ana", ws, [
        { id: "card", bounds: { x: 100, y: 200, width: 400, height: 300 }, source },
      ]);
    const file = (path: string, objectId: string) => place({ kind: "file", path, objectId });
    expect((await file("docs/plan.md", "plan"))?.references.get("card")).toBe(refs.plan);
    expect(await file("docs/plan.md", "other")).toBeNull();
    expect(await file("docs/.env", "env")).toBeNull();
    expect(await file("docs/draft.md", "draft")).toBeNull();
    for (const url of [
      "https://sync.example/",
      "https://app.sync.example/",
      "http://public.example/",
      "https://localhost/",
      "https://127.0.0.1/",
    ])
      expect(await place({ kind: "browser", url })).toBeNull();
  });

  it("pins a canvas file by object and withholds unsupported and inaccessible targets", async () => {
    const { h } = await fixture();
    const references = [
      refs.plan,
      refs.draft,
      refs.secret,
      refs.env,
      refs.tasks,
      refs.thread,
      refs.app,
    ];
    const cards = async (user: string) => {
      const response = await h(ask(ws, user, { references, canvas: true }));
      expect(response.status).toBe(200);
      return PHONE_READS.workReferences.parse((await json(response)).result).references;
    };
    const unavailable = Object.fromEntries(references.map((ref) => [ref, null]));
    expect(await cards("ana")).toEqual({
      ...unavailable,
      [refs.plan]: { kind: "file", path: "docs/plan.md", objectId: "plan" },
      [refs.secret]: { kind: "file", path: "private/secret.md", objectId: "secret" },
    });
    expect(await cards("ben")).toEqual(unavailable);
    const bytes = (expected: string) =>
      h(
        new Request(
          `http://relay.test/sync/${ws}/ops/fileBytes?path=docs%2Fplan.md&expectedObjectId=${expected}`,
          { headers: { authorization: "Bearer session:ana" } },
        ),
      );
    expect((await bytes("another-object")).status).toBe(404);
    expect(await (await bytes("plan")).text()).toBe("docs/plan.md");
  });

  it("answers a Member only within their reach, and a stranger as a missing workspace", async () => {
    const { h, read } = await fixture();
    const member = await read("ben", Object.values(refs));
    expect(member[refs.plan]).toEqual({ kind: "file", path: "docs/plan.md" });
    expect(member[refs.thread]).toEqual({ kind: "thread", threadId: "thread" });
    // A link out of reach answers as one that names nothing.
    expect(
      [refs.secret, refs.elsewhere, refs.env, refs.chat, refs.tasks, refs.unknown].map(
        (each) => member[each],
      ),
    ).toEqual([null, null, null, null, null, null]);
    expect(JSON.stringify(member)).not.toContain("private");
    const missing = await denialBytes(await h(ask("nowhere", "cara", { references: [refs.plan] })));
    expect(await denialBytes(await h(ask(ws, "cara", { references: [refs.plan] })))).toBe(missing);
    expect(await denialBytes(await h(ask("notes", "ben", { references: [refs.plan] })))).toBe(
      missing,
    );
  });

  it("reads a Member's links through their membership only, not a file share they also hold", async () => {
    const { h, read } = await fixture();
    await createShare(h, "ana", ws, { paths: ["private"], recipientUserId: "ben" });
    expect((await read("ben", [refs.secret]))[refs.secret]).toBeNull();
  });

  it("refuses a request outside the read's shape, naming its fault", async () => {
    const { h } = await fixture();
    const many = Array.from({ length: 65 }, (_, index) => `${index}`.padStart(43, "x"));
    for (const [args, fault] of [
      [{}, /1 to 64 .* asked for 0/u],
      [{ references: [] }, /asked for 0/u],
      [{ references: many }, /1 to 64 .* asked for 65/u],
      [{ references: [refs.plan], extra: true }, /takes only `references`/u],
      [{ references: ["short"] }, /43 letters, digits/u],
    ] as const) {
      const response = await h(ask(ws, "ana", args));
      expect(response.status, JSON.stringify(args)).toBe(400);
      expect(await response.text(), JSON.stringify(args)).toMatch(fault);
    }
  });
});
