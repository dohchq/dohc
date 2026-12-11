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
  for (const [path, objectId] of [
    ["docs/plan.md", "plan"],
    ["private/secret.md", "secret"],
    ["docs/.env", "env"],
  ] as const) {
    await putBlob(h, "ana", ws, path);
    await appendLog(h, "ana", ws, [moment(path, path, { objectId })]);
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
  const file = (objectId: string) => ({ kind: "file", versionId: "main", objectId });
  const thread = { kind: "thread", threadId: "thread", channelId: "channel-group" };
  await register(ws, [
    { reference: refs.plan, target: file("plan"), createdAtMs: 1 },
    { reference: refs.secret, target: file("secret"), createdAtMs: 1 },
    { reference: refs.env, target: file("env"), createdAtMs: 1 },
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
    storage.inviteWorkspaceMember({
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
  it("names where each link opens for the owner, and nothing for links it doesn't hold", async () => {
    const { read } = await fixture();
    expect(await read("ana", Object.values(refs))).toEqual({
      [refs.plan]: { kind: "file", path: "docs/plan.md" },
      [refs.secret]: { kind: "file", path: "private/secret.md" },
      [refs.thread]: { kind: "thread", threadId: "thread" },
      [refs.message]: { kind: "thread", threadId: "thread", messageId: "message" },
      [refs.elsewhere]: null,
      // A file the phone never shows, as its file list doesn't.
      [refs.env]: null,
      [refs.chat]: { kind: "chat" },
      [refs.unknown]: null,
    });
  });

  it("answers a Member only within their reach, and a stranger as a missing workspace", async () => {
    const { h, read } = await fixture();
    const member = await read("ben", Object.values(refs));
    expect(member[refs.plan]).toEqual({ kind: "file", path: "docs/plan.md" });
    expect(member[refs.thread]).toEqual({ kind: "thread", threadId: "thread" });
    // A link out of reach answers as one that names nothing.
    expect(
      [refs.secret, refs.elsewhere, refs.env, refs.chat, refs.unknown].map((each) => member[each]),
    ).toEqual([null, null, null, null, null]);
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

  it("refuses a request outside the read's shape, naming the limit", async () => {
    const { h } = await fixture();
    for (const args of [
      {},
      { references: [] },
      { references: ["short"] },
      { references: [refs.plan], extra: true },
      { references: Array.from({ length: 65 }, (_, index) => `${index}`.padStart(43, "x")) },
    ]) {
      const response = await h(ask(ws, "ana", args));
      expect(response.status, JSON.stringify(args)).toBe(400);
    }
    const tooMany = await h(
      ask(ws, "ana", {
        references: Array.from({ length: 65 }, (_, index) => `${index}`.padStart(43, "x")),
      }),
    );
    expect(await tooMany.text()).toMatch(/64.*65|65.*64/u);
  });
});
