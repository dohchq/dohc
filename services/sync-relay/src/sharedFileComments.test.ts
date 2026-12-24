import { afterEach, describe, expect, it } from "vitest";
import { pushMessageAccess, readPushMessage } from "./chatMessageInterest";
import type { SyncRelayHandler } from "./server";
import type { SyncRelayStorage } from "./storage";
import type { StorageContext } from "./storage/context";
import { threadShownOnPhone } from "./storage/accountFeed";
import { rebuildObjectPlaces } from "./storage/currentFiles";
import { commentFileOf } from "./storage/personalAgentChat";
import {
  appendLog,
  chatMessageAppend,
  claimWorkspace,
  closeTestStorages,
  createShare,
  json,
  jsonBody,
  logOp,
  moment,
  putBlob,
  request,
  testHandler,
  testStorage,
} from "./testing";

// Who sees the comments on a shared file, through the real routes: a share of Main reads them where
// Main has the file now, whatever another version did with it.

afterEach(closeTestStorages);

const OWNER = "owner";
const BEN = "ben";
const CARA = "cara";
const WS = "workspace-comments";
const TEXT = "what the page says";
const FILE = "page";

type Op = { opKind: string; relaySeq: number; payload: Record<string, any> };
interface Relay {
  storage: SyncRelayStorage;
  h: SyncRelayHandler;
  /** The next sequence number of the owner's computer. */
  next: number;
}

async function relay(): Promise<Relay> {
  const storage = await testStorage();
  const h = testHandler(storage);
  await claimWorkspace(h, OWNER, WS);
  await putBlob(h, OWNER, WS, TEXT);
  return { storage, h, next: 0 };
}

const owner = (r: Relay, ...ops: object[]) =>
  appendLog(
    r.h,
    OWNER,
    WS,
    ops.map((op) => ({ ...op, originSeq: r.next++ })),
  );
const put = (path: string, versionId = "main") => moment(path, TEXT, { objectId: FILE, versionId });
const move = (from: string, to: string, versionId = "main") =>
  moment(to, TEXT, {
    objectId: FILE,
    versionId,
    operation: "rename",
    beforePath: from,
    beforeContent: TEXT,
  });
const remove = (path: string, versionId = "main") =>
  moment(path, TEXT, {
    objectId: FILE,
    versionId,
    operation: "delete",
    beforePath: path,
    beforeContent: TEXT,
    afterPath: null,
    afterContent: null,
  });
const start = (threadId: string, more: Record<string, unknown> = {}) =>
  logOp("chat.thread.create", {
    threadId,
    title: `title of ${threadId}`,
    createdAtMs: 1,
    linkedAtMs: 1,
    linkedObjectId: FILE,
    ...more,
  });
const say = (messageId: string, threadId: string, more: Record<string, unknown> = {}) =>
  logOp(
    "chat.message.append",
    chatMessageAppend(messageId, threadId, `body of ${messageId}`, { authorUserId: OWNER, ...more })
      .payload,
  );
const share = ({ h }: Relay, recipientUserId: string, paths: string[], access = "comment") =>
  createShare(h, OWNER, WS, { recipientUserId, paths, access });

async function read({ h }: Relay, as: string, shareId: string, since = 0) {
  const response = await h(request(as, `/sync/shares/${shareId}/log?since=${since}&limit=500`));
  expect(response.status, await response.clone().text()).toBe(200);
  const body = await json(response);
  const chat = (body.ops as Op[]).filter((op) => op.opKind.startsWith("chat."));
  return {
    chat,
    cursor: Number(body.nextCursor),
    messages: chat
      .filter((op) => op.opKind === "chat.message.append")
      .map((op) => op.payload.messageId as string),
    text: JSON.stringify(body.ops),
  };
}

let computers = 0;
async function write({ h }: Relay, as: string, shareId: string, op: object) {
  const response = await h(
    request(
      as,
      `/sync/shares/${shareId}/log`,
      jsonBody({ originId: `computer-${computers++}`, ops: [{ ...op, originSeq: 0 }] }),
    ),
  );
  return response.status;
}

// Where a file is on Main is what the server took, whatever else its log keeps.
describe("a change the server didn't take", () => {
  const LATER = "what the desktop saved";
  const save = () =>
    moment("docs/page.md", LATER, {
      objectId: FILE,
      beforePath: "docs/page.md",
      beforeContent: TEXT,
    });

  // Saved offline over an older file. The server takes such a save of a note, not of an image.
  const image = { payloadAfterContentKind: "binary" };
  const offline = () =>
    Array.from({ length: 40 }, () =>
      moment("docs/page.md", TEXT, {
        objectId: FILE,
        beforePath: "docs/page.md",
        beforeContent: TEXT,
        payload: image,
      }),
    );

  for (const [what, stale] of [
    ["a move", () => [move("docs/page.md", "docs/renamed.md")]],
    ["a move out", () => [move("docs/page.md", "private/page.md")]],
    ["a delete", () => [remove("docs/page.md")]],
    ["forty saves", offline],
  ] as const)
    it(`hides no comment and loses none for a reader who is up to date: ${what}`, async () => {
      const r = await relay();
      await putBlob(r.h, OWNER, WS, LATER);
      await owner(r, put("docs/page.md"), start("t"), say("first", "t"));
      const shareId = await share(r, BEN, ["docs"]);
      // The desktop saves first, so the laptop's change starts from an older file.
      await owner(r, save(), ...stale());
      const { cursor } = await read(r, BEN, shareId);
      expect((await read(r, BEN, shareId)).messages).toEqual(["first"]);

      expect(await write(r, BEN, shareId, say("ben", "t", { authorUserId: BEN }))).toBe(200);
      await owner(r, say("second", "t"));
      expect((await read(r, BEN, shareId, cursor)).messages).toEqual(["ben", "second"]);
      expect(r.storage.objectCurrentPath(WS, FILE)).toBe("docs/page.md");
      expect(r.storage.objectIdAtPath(WS, "docs/page.md")).toBe(FILE);
      expect(commentFileOf(r.storage, WS, "t")?.filePath).toBe("docs/page.md");
    });
});

// Two computers that were offline can each move the same file, or one move it and one edit it.
describe("a file the server has at two paths", () => {
  const place = "team/page.md";
  for (const [what, other, second] of [
    ["moved twice", "docs/moved.md", () => move("docs/page.md", place)],
    ["moved, then edited where it was", "docs/moved.md", () => put(place)],
  ] as const)
    it(`is at the later one, and takes comments only there: ${what}`, async () => {
      const r = await relay();
      const from = what === "moved twice" ? "docs/page.md" : place;
      await owner(r, put(from), start("t"), say("m", "t"), move(from, other), second());
      expect(r.storage.objectCurrentPath(WS, FILE)).toBe(place);
      expect(r.storage.objectIdAtPath(WS, place)).toBe(FILE);
      expect(r.storage.objectIdAtPath(WS, other)).toBeUndefined();

      for (const [as, folder, path, status] of [
        [BEN, "docs", other, 403],
        [CARA, "team", place, 200],
      ] as const) {
        const shareId = await share(r, as, [folder]);
        const create = logOp("chat.thread.create", {
          threadId: `from-${as}`,
          title: "",
          createdAtMs: 1,
          linkedAtMs: 1,
          linkedPath: path,
        });
        expect(await write(r, as, shareId, create), `${as} starts a thread`).toBe(status);
        const reply = say(`${as}-1`, "t", { authorUserId: as });
        expect(await write(r, as, shareId, reply), `${as} replies`).toBe(status);
      }
    });
});

// The desktop never sends one. A file that another client moved to .env isn't read where it was.
it("keeps the comments of a file that moved to a path the server doesn't track with the owner", async () => {
  const r = await relay();
  await owner(r, put("docs/page.md"), start("t"), say("m", "t"));
  const shareId = await share(r, BEN, ["docs"]);
  expect((await read(r, BEN, shareId)).messages).toEqual(["m"]);
  await owner(r, move("docs/page.md", ".env"), say("on-env", "t"));
  expect((await read(r, BEN, shareId)).chat).toEqual([]);
  expect(await write(r, BEN, shareId, say("ben", "t", { authorUserId: BEN }))).toBe(403);
  expect(r.storage.objectIdAtPath(WS, "docs/page.md")).toBeUndefined();
  expect(commentFileOf(r.storage, WS, "t")).toBeNull();
  expect(threadShownOnPhone(r.storage as unknown as StorageContext, WS, "t")).toBe(false);
});

// Each ends with the file gone from every shared folder, after it was read in one and discussed elsewhere.
describe("a file that left for good", () => {
  const LATER = "what the desktop saved";
  const from = (path: string, content: string, to: string, after = content) =>
    moment(to, after, {
      objectId: FILE,
      operation: path === to ? "write" : "rename",
      beforePath: path,
      beforeContent: content,
    });
  const gone = (path: string, content: string) =>
    moment(path, content, {
      objectId: FILE,
      operation: "delete",
      beforePath: path,
      beforeContent: content,
      afterPath: null,
      afterContent: null,
    });
  const save = from("docs/page.md", TEXT, "docs/page.md", LATER);
  const secret = say("secret", "t");

  for (const [what, ops] of [
    [
      "moved twice offline, then deleted at the later place",
      [
        move("docs/page.md", "docs/moved.md"),
        move("docs/page.md", "private/page.md"),
        secret,
        gone("private/page.md", TEXT),
      ],
    ],
    [
      "a refused move, then saved and deleted there",
      [
        save,
        move("docs/page.md", "private/page.md"),
        from("private/page.md", TEXT, "private/page.md", LATER),
        secret,
        gone("private/page.md", LATER),
      ],
    ],
    [
      "moved to .env, then an old delete",
      [save, from("docs/page.md", LATER, ".env"), secret, gone("docs/page.md", TEXT)],
    ],
    [
      "moved to .env, then an old move",
      [
        save,
        from("docs/page.md", LATER, ".env"),
        secret,
        from("docs/page.md", TEXT, "docs/other.md"),
      ],
    ],
  ] as const)
    it(`takes its comments along: ${what}`, async () => {
      const r = await relay();
      await putBlob(r.h, OWNER, WS, LATER);
      await owner(r, put("docs/page.md"), start("t"), say("m", "t"));
      const shareId = await share(r, BEN, ["docs"]);
      const { cursor } = await read(r, BEN, shareId);
      await owner(r, ...ops);
      for (const since of [0, cursor])
        expect((await read(r, BEN, shareId, since)).text).not.toContain("secret");
      expect((await read(r, BEN, shareId)).chat).toEqual([]);
      expect(await write(r, BEN, shareId, say("ben", "t", { authorUserId: BEN }))).toBe(403);
      expect(r.storage.objectCurrentPath(WS, FILE)).toBeNull();
      const nowhere = () => {
        for (const path of ["docs/page.md", "docs/moved.md", "docs/other.md"])
          expect(r.storage.objectIdAtPath(WS, path)).toBeUndefined();
      };
      nowhere();
      // Nor does the update of an earlier server's store bring it back, from a row its log left behind.
      const { db } = r.storage as unknown as StorageContext;
      db.exec(
        "DELETE FROM sync_relay_migrations WHERE migration_id = 'object-places-from-main-v1'",
      );
      rebuildObjectPlaces(db);
      expect(r.storage.objectCurrentPath(WS, FILE)).toBeNull();
      nowhere();
    });

  it("goes with a delete that leaves out when it was made", async () => {
    const r = await relay();
    await owner(r, put("docs/page.md"), start("t"), say("m", "t"));
    const shareId = await share(r, BEN, ["docs"]);
    const { recordedAtMs: _, ...payload } = (
      remove("docs/page.md") as { payload: Record<string, unknown> }
    ).payload;
    await owner(r, logOp("moment.append", payload), secret);
    expect(r.storage.objectCurrentPath(WS, FILE)).toBeNull();
    expect((await read(r, BEN, shareId)).chat).toEqual([]);
  });

  it("keeps the comments of a file whose old place another computer moved to .env", async () => {
    const r = await relay();
    await owner(r, put("docs/a.md"), start("t"), say("m", "t"), move("docs/a.md", "docs/b.md"));
    await owner(r, move("docs/a.md", ".env"), say("later", "t"));
    const shareId = await share(r, BEN, ["docs"]);
    expect((await read(r, BEN, shareId)).messages).toEqual(["m", "later"]);
    expect(commentFileOf(r.storage, WS, "t")?.filePath).toBe("docs/b.md");
    expect(threadShownOnPhone(r.storage as unknown as StorageContext, WS, "t")).toBe(true);
  });
});

it("still lists a file whose first save another file's place refused", async () => {
  const r = await relay();
  await putBlob(r.h, OWNER, WS, "another page");
  const other = moment("docs/page.md", "another page", { objectId: "other" });
  await owner(r, put("docs/page.md"), other);
  expect(r.storage.objectCurrentPath(WS, "other")).toBeNull();
  expect(r.storage.objectIdAtPath(WS, "docs/page.md")).toBe(FILE);
  const listed = r.storage.accountFeedFilePaths(WS).map(({ objectId }) => objectId);
  expect(listed.sort()).toEqual(["other", FILE]);
  // It has a place as soon as the server takes one.
  const freed = { objectId: "other", beforePath: "docs/page.md", beforeContent: "another page" };
  await owner(r, moment("docs/other.md", "another page", { ...freed, operation: "rename" }));
  expect(r.storage.objectCurrentPath(WS, "other")).toBeNull();
  await owner(r, moment("docs/other.md", "another page", { objectId: "other" }));
  expect(r.storage.objectCurrentPath(WS, "other")).toBe("docs/other.md");
});

it("takes the comments of a file that another one replaced, and gives them to nobody at its path", async () => {
  const r = await relay();
  await putBlob(r.h, OWNER, WS, "another page");
  await owner(r, put("docs/page.md"), start("t"), say("m", "t"));
  const shareId = await share(r, BEN, ["docs"]);
  // The owner kept the other computer's file of the same name.
  const over = { beforePath: "docs/page.md", beforeContent: TEXT };
  await owner(r, moment("docs/page.md", "another page", { objectId: "other", ...over }));
  expect(r.storage.objectCurrentPath(WS, FILE)).toBeNull();
  expect(r.storage.objectIdAtPath(WS, "docs/page.md")).toBe("other");
  expect((await read(r, BEN, shareId)).chat).toEqual([]);
  const away = { beforePath: "docs/page.md", beforeContent: "another page" };
  await owner(
    r,
    moment("private/page.md", "another page", { objectId: "other", operation: "rename", ...away }),
  );
  expect(r.storage.objectIdAtPath(WS, "docs/page.md")).toBeUndefined();
});

it("takes the comments of a file whose place another one of the same content moved away", async () => {
  const r = await relay();
  await owner(r, put("docs/page.md"), start("t"), say("m", "t"));
  const shareId = await share(r, BEN, ["docs"]);
  // Another computer made the same file while offline, and moved its own away.
  const twin = { objectId: "twin" };
  const away = { ...twin, beforePath: "docs/page.md", beforeContent: TEXT };
  await owner(
    r,
    moment("docs/page.md", TEXT, twin),
    moment("private/page.md", TEXT, { ...away, operation: "rename" }),
  );
  expect(r.storage.objectCurrentPath(WS, "twin")).toBe("private/page.md");
  expect(r.storage.objectCurrentPath(WS, FILE)).toBeNull();
  expect(r.storage.objectIdAtPath(WS, "docs/page.md")).toBeUndefined();
  expect((await read(r, BEN, shareId)).chat).toEqual([]);
  expect(await write(r, BEN, shareId, say("ben", "t", { authorUserId: BEN }))).toBe(403);
});

it("takes a file's place with a delete that doesn't name the file", async () => {
  const r = await relay();
  await owner(r, put("docs/page.md"), start("t"), say("m", "t"));
  const { objectId: _, ...payload } = (
    remove("docs/page.md") as { payload: Record<string, unknown> }
  ).payload;
  await owner(r, logOp("moment.append", payload));
  expect(r.storage.objectCurrentPath(WS, FILE)).toBeNull();
  expect(r.storage.objectIdAtPath(WS, "docs/page.md")).toBeUndefined();
});

it("has no place for a file after a restore until the server has it again", async () => {
  const r = await relay();
  await owner(r, put("docs/page.md"), start("t"), say("m", "t"));
  const shareId = await share(r, BEN, ["docs"]);
  const identity = { replicationEpoch: "epoch-restored", streamIdentity: "stream-restored" };
  const restored = r.storage.rotateWorkspaceIdentity({
    workspaceId: WS,
    ownerUserId: OWNER,
    ...identity,
    rotatedAtMs: 5,
  });
  expect(restored).toBe("rotated");
  expect(r.storage.objectIdAtPath(WS, "docs/page.md")).toBeUndefined();
  expect((await read(r, BEN, shareId)).chat).toEqual([]);
  await appendLog(r.h, OWNER, WS, [{ ...put("docs/page.md"), originSeq: r.next++ }], identity);
  expect((await read(r, BEN, shareId)).messages).toEqual(["m"]);
});

it("puts right once what an earlier server wrote for other versions and refused changes", async () => {
  const r = await relay();
  await owner(r, put("docs/page.md"), start("t"), say("m", "t"));
  const { db } = r.storage as unknown as StorageContext;
  const stale = (path: string) => {
    db.prepare("UPDATE sync_relay_object_paths SET path = ?, relay_seq = 900").run(path);
    db.prepare(
      "INSERT INTO sync_relay_object_paths (workspace_id, object_id, path, relay_seq) VALUES (?, ?, ?, 901) ON CONFLICT DO UPDATE SET path = excluded.path",
    ).run(WS, "only-in-a-draft", "docs/draft.md");
  };
  stale("team/page.md");
  db.exec("DELETE FROM sync_relay_migrations WHERE migration_id = 'object-places-from-main-v1'");
  rebuildObjectPlaces(db);
  expect(r.storage.objectCurrentPath(WS, FILE)).toBe("docs/page.md");
  expect(r.storage.objectCurrentPath(WS, "only-in-a-draft")).toBeNull();
  expect(r.storage.objectIdAtPath(WS, "team/page.md")).toBeUndefined();
  // Later changes on Main still count, and it runs once.
  await owner(r, move("docs/page.md", "docs/new.md"));
  expect(r.storage.objectCurrentPath(WS, FILE)).toBe("docs/new.md");
  stale("team/page.md");
  rebuildObjectPlaces(db);
  expect(r.storage.objectCurrentPath(WS, FILE)).toBe("team/page.md");
});

describe("a version of the workspace", () => {
  it("hides nothing on Main when it deletes the file", async () => {
    const r = await relay();
    await owner(r, put("docs/page.md"), start("t"), say("m", "t"), put("docs/page.md", "draft"));
    const shareId = await share(r, BEN, ["docs"]);
    await owner(r, remove("docs/page.md", "draft"));

    expect((await read(r, BEN, shareId)).messages).toEqual(["m"]);
    const reply = say("from-ben", "t", { authorUserId: BEN });
    expect(await write(r, BEN, shareId, reply)).toBe(200);
    // The owner's own reads name the file where Main has it.
    expect(commentFileOf(r.storage, WS, "t")).toEqual({ objectId: FILE, filePath: "docs/page.md" });
  });

  it("shows nothing to another folder's readers when it moves the file there", async () => {
    const r = await relay();
    await owner(r, put("docs/page.md"), start("t"), say("m", "t"), put("docs/page.md", "draft"));
    const ben = await share(r, BEN, ["docs"]);
    const cara = await share(r, CARA, ["team"]);
    await owner(r, move("docs/page.md", "team/page.md", "draft"));

    expect((await read(r, CARA, cara)).chat).toEqual([]);
    const reply = say("from-cara", "t", { authorUserId: CARA });
    expect(await write(r, CARA, cara, reply)).toBe(403);
    expect((await read(r, BEN, ben)).messages).toEqual(["m"]);
  });

  it("changes neither the file a comment lands on nor who hears about it or opens its link", async () => {
    const r = await relay();
    await putBlob(r.h, OWNER, WS, "another page");
    const other = { objectId: "other", versionId: "draft" };
    await owner(r, put("docs/page.md"), start("t"), say("m", "t"), put("docs/page.md", "draft"));
    const shareId = await share(r, BEN, ["docs"]);
    await owner(r, move("docs/page.md", ".env", "draft"));
    await owner(r, moment("docs/page.md", "another page", other), say("news", "t"));
    expect(threadShownOnPhone(r.storage as unknown as StorageContext, WS, "t")).toBe(true);

    const create = logOp("chat.thread.create", {
      threadId: "from-ben",
      title: "",
      createdAtMs: 1,
      linkedAtMs: 1,
      linkedPath: "docs/page.md",
    });
    expect(await write(r, BEN, shareId, create)).toBe(200);
    expect(r.storage.findThreadCreateFileBinding(WS, "from-ben")).toEqual({
      kind: "object",
      objectId: FILE,
    });

    const context = r.storage as unknown as StorageContext;
    const news = context.db
      .prepare(
        "SELECT relay_seq FROM sync_relay_log WHERE json_extract(payload_json, '$.messageId') = 'news'",
      )
      .get();
    const message = readPushMessage(context, Number(news!.relay_seq))!;
    expect(pushMessageAccess(context, message, BEN)).toMatchObject({ shareId });
    expect(pushMessageAccess(context, message, OWNER)).toMatchObject({ place: "page" });

    const { reference } = await r.storage.makeWorkReference({
      workspaceId: WS,
      reader: { kind: "user", userId: OWNER },
      target: { kind: "message", threadId: "t", messageId: "news", channelId: null },
      createdAtMs: 1,
    });
    await share(r, CARA, ["team"]);
    const open = async (as: string) =>
      (await r.h(request(as, `/sync/work-references/${reference}`))).status;
    expect(await open(BEN)).toBe(200);
    expect(await open(CARA)).toBe(404);
  });

  it("has no comments when it is what's shared", async () => {
    const r = await relay();
    await owner(r, put("docs/page.md"), start("t"), say("m", "t"), put("docs/page.md", "draft"));
    const shareId = await createShare(r.h, OWNER, WS, {
      recipientUserId: BEN,
      paths: ["docs"],
      access: "comment",
      versionId: "draft",
    });
    expect((await read(r, BEN, shareId)).chat).toEqual([]);
  });
});
