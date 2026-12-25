import { afterEach, describe, expect, it, vi } from "vitest";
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
  closeTestStorage,
  closeTestStorages,
  createShare,
  json,
  jsonBody,
  logOp,
  moment,
  putBlob,
  reopenTestStorage,
  seedDependentGrant,
  seedLinkGrant,
  sha256,
  request,
  storagePath,
  testHandler,
  testStorage,
} from "./testing";

// Who sees the comments on a shared file, through the real routes: a share of Main reads them where
// Main has the file now, whatever another version did with it.

afterEach(closeTestStorages);

const OWNER = "owner";
const BEN = "ben";
const CARA = "cara";
const DAN = "dan";
const WS = "workspace-comments";
const TEXT = "what the page says";
const FILE = "page";

type Op = {
  opKind: string;
  originId: string;
  originSeq: number;
  relaySeq: number;
  payload: Record<string, any>;
};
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
const react = (messageId: string, threadId: string) =>
  logOp("chat.reaction.set", {
    reactionId: `on-${messageId}`,
    messageId,
    threadId,
    emoji: "👍",
    authorId: OWNER,
    authorKind: "human",
    authorDisplayName: "Owner",
    state: "added",
    atMs: 5,
  });
const share = ({ h }: Relay, recipientUserId: string, paths: string[], access = "comment") =>
  createShare(h, OWNER, WS, { recipientUserId, paths, access });

async function read({ h }: Relay, as: string, shareId: string, since = 0) {
  const ops: Op[] = [];
  let cursor = since;
  for (let more = true; more;) {
    const response = await h(request(as, `/sync/shares/${shareId}/log?since=${cursor}&limit=500`));
    expect(response.status, await response.clone().text()).toBe(200);
    const page = (await json(response)) as { ops: Op[]; nextCursor: number; hasMore: boolean };
    ops.push(...page.ops);
    cursor = page.nextCursor;
    more = page.hasMore;
  }
  const chat = ops.filter((op) => op.opKind.startsWith("chat."));
  return {
    chat,
    cursor,
    messages: chat
      .filter((op) => op.opKind === "chat.message.append")
      .map((op) => op.payload.messageId as string),
    text: JSON.stringify(ops),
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

// A computer has a file before the server takes it, and people can talk about it there meanwhile.
describe("a file the server refused at first, and took later", () => {
  for (const [first, then, shown] of [
    ["docs/taken.md", "docs/page.md", true],
    ["private/taken.md", "docs/page.md", false],
  ] as const)
    it(`${shown ? "brings" : "keeps"} the comments made while it was at ${first}`, async () => {
      const r = await relay();
      const other = moment(first, TEXT, { objectId: "other" });
      const shareId = await share(r, BEN, ["docs"]);
      await owner(r, other, put(first), start("t"), say("m", "t"), put(then));
      expect((await read(r, BEN, shareId)).messages).toEqual(shown ? ["m"] : []);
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

// No dohc app sends one, and no computer takes it: the file stays, and so do its comments.
it("keeps a file and its comments where they are when a change would move it to .env", async () => {
  const LATER = "what the desktop saved";
  const outdated = { objectId: FILE, beforePath: "docs/page.md", beforeContent: LATER };
  for (const later of [
    remove("docs/page.md"),
    moment("docs/other.md", LATER, { ...outdated, operation: "rename" }),
  ]) {
    const r = await relay();
    await putBlob(r.h, OWNER, WS, LATER);
    await owner(r, put("docs/page.md"), start("t"), say("m", "t"));
    const shareId = await share(r, BEN, ["docs"]);
    await owner(r, move("docs/page.md", ".env"), say("on-env", "t"));
    const { messages, text } = await read(r, BEN, shareId);
    expect(messages).toEqual(["m", "on-env"]);
    expect(text).not.toContain(".env");
    expect(await write(r, BEN, shareId, say("ben", "t", { authorUserId: BEN }))).toBe(200);
    expect(r.storage.objectIdAtPath(WS, "docs/page.md")).toBe(FILE);
    expect(commentFileOf(r.storage, WS, "t")?.filePath).toBe("docs/page.md");
    expect(threadShownOnPhone(r.storage as unknown as StorageContext, WS, "t")).toBe(true);
    // What comes after goes by the file as it is. A delete made from it is taken, and an outdated move isn't.
    await owner(r, later);
    const gone = later.payload.operation === "delete";
    expect(r.storage.objectCurrentPath(WS, FILE)).toBe(gone ? null : "docs/page.md");
    expect((await read(r, BEN, shareId)).messages).toEqual(gone ? [] : ["m", "on-env", "ben"]);
  }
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

it("forgets after a restore where files were, until the server has them again", async () => {
  const restored = async (r: Relay) => {
    const identity = { replicationEpoch: "epoch-restored", streamIdentity: "stream-restored" };
    const by = { workspaceId: WS, ownerUserId: OWNER, rotatedAtMs: 5 };
    expect(r.storage.rotateWorkspaceIdentity({ ...by, ...identity })).toBe("rotated");
    return (...ops: object[]) =>
      appendLog(
        r.h,
        OWNER,
        WS,
        ops.map((op) => ({ ...op, originSeq: r.next++ })),
        identity,
      );
  };
  // The backup has the page as private, from before it moved into docs.
  const backup = async () => {
    const r = await relay();
    await owner(r, put("private/page.md"), start("old"), move("private/page.md", "docs/page.md"));
    return { r, owner: await restored(r) };
  };
  const later = [put("private/page.md"), move("private/page.md", "docs/page.md")];

  const shared = await backup();
  const ben = await share(shared.r, BEN, ["docs"]);
  await shared.owner(...later);
  expect(await threads(shared.r, BEN, ben)).toEqual([]);

  const written = await backup();
  const cara = await share(written.r, CARA, ["docs"]);
  await written.owner(start("private"), ...later);
  expect(await threads(written.r, CARA, cara)).toEqual([]);

  // The page comes back where it was shared meanwhile, with the server's next log entry or a later one.
  for (const first of [[], [moment("notes/x.md", TEXT, { objectId: "x" })]]) {
    const straight = await backup();
    const dan = await share(straight.r, DAN, ["docs"]);
    await straight.owner(...first, put("docs/page.md"), start("new"));
    expect(await threads(straight.r, DAN, dan)).toEqual(["new"]);
  }

  // Shared before the restore, and still there after it.
  const r = await relay();
  await putBlob(r.h, OWNER, WS, "another page");
  await owner(r, put("docs/page.md"), start("ours"));
  const dan = await share(r, DAN, ["docs"]);
  // This one was private before it moved in, and nothing in the thread says so.
  const other = { objectId: "other" };
  const from = { beforePath: "private/o.md", beforeContent: "another page" };
  await owner(r, moment("private/o.md", "another page", other));
  await owner(r, start("theirs", { linkedObjectId: "other" }));
  await owner(r, moment("docs/o.md", "another page", { ...other, ...from, operation: "rename" }));
  const again = await restored(r);
  await again(put("docs/page.md"), moment("docs/o.md", "another page", other));
  expect(await threads(r, DAN, dan)).toEqual(["ours"]);
});

it("takes a restore of a home whose log is empty", async () => {
  const { storage } = await relay();
  const { db } = storage as unknown as StorageContext;
  db.prepare("INSERT INTO sync_relay_object_paths VALUES (?, 'x', 'docs/x.md', 1)").run(WS);
  const identity = { replicationEpoch: "epoch-restored", streamIdentity: "stream-restored" };
  const by = { workspaceId: WS, ownerUserId: OWNER, rotatedAtMs: 5 };
  expect(storage.rotateWorkspaceIdentity({ ...by, ...identity })).toBe("rotated");
  expect(db.prepare("SELECT path FROM sync_relay_object_places").all()).toEqual([
    { path: "docs/x.md" },
    { path: null },
  ]);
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

const revoke = async ({ h }: Relay, shareId: string) =>
  expect(
    (await h(request(OWNER, `/sync/shares/${shareId}/revoke`, { method: "POST" }))).status,
  ).toBe(200);
const threads = async (r: Relay, as: string, shareId: string) =>
  (await read(r, as, shareId)).chat
    .filter((op) => op.opKind === "chat.thread.create")
    .map((op) => op.payload.threadId as string)
    .sort();
const thread = (id: string) => [start(id), say(`${id}-1`, id)];

let links = 0;
const open = ({ storage }: Relay, shareId: string, access: "comment" | "edit", as = BEN) => {
  const [link, grantId] = [`link-${links}`, `from-link-${links++}`];
  seedLinkGrant(storage, { grantId: link, shareId, secretHash: `hash-${link}`, access });
  const copy = { shareId, grantId, principalUserId: as, parentGrantId: link, createdAtMs: 3_000 };
  expect(seedDependentGrant(storage, copy).ok).toBe(true);
  const parent = { expectedParentGrantId: link, expectedParentGeneration: 1 };
  return {
    name: () =>
      expect(storage.promoteShareGrant({ shareId, grantId, ...parent, guard: () => {} }).ok).toBe(
        true,
      ),
    end: () =>
      expect(storage.revokeShareGrant({ shareId, grantId, revokedAtMs: 4_000 }).ok).toBe(true),
  };
};

describe("sharing something shares its comments", () => {
  it("brings comments from before the share, wherever the file was then", async () => {
    const r = await relay();
    await owner(r, put("private/page.md"), ...thread("private"));
    await owner(r, move("private/page.md", "old name/page.md"), ...thread("old"));
    // Renamed and moved in, and then shared.
    await owner(r, move("old name/page.md", "docs/page.md"), ...thread("here"));
    const shareId = await share(r, BEN, ["docs"], "view");
    expect(await threads(r, BEN, shareId)).toEqual(["here", "old", "private"]);
    expect((await read(r, BEN, shareId)).messages).toEqual(["private-1", "old-1", "here-1"]);
  });

  it("brings comments from a version that was merged before the share", async () => {
    const r = await relay();
    await owner(r, put("docs/page.md", "draft"), ...thread("draft"), put("docs/page.md"));
    expect(await threads(r, BEN, await share(r, BEN, ["docs"]))).toEqual(["draft"]);
  });

  it("brings them again when a share ended and a new one is made later", async () => {
    const r = await relay();
    await owner(r, put("private/page.md"), ...thread("before"));
    const first = await share(r, BEN, ["docs"]);
    await owner(r, move("private/page.md", "docs/page.md"));
    expect(await threads(r, BEN, first)).toEqual([]);
    // Nothing reaches the server between the two.
    await revoke(r, first);
    expect(await threads(r, CARA, await share(r, CARA, ["docs"]))).toEqual(["before"]);
    expect(await threads(r, BEN, await share(r, BEN, ["docs"]))).toEqual(["before"]);
  });

  it("goes on from where it was when the owner undoes a removal", async () => {
    const r = await relay();
    await owner(r, put("private/page.md"), ...thread("before"));
    const shareId = await share(r, BEN, ["docs"]);
    await owner(r, move("private/page.md", "docs/page.md"), ...thread("after"));
    const by = { shareId, actorUserId: OWNER };
    const removed = r.storage.removeShareAccess({ ...by, nowMs: 1 });
    if (!removed.ok || !removed.undo) throw new Error("nothing to undo");
    r.storage.undoShareRemoval({ ...by, undoId: removed.undo.undoId, nowMs: 2 });
    expect(await threads(r, BEN, shareId)).toEqual(["after"]);
  });
});

// Someone who opened a link in dohc holds a copy of the link's share, which reads no comments.
describe("a link's copy", () => {
  /** Ben opens a new link to the share. */

  for (const access of ["comment", "edit"] as const)
    for (const limit of [500, 1])
      it(`reads the threads that start once its person is named, and every edit all along: ${access}, ${limit}`, async () => {
        const r = await relay();
        const shareId = await share(r, CARA, ["docs"]);
        await owner(r, put("docs/page.md"), ...thread("a"));
        let at: readonly [string, string] = ["docs/page.md", TEXT];
        const change = async (path = at[0]) => {
          const content = `${at[1]}, changed`;
          await putBlob(r.h, OWNER, WS, content);
          const before = { objectId: FILE, beforePath: at[0], beforeContent: at[1] };
          const operation = path === at[0] ? "write" : "rename";
          await owner(r, moment(path, content, { ...before, operation }));
          at = [path, content];
        };
        const first = open(r, shareId, access);
        const second = open(r, shareId, access);
        const ben = copyOf(r, BEN, shareId, limit);
        const pull = async () => {
          const messages = await ben.pull();
          expect(ben.holds()).toEqual({ [at[0]]: sha256(at[1]) });
          expect(ben.refused).toEqual([]);
          return messages;
        };
        expect(await pull()).toEqual([]);

        // Renamed, named and saved before the copy asks again.
        await change("docs/new.md");
        first.name();
        await change();
        await owner(r, say("a-2", "a"));
        expect(await pull()).toEqual([]);
        await owner(r, ...thread("b"));
        expect(await pull()).toEqual(["b-1"]);
        const reply = (id: string) => say(`ben-${id}`, id, { authorUserId: BEN });
        expect(await write(r, BEN, shareId, reply("a"))).toBe(403);
        expect(await write(r, BEN, shareId, reply("b"))).toBe(200);

        // Named through a second link too. When the first name ends, the second one goes on.
        await change();
        second.name();
        await owner(r, say("b-2", "b"), ...thread("c"));
        const named = ["b-1", "b-2", "ben-b", "c-1"];
        expect(await pull()).toEqual(named);
        await change();
        first.end();
        await owner(r, say("b-3", "b"));
        expect(await pull()).toEqual(["b-1", "b-2", "b-3", "ben-b", "c-1"]);

        // Nobody named any more: the link opened again gives files alone.
        await change();
        second.end();
        const again = open(r, shareId, access);
        await owner(r, say("b-4", "b"), ...thread("d"));
        const kept = ["b-1", "b-2", "b-3", "ben-b", "c-1"];
        expect(await pull()).toEqual(kept);
        await change("docs/page.md");
        again.name();
        await change();
        await owner(r, say("d-2", "d"), say("b-5", "b"));
        expect(await pull()).toEqual(kept);
        await owner(r, ...thread("e"));
        expect(await pull()).toEqual([...kept, "e-1"].sort());
        await change();
        await pull();
        expect(await threads(r, BEN, shareId)).toEqual(["e"]);
        expect(await threads(r, CARA, shareId)).toEqual(["a", "b", "c", "d", "e"]);
      });

  it("takes nothing from someone invited by name, on the same share or on their own", async () => {
    const r = await relay();
    await owner(r, put("docs/page.md"), ...thread("before"));
    const caras = await share(r, CARA, ["docs"], "view");
    // Cara opens a link to her own share, and Ben one to hers beside his invitation.
    open(r, caras, "edit", CARA).name();
    const bens = await share(r, BEN, ["docs"]);
    open(r, caras, "edit").name();
    await owner(r, ...thread("after"));
    expect(await threads(r, CARA, caras)).toEqual(["after", "before"]);
    expect(await threads(r, BEN, bens)).toEqual(["after", "before"]);
    expect(await threads(r, BEN, caras)).toEqual(["after"]);

    // Once a link's person is named, the owner removes them and invites them to give them the rest.
    open(r, caras, "edit", DAN).name();
    expect(await threads(r, DAN, caras)).toEqual([]);
    const again = { recipientUserId: DAN, paths: ["docs"], access: "comment" };
    const invite = () => r.h(request(OWNER, `/sync/${WS}/shares`, jsonBody(again)));
    expect((await invite()).status).toBe(409);
    const [dan] = r.storage.listActiveShareGrantsForRecipient(caras, DAN);
    r.storage.revokeShareGrant({ shareId: caras, grantId: dan!.grantId, revokedAtMs: 4_000 });
    expect(await threads(r, DAN, await share(r, DAN, ["docs"]))).toEqual(["after", "before"]);

    const { grantId } = r.storage.listActiveShareGrantsForRecipient(caras, CARA)[0]!;
    r.storage.revokeShareGrant({ shareId: caras, grantId, revokedAtMs: 4_000 });
    expect(await threads(r, CARA, caras)).toEqual(["after", "before"]);
  });

  it("goes on from its naming when the owner undoes the removal of its person", async () => {
    const r = await relay();
    await owner(r, put("docs/page.md"), ...thread("before"));
    const shareId = await share(r, CARA, ["docs"]);
    open(r, shareId, "comment").name();
    await owner(r, ...thread("after"));
    const { grantId } = r.storage.listActiveShareGrantsForRecipient(shareId, BEN)[0]!;
    const by = { shareId, actorUserId: OWNER };
    const removed = r.storage.removeShareAccess({ ...by, grantId, nowMs: 5_000 });
    if (!removed.ok || !removed.undo) throw new Error("nothing to undo");
    await owner(r, ...thread("meanwhile"));
    r.storage.undoShareRemoval({ ...by, undoId: removed.undo.undoId, nowMs: 5_001 });
    expect(await threads(r, BEN, shareId)).toEqual(["after", "meanwhile"]);
  });

  it("shares the place, so someone invited later reads the comments from before", async () => {
    const r = await relay();
    await owner(r, put("private/page.md"), ...thread("before"));
    const ended = await share(r, CARA, ["docs"]);
    await owner(r, move("private/page.md", "docs/page.md"));
    const link = open(r, ended, "comment");
    const { grantId } = r.storage.listActiveShareGrantsForRecipient(ended, CARA)[0]!;
    r.storage.revokeShareGrant({ shareId: ended, grantId, revokedAtMs: 4_000 });
    link.name();
    await owner(r, ...thread("after"));
    expect(await threads(r, BEN, ended)).toEqual(["after"]);
    expect(await threads(r, DAN, await share(r, DAN, ["docs"]))).toEqual(["after", "before"]);
  });
});

describe("moving something into a shared place", () => {
  it("leaves its earlier threads with the owner, whole", async () => {
    const r = await relay();
    const shareId = await share(r, BEN, ["docs"]);
    await owner(r, put("private/page.md"), ...thread("before"));
    await owner(r, move("private/page.md", "docs/page.md"), say("later", "before"));
    await owner(r, react("later", "before"), ...thread("after"));
    const seen = await read(r, BEN, shareId);
    expect(await threads(r, BEN, shareId)).toEqual(["after"]);
    for (const hidden of ["before", "later"]) expect(seen.text).not.toContain(hidden);
    const reply = (id: string) => say(`ben-${id}`, id, { authorUserId: BEN });
    expect(await write(r, BEN, shareId, reply("before"))).toBe(403);
    expect(await write(r, BEN, shareId, reply("after"))).toBe(200);
  });

  it("leaves a merged version's threads with the owner", async () => {
    const r = await relay();
    const shareId = await share(r, BEN, ["docs"]);
    await owner(r, put("docs/page.md", "draft"), ...thread("draft"), put("docs/page.md"));
    expect(await threads(r, BEN, shareId)).toEqual([]);
  });

  it("keeps a thread people had when the file leaves and returns, and hides one started away", async () => {
    const r = await relay();
    await owner(r, put("docs/page.md"), ...thread("ours"));
    const shareId = await share(r, BEN, ["docs"]);
    await owner(r, move("docs/page.md", "private/page.md"));
    await owner(r, say("while-away", "ours"), ...thread("away"));
    expect((await read(r, BEN, shareId)).chat).toEqual([]);
    await owner(r, move("private/page.md", "docs/page.md"));
    const seen = await read(r, BEN, shareId);
    expect(seen.messages).toEqual(["ours-1", "while-away"]);
    expect(seen.text).not.toContain("away-1");
  });

  it("alerts nobody about a thread that stays with the owner, and gives no link to it", async () => {
    const r = await relay();
    const shareId = await share(r, BEN, ["docs"]);
    await owner(r, put("private/page.md"), ...thread("before"));
    await owner(r, move("private/page.md", "docs/page.md"), ...thread("after"));
    await owner(r, say("hello", "before"), say("hi", "after"));
    const context = r.storage as unknown as StorageContext;
    for (const [messageId, threadId, open] of [
      ["hello", "before", false],
      ["hi", "after", true],
    ] as const) {
      const row = context.db
        .prepare(
          "SELECT relay_seq FROM sync_relay_log WHERE json_extract(payload_json, '$.messageId') = ?",
        )
        .get(messageId);
      const access = pushMessageAccess(
        context,
        readPushMessage(context, Number(row!.relay_seq))!,
        BEN,
      );
      expect(access?.shareId ?? null, messageId).toBe(open ? shareId : null);
      const { reference } = await r.storage.makeWorkReference({
        workspaceId: WS,
        reader: { kind: "user", userId: OWNER },
        target: { kind: "message", threadId, messageId, channelId: null },
        createdAtMs: 1,
      });
      const { status } = await r.h(request(BEN, `/sync/work-references/${reference}`));
      expect(status, messageId).toBe(open ? 200 : 404);
    }
  });

  // The file is new on this computer, which was offline while the folder was shared.
  it("takes a file made offline by where it arrived, and a thread by where it says it was", async () => {
    for (const [hint, shown] of [
      ["docs/page.md", ["t"]],
      ["private/page.md", []],
    ] as const) {
      const r = await relay();
      const shareId = await share(r, BEN, ["docs"]);
      await owner(r, start("t", { linkedPathHint: hint }), say("m", "t"), put("docs/page.md"));
      expect(await threads(r, BEN, shareId), hint).toEqual(shown);
    }
  });
});

it("says from where a file has comments that came before it, to who reads them", async () => {
  const from = async (r: Relay, shareId: string) => {
    const page = await json(
      await r.h(request(BEN, `/sync/shares/${shareId}/log?since=0&limit=500`)),
    );
    const ops = (page as { ops: Op[] }).ops;
    const start = ops.find((op) => op.opKind === "chat.thread.create")?.relaySeq;
    const files = ops.filter((op) => op.opKind === "moment.append");
    return {
      start,
      places: files.map(({ payload }) => payload.commentsFrom as number | undefined),
    };
  };
  const save = moment("docs/page.md", TEXT, {
    objectId: FILE,
    beforePath: "docs/page.md",
    beforeContent: TEXT,
  });
  for (const access of ["view", "edit"]) {
    const r = await relay();
    const shareId = await share(r, BEN, ["docs"], access);
    // Two threads, and one that says it was elsewhere, before the file and its save.
    await owner(r, start("private", { linkedPathHint: "private/page.md" }));
    await owner(r, start("t", { linkedPathHint: "docs/page.md" }), say("m", "t"));
    await owner(r, start("later", { linkedPathHint: "docs/page.md" }), put("docs/page.md"), save);
    const { start: first, places } = await from(r, shareId);
    expect(places.length, access).toBe(access === "edit" ? 2 : 1);
    for (const place of places) expect(place, access).toBe(first! - 1);
  }
  // Nothing of a thread that stays with the owner, and nothing when the file came first.
  const hidden = await relay();
  const ben = await share(hidden, BEN, ["docs"]);
  await owner(hidden, start("t", { linkedPathHint: "private/page.md" }), put("docs/page.md"));
  expect(await from(hidden, ben)).toEqual({ start: undefined, places: [undefined] });
  const usual = await relay();
  const again = await share(usual, BEN, ["docs"]);
  await owner(usual, put("docs/page.md"), ...thread("t"), save);
  expect((await from(usual, again)).places).toEqual([undefined]);
});

describe("a move the server didn't take", () => {
  const save = (path: string) =>
    moment(path, "newer", { objectId: FILE, beforePath: path, beforeContent: TEXT });

  it("doesn't count, for a thread started after it or a share made after it", async () => {
    const r = await relay();
    await putBlob(r.h, OWNER, WS, "newer");
    const ben = await share(r, BEN, ["docs"]);
    // Refused on the way out: the file, and what is written on it, is still in the share.
    await owner(r, put("docs/page.md"), save("docs/page.md"));
    await owner(r, move("docs/page.md", "private/page.md"), ...thread("still-here"));
    expect(await threads(r, BEN, ben)).toEqual(["still-here"]);
    expect(await copyOf(r, BEN, ben).pull()).toEqual(["still-here-1"]);

    // Refused on the way in: what is written then is private, also once a move goes through.
    const p = await relay();
    await putBlob(p.h, OWNER, WS, "newer");
    const cara = await share(p, CARA, ["docs"]);
    await owner(p, put("private/page.md"), save("private/page.md"));
    await owner(p, move("private/page.md", "docs/page.md"), ...thread("private"));
    expect(await threads(p, CARA, cara)).toEqual([]);
    const taken = { objectId: FILE, operation: "rename", beforePath: "private/page.md" } as const;
    await owner(p, moment("docs/page.md", "newer", { ...taken, beforeContent: "newer" }));
    expect(await threads(p, CARA, cara)).toEqual([]);
  });
});

describe("everyone who has a place", () => {
  it("reads the same threads, whoever was invited first and whoever still is", async () => {
    const r = await relay();
    const ben = await share(r, BEN, ["docs"]);
    await owner(r, put("private/page.md"), ...thread("before"));
    await owner(r, move("private/page.md", "docs/page.md"), ...thread("ours"));
    // Invited while the file is elsewhere.
    await owner(r, move("docs/page.md", "private/page.md"));
    const cara = await share(r, CARA, ["docs"], "view");
    await owner(r, move("private/page.md", "docs/page.md"));
    expect(await threads(r, BEN, ben)).toEqual(["ours"]);
    expect(await threads(r, CARA, cara)).toEqual(["ours"]);
    // The first person leaving reveals nothing to the rest.
    await revoke(r, ben);
    expect(await threads(r, CARA, cara)).toEqual(["ours"]);
    expect(await threads(r, DAN, await share(r, DAN, ["docs"]))).toEqual(["ours"]);
  });

  it("reads the same through a folder inside a shared one", async () => {
    const r = await relay();
    await owner(r, put("docs/page.md"), ...thread("shared"));
    const ben = await share(r, BEN, ["docs"]);
    await owner(r, move("docs/page.md", "docs/sub/page.md"), ...thread("in-sub"));
    const cara = await share(r, CARA, ["docs/sub"]);
    const both = ["in-sub", "shared"];
    expect(await threads(r, BEN, ben)).toEqual(both);
    expect(await threads(r, CARA, cara)).toEqual(both);
  });

  it("doesn't bring a private thread out through a folder shared later inside it", async () => {
    const r = await relay();
    const ben = await share(r, BEN, ["docs"]);
    await owner(r, put("private/page.md"), ...thread("before"));
    await owner(r, move("private/page.md", "docs/sub/page.md"));
    const cara = await share(r, CARA, ["docs/sub"]);
    expect(await threads(r, BEN, ben)).toEqual([]);
    expect(await threads(r, CARA, cara)).toEqual([]);
    // Nor once the wider share ends, until the folder is shared again.
    await revoke(r, ben);
    expect(await threads(r, CARA, cara)).toEqual([]);
    await revoke(r, cara);
    expect(await threads(r, DAN, await share(r, DAN, ["docs/sub"]))).toEqual(["before"]);
  });

  it("doesn't bring one out through a wider folder shared later", async () => {
    const r = await relay();
    const ben = await share(r, BEN, ["docs/sub"]);
    await owner(r, put("private/page.md"), ...thread("before"));
    await owner(r, move("private/page.md", "docs/sub/page.md"), ...thread("ours"));
    const other = { objectId: "other" };
    await owner(r, moment("docs/other.md", TEXT, other));
    await owner(r, start("beside", { linkedObjectId: "other" }));
    const cara = await share(r, CARA, ["docs"]);
    expect(await threads(r, BEN, ben)).toEqual(["ours"]);
    // What nobody had yet comes along.
    expect(await threads(r, CARA, cara)).toEqual(["beside", "ours"]);
  });

  it("shows a thread through any of a share's paths, also when its file moves deeper", async () => {
    const r = await relay();
    await owner(r, put("docs/page.md"), ...thread("ours"));
    const ben = await share(r, BEN, ["docs", "docs/sub"]);
    await owner(r, ...thread("later"), move("docs/page.md", "docs/sub/page.md"));
    expect(await threads(r, BEN, ben)).toEqual(["later", "ours"]);
  });

  it("brings nothing out of three shares inside each other that one of them can't read", async () => {
    const r = await relay();
    const ben = await share(r, BEN, ["a"]);
    await owner(r, put("a/page.md"), ...thread("bens"));
    const cara = await share(r, CARA, ["a/b"]);
    await owner(r, move("a/page.md", "a/b/c/page.md"), ...thread("both"));
    const dan = await share(r, DAN, ["a/b/c"]);
    expect(await threads(r, BEN, ben)).toEqual(["bens", "both"]);
    expect(await threads(r, CARA, cara)).toEqual(["both"]);
    expect(await threads(r, DAN, dan)).toEqual(["both"]);
  });

  it("asks about each place once, however many shares are inside each other", async () => {
    const r = await relay();
    const folders = "abcdefghijkl".split("").map((_, n, all) => all.slice(0, n + 1).join("/"));
    await owner(r, put(`${folders.at(-1)}/page.md`), ...thread("before"));
    let last = "";
    for (const folder of folders) last = await share(r, BEN, [folder]);
    const { db } = r.storage as unknown as StorageContext;
    const prepare = db.prepare.bind(db);
    let asked = 0;
    db.prepare = (sql) => {
      // Each file is also looked up once for threads that came before it.
      if (sql.includes("FROM sync_relay_object_places") && !sql.includes("chat.thread.create"))
        asked += 1;
      return prepare(sql);
    };
    expect(await threads(r, BEN, last)).toEqual(["before"]);
    db.prepare = prepare;
    expect(asked).toBe(folders.length);
  });

  it("keeps a thread from people whose folder the file moved into later", async () => {
    const r = await relay();
    await owner(r, put("docs/page.md"), ...thread("theirs"));
    const ben = await share(r, BEN, ["docs"]);
    const cara = await share(r, CARA, ["docs/sub"]);
    await owner(r, move("docs/page.md", "docs/sub/page.md"));
    expect(await threads(r, BEN, ben)).toEqual(["theirs"]);
    expect(await threads(r, CARA, cara)).toEqual([]);
  });
});

it("keeps what each share showed when the server is updated", async () => {
  const r = await relay();
  await putBlob(r.h, OWNER, WS, "newer");
  const shareId = await share(r, BEN, ["docs"]);
  await revoke(r, await share(r, CARA, ["ended"]));
  const { db } = r.storage as unknown as StorageContext;
  db.exec("DELETE FROM sync_relay_share_removals");
  // One that was undone and ended otherwise, and one that can't be undone, leave nothing either.
  const receipt =
    db.prepare(`INSERT INTO sync_relay_share_removals (undo_id, share_id, owner_user_id,
    expires_at_ms, grants_json, credentials_json, proposals_json, undone, voided)
    VALUES (?, ?, ?, ?, '[]', '[]', '[]', ?, ?)`);
  for (const [name, undone, voided] of [
    ["undone", 1, 0],
    ["void", 0, 1],
  ] as const) {
    const id = await share(r, CARA, [name]);
    db.prepare(
      "UPDATE sync_relay_share_grants SET status = 'revoked', revoked_at_ms = 1 WHERE share_id = ?",
    ).run(id);
    receipt.run(name, id, OWNER, Date.now() + 600_000, undone, voided);
  }
  // Removed just before the update, and brought back after it.
  const undone = await share(r, CARA, ["team"]);
  const inTeam = { objectId: "team" };
  await owner(r, moment("team/plan.md", TEXT, inTeam), start("old", { linkedObjectId: "team" }));
  const by = { shareId: undone, actorUserId: OWNER };
  const removed = r.storage.removeShareAccess({ ...by, nowMs: Date.now() });
  if (!removed.ok || !removed.undo) throw new Error("nothing to undo");
  await owner(r, put("private/page.md"), ...thread("before"));
  await owner(r, move("private/page.md", "docs/page.md"));
  expect(await threads(r, BEN, shareId)).toEqual([]);
  // The server refused the newest change in its log, so only the current files say where it is.
  const save = { objectId: FILE, beforePath: "docs/page.md", beforeContent: TEXT };
  await owner(r, moment("docs/page.md", "newer", save), move("docs/page.md", "private/page.md"));

  // As a server from before shares kept a log position leaves it.
  const path = storagePath(r.storage);
  for (const it of ["TRIGGER sync_relay_object_placed", "TRIGGER sync_relay_object_moved"])
    db.exec(`DROP ${it}`);
  for (const it of ["object_places", "shared_places", "named_link_copies"])
    db.exec(`DROP TABLE sync_relay_${it}`);
  db.exec("DELETE FROM sync_relay_migrations WHERE migration_id = 'shared-comments-v1'");
  closeTestStorage(r.storage);
  const storage = reopenTestStorage(path);
  const updated = { ...r, storage, h: testHandler(storage) };
  expect(await threads(updated, BEN, shareId)).toEqual(["before"]);
  const places = (storage as unknown as StorageContext).db;
  expect(places.prepare("SELECT path FROM sync_relay_shared_places").all()).toEqual([
    { path: "docs" },
    { path: "team" },
  ]);
  storage.undoShareRemoval({ ...by, undoId: removed.undo.undoId, nowMs: Date.now() });
  await owner(updated, start("new", { linkedObjectId: "team" }));
  expect(await threads(updated, CARA, undone)).toEqual(["new", "old"]);
  const moved = (from: string, to: string) =>
    moment(to, "newer", {
      objectId: FILE,
      operation: "rename",
      beforePath: from,
      beforeContent: "newer",
    });
  await owner(updated, moved("docs/page.md", "private/page.md"), ...thread("private"));
  await owner(updated, moved("private/page.md", "docs/page.md"));
  expect(await threads(updated, BEN, shareId)).toEqual(["before"]);
});

// A copy as the engine keeps one (`apply_shared_envelope`): it refuses for good a comment on a file
// that left it, and skips any op older than the last one it applied from the same origin.
function copyOf(r: Relay, as: string, shareId: string, limit = 500) {
  // Each file it ever held, with its path or null once it left.
  const files = new Map<string, string | null>();
  const origins = new Map<string, number>();
  const threads = new Map<string, string>();
  const messages = new Set<string>();
  const contents = new Map<string, unknown>();
  const refused: string[] = [];
  let cursor = 0;
  return {
    /** The comments it refused. */
    refused,
    holds: () =>
      Object.fromEntries(
        [...files].flatMap(([id, path]) => (path === null ? [] : [[path, contents.get(id)]])),
      ),
    places: () => [...files.values()].filter((path) => path !== null).sort(),
    async pull() {
      for (let more = true; more;) {
        const response = await r.h(
          request(as, `/sync/shares/${shareId}/log?since=${cursor}&limit=${limit}`),
        );
        const page = (await json(response)) as {
          ops: Op[];
          nextCursor: number;
          hasMore: boolean;
        };
        expect(page.ops.length).toBeLessThanOrEqual(limit);
        for (const { opKind, originId, originSeq, payload } of page.ops) {
          if (opKind === "moment.append") {
            if (payload.operation !== "delete") {
              files.set(payload.objectId, payload.path);
              contents.set(payload.objectId, payload.payloadAfterBlobSha256);
            } else for (const [id, path] of files) if (path === payload.path) files.set(id, null);
            continue;
          }
          if (originSeq <= (origins.get(originId) ?? -1)) continue;
          origins.set(originId, originSeq);
          if (opKind === "chat.thread.create")
            threads.set(payload.threadId, payload.linkedObjectId);
          else if (opKind !== "chat.message.append") continue;
          else if (
            threads.has(payload.threadId) &&
            files.get(threads.get(payload.threadId)!) !== null
          )
            messages.add(payload.messageId);
          else refused.push(payload.messageId);
        }
        if (page.hasMore) expect(page.nextCursor).toBeGreaterThan(cursor);
        cursor = page.nextCursor;
        more = page.hasMore;
      }
      return [...messages].sort();
    },
  };
}

describe("a copy of a share", () => {
  const save = () =>
    moment("docs/page.md", TEXT, {
      objectId: FILE,
      beforePath: "docs/page.md",
      beforeContent: TEXT,
    });

  for (const access of ["view", "comment", "edit"])
    for (const limit of [500, 8])
      it(`holds every comment that comes with the file, at ${access}, ${limit} ops at a time`, async () => {
        const r = await relay();
        // Comments sent before their file, then a move in, then edits after the comments.
        await owner(r, ...thread("first"), put("private/page.md"), ...thread("private"));
        await owner(
          r,
          moment("docs/other.md", TEXT, { objectId: "other" }),
          start("other", { linkedObjectId: "other" }),
          say("other-1", "other"),
          moment("docs/other.md", TEXT, {
            objectId: "other",
            beforePath: "docs/other.md",
            beforeContent: TEXT,
          }),
        );
        await owner(r, move("private/page.md", "docs/page.md"), save(), ...thread("here"), save());
        const copy = copyOf(r, BEN, await share(r, BEN, ["docs"], access), limit);
        const all = ["first-1", "here-1", "other-1", "private-1"];
        expect(await copy.pull()).toEqual(all);
        await owner(r, say("newer", "private"));
        expect(await copy.pull()).toEqual([...all, "newer"].sort());
      });

  it("holds a version's comments when its file was merged and then shared, and not the other way", async () => {
    const r = await relay();
    const ben = await share(r, BEN, ["docs"]);
    // The file keeps its identity when the version is merged.
    await owner(r, put("docs/page.md", "draft"), ...thread("draft"), put("docs/page.md"));
    await owner(r, ...thread("merged"));
    expect(await copyOf(r, BEN, ben).pull()).toEqual(["merged-1"]);
    await revoke(r, ben);
    await owner(r, moment("notes/other.md", TEXT, { objectId: "other" }));
    const cara = await share(r, CARA, ["docs"]);
    expect(await copyOf(r, CARA, cara).pull()).toEqual(["draft-1", "merged-1"]);
  });

  // The rule decides which threads a returned file shows. How its comments reach a copy is the feed's,
  // and this is what the feed did before the rule. A copy that asked in between never gets some
  // written while the file was away or between a rename and a save, nor a thread that started
  // before the file left.
  it("gets the comments of a file that returned, or was renamed and saved, as the feed has them", async () => {
    for (const [access, renamed] of [
      ["view", ["ours-1"]],
      ["edit", ["ours-1", "renamed"]],
    ] as const) {
      const r = await relay();
      await putBlob(r.h, OWNER, WS, "newer");
      await owner(r, put("docs/page.md"), ...thread("ours"));
      const ben = copyOf(r, BEN, await share(r, BEN, ["docs"], access));
      expect(await ben.pull()).toEqual(["ours-1"]);
      await owner(r, move("docs/page.md", "docs/new.md"), say("renamed", "ours"));
      const save = { objectId: FILE, beforePath: "docs/new.md", beforeContent: TEXT };
      await owner(r, moment("docs/new.md", "newer", save));
      expect(await ben.pull(), access).toEqual(renamed);
      const away = { ...save, beforeContent: "newer", operation: "rename" } as const;
      await owner(r, moment("private/page.md", "newer", away), say("away", "ours"));
      expect(await ben.pull(), access).toEqual(renamed);
      const back = { ...away, beforePath: "private/page.md" };
      await owner(r, moment("docs/new.md", "newer", back), say("back", "ours"));
      const had = ["back", ...renamed];
      expect(await ben.pull(), access).toEqual(had);
      expect(ben.places()).toEqual(["docs/new.md"]);

      await owner(r, ...thread("missed"), moment("private/page.md", "newer", away));
      expect(await ben.pull(), access).toEqual(had);
      await owner(r, moment("docs/new.md", "newer", back), say("missed-2", "missed"));
      await owner(r, say("ours-2", "ours"), ...thread("next"));
      expect(await ben.pull(), access).toEqual([...had, "next-1", "ours-2"].sort());
    }
  });

  it("asks the store as often for one comment as for many", async () => {
    const reads = async (comments: number) => {
      const r = await relay();
      await owner(r, put("docs/page.md"), start("t"));
      await owner(r, ...Array.from({ length: comments }, (_, n) => say(`m${n}`, "t")));
      const shareId = await share(r, BEN, ["docs"]);
      const { db } = r.storage as unknown as StorageContext;
      const prepare = db.prepare.bind(db);
      let asked = 0;
      db.prepare = (sql) => {
        if (/shared_places|object_places|sync_relay_shares WHERE share_id/u.test(sql)) asked += 1;
        return prepare(sql);
      };
      expect((await read(r, BEN, shareId)).messages).toHaveLength(comments);
      db.prepare = prepare;
      return asked;
    };
    // Nor does a save add a place to look through.
    const r = await relay();
    const again = { objectId: FILE, beforePath: "docs/page.md", beforeContent: TEXT };
    await owner(
      r,
      put("docs/page.md"),
      ...[1, 2, 3].map(() => moment("docs/page.md", TEXT, again)),
    );
    const { db } = r.storage as unknown as StorageContext;
    expect(db.prepare("SELECT path FROM sync_relay_object_places").all()).toHaveLength(1);

    // Nor does a place whose name only starts the same.
    for (const path of ["docs", "doc", "docs/sub"]) await share(r, BEN, [path]);
    expect(
      db.prepare("SELECT path, around FROM sync_relay_shared_places ORDER BY place_id").all(),
    ).toEqual([
      { path: "docs", around: "[]" },
      { path: "doc", around: "[]" },
      { path: "docs/sub", around: "[1]" },
    ]);

    const one = await reads(1);
    expect(one).toBeGreaterThan(0);
    expect(await reads(300)).toBe(one);
  });
});

describe("which threads nobody but the owner reads", () => {
  const ask = ({ h }: Relay, as: string, objectId = FILE) =>
    h(request(as, `/sync/${WS}/owner-only-threads?objectId=${objectId}`));
  const only = async (r: Relay, objectId?: string) => {
    const response = await ask(r, OWNER, objectId);
    expect(response.status).toBe(200);
    return ((await json(response)) as { threadIds: string[] }).threadIds.sort();
  };
  const inShare = async (...paths: string[]) => {
    const r = await relay();
    await owner(r, put("private/page.md"), ...thread("before"));
    const ben = await share(r, BEN, paths);
    await owner(r, move("private/page.md", "docs/page.md"), ...thread("after"));
    return { r, ben };
  };

  it("follows each share, move and Undo, and says nothing about a file nobody else has", async () => {
    const { r, ben } = await inShare("docs");
    expect(await only(r)).toEqual(["before"]);
    await owner(r, move("docs/page.md", "private/page.md"), ...thread("away"));
    expect(await only(r)).toEqual([]);
    await owner(r, move("private/page.md", "docs/page.md"));
    expect(await only(r)).toEqual(["away", "before"]);

    const by = { shareId: ben, actorUserId: OWNER };
    const removed = r.storage.removeShareAccess({ ...by, nowMs: 1 });
    if (!removed.ok || !removed.undo) throw new Error("nothing to undo");
    expect(await only(r)).toEqual([]);
    r.storage.undoShareRemoval({ ...by, undoId: removed.undo.undoId, nowMs: 2 });
    expect(await only(r)).toEqual(["away", "before"]);
    // Ended and shared again, everything comes along.
    await revoke(r, ben);
    await share(r, CARA, ["docs"]);
    expect(await only(r)).toEqual([]);
    expect(await only(r, "unknown")).toEqual([]);
  });

  it("isn't asked by, or told to, anyone else", async () => {
    const { r, ben } = await inShare("docs");
    for (const as of [BEN, CARA]) expect((await ask(r, as)).status).toBe(404);
    expect((await read(r, BEN, ben)).text).not.toContain("before");
  });

  it("counts someone invited who hasn't signed in yet, and nobody through a version", async () => {
    const r = await relay();
    await owner(r, put("docs/page.md", "draft"), ...thread("t"), put("docs/page.md"));
    const invited = { recipientEmail: "eve@example.test", paths: ["docs"], access: "view" };
    await createShare(r.h, OWNER, WS, { ...invited, versionId: "draft" });
    expect(await only(r)).toEqual([]);
    await owner(r, move("docs/page.md", "private/page.md"), ...thread("away"));
    await createShare(r.h, OWNER, WS, invited);
    await owner(r, move("private/page.md", "docs/page.md"), ...thread("new"));
    expect(await only(r)).toEqual(["away", "t"]);
  });

  it("leaves out a thread that anyone still reads", async () => {
    const r = await relay();
    await owner(r, put("docs/page.md"), ...thread("before"));
    const shareId = await share(r, CARA, ["docs"]);
    seedLinkGrant(r.storage, { grantId: "link", shareId, secretHash: "hash", access: "comment" });
    const copy = { shareId, grantId: "copy", principalUserId: BEN, parentGrantId: "link" };
    seedDependentGrant(r.storage, { ...copy, createdAtMs: 3_000 });
    const parent = { expectedParentGrantId: "link", expectedParentGeneration: 1 };
    r.storage.promoteShareGrant({ shareId, grantId: "copy", ...parent, guard: () => {} });
    // Cara reads it and Ben, who opened a link, doesn't.
    expect(await threads(r, BEN, shareId)).toEqual([]);
    expect(await only(r)).toEqual([]);

    const cara = r.storage.listActiveShareGrantsForRecipient(shareId, CARA)[0]!;
    r.storage.revokeShareGrant({ shareId, grantId: cara.grantId, revokedAtMs: 4_000 });
    expect(await only(r)).toEqual(["before"]);
    // Dan is named at the same place, on a share of his own beside the link's.
    await share(r, DAN, ["docs"]);
    expect(await only(r)).toEqual([]);
  });

  it("asks shares that give the same once, and none of another place", async () => {
    const { r } = await inShare("docs");
    for (const as of [CARA, DAN]) await share(r, as, ["docs"], as === DAN ? "view" : "edit");
    await share(r, DAN, ["elsewhere"]);
    // Another path beside the one that holds the file changes nothing about it.
    await share(r, DAN, ["docs", "elsewhere"]);
    const shown = vi.spyOn(r.storage, "threadShown");
    expect(await only(r)).toEqual(["before"]);
    expect(shown).toHaveBeenCalledOnce();
  });

  it("asks each named link copy by when it was named", async () => {
    // The one who reads "between" was named first, and opened the link first or second.
    for (const [first, second] of [
      [BEN, DAN],
      [DAN, BEN],
    ] as const) {
      const r = await relay();
      await owner(r, put("docs/page.md"), ...thread("before"));
      const shareId = await share(r, CARA, ["docs"]);
      const copies = {
        [first]: open(r, shareId, "comment", first),
        [second]: open(r, shareId, "comment", second),
      };
      const cara = r.storage.listActiveShareGrantsForRecipient(shareId, CARA)[0]!;
      r.storage.revokeShareGrant({ shareId, grantId: cara.grantId, revokedAtMs: 4_000 });
      copies[BEN]!.name();
      await owner(r, ...thread("between"));
      copies[DAN]!.name();
      expect(await threads(r, BEN, shareId)).toEqual(["between"]);
      expect(await threads(r, DAN, shareId)).toEqual([]);
      expect(await only(r)).toEqual(["before"]);
    }
  });

  it("marks an old thread that names its file by path", async () => {
    const r = await relay();
    const old = logOp("chat.thread.create", {
      threadId: "old",
      title: "",
      createdAtMs: 1,
      linkedAtMs: 1,
      linkedPath: "docs/page.md",
    });
    await owner(r, put("docs/page.md"), old, say("m-old", "old"));
    const shareId = await share(r, CARA, ["docs"]);
    expect(await only(r)).toEqual([]);
    seedLinkGrant(r.storage, { grantId: "link", shareId, secretHash: "hash" });
    const cara = r.storage.listActiveShareGrantsForRecipient(shareId, CARA)[0]!;
    r.storage.revokeShareGrant({ shareId, grantId: cara.grantId, revokedAtMs: 4_000 });
    expect(await only(r)).toEqual(["old"]);
  });

  it("marks every thread on a file others have by a link alone, as a link carries none", async () => {
    const r = await relay();
    await owner(r, put("docs/page.md"), ...thread("t"));
    const shareId = await share(r, CARA, ["docs"]);
    seedLinkGrant(r.storage, { grantId: "link", shareId, secretHash: "hash" });
    expect(await only(r)).toEqual([]);
    const cara = r.storage.listActiveShareGrantsForRecipient(shareId, CARA)[0]!;
    r.storage.revokeShareGrant({ shareId, grantId: cara.grantId, revokedAtMs: 4_000 });
    expect(await only(r)).toEqual(["t"]);
  });

  it("agrees with what each person is sent, whatever the file did", async () => {
    const r = await relay();
    const ids = { [BEN]: await share(r, BEN, ["docs"]), [CARA]: await share(r, CARA, ["docs/a"]) };
    await owner(r, put("private/page.md"));
    const places = ["private", "docs/a", "docs", "docs/a", "private", "docs", "docs/a"];
    const all: string[] = [];
    for (const [n, folder] of places.entries()) {
      if (n > 0) await owner(r, move(`${places[n - 1]}/page.md`, `${folder}/page.md`));
      await owner(r, ...thread(`t${n}`));
      all.push(`t${n}`);
      const sent = new Set<string>();
      for (const [as, shareId] of Object.entries(ids))
        for (const id of await threads(r, as, shareId)) sent.add(id);
      expect(await only(r), folder).toEqual(
        folder === "private" ? [] : all.filter((id) => !sent.has(id)),
      );
    }
  });
});
