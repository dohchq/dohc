import {
  UnauthorizedError,
  type AccountSession,
  type ResolveAccountSession,
} from "@dohc/workspace-auth/session";
import {
  PHONE_FILE_CHANGES_MAX,
  PHONE_FILE_CHANGES_TEXT_MAX_BYTES,
  PHONE_READS,
} from "@dohc/workspace-contracts/phone-reads";
import { afterEach, describe, expect, it } from "vitest";
import { phoneFileChange, runPhoneFileChanges } from "./phoneFileChanges";
import { saveAccountName } from "./storage/accountNames";
import type { StorageContext } from "./storage/context";
import {
  appendLog,
  claimWorkspace,
  closeTestStorages,
  denialBytes,
  json,
  moment,
  putBlob,
  resetOpSeq,
  testHandler,
  testStorage,
} from "./testing";

afterEach(() => {
  resetOpSeq();
  return closeTestStorages();
});

const ws = "trip";
const resolve: ResolveAccountSession = async (req) => {
  const match = /^Bearer (phone|browser):([\w-]+)$/u.exec(req.headers.get("authorization") ?? "");
  if (!match) throw new UnauthorizedError();
  return {
    userId: match[2]!,
    sessionId: match[1]!,
    expiresAtMs: Number.MAX_SAFE_INTEGER,
    clientKind: match[1] as "phone" | "browser",
  } satisfies AccountSession;
};
const sketch = '{"type":"excalidraw","elements":[]}';

async function fixture() {
  const storage = (await testStorage()) as StorageContext;
  const h = testHandler(storage, { resolvePhoneCapableAccountSession: resolve });
  for (const workspaceId of [ws, "notes"]) await claimWorkspace(h, "ana", workspaceId);
  await claimWorkspace(h, "ben", "bens");
  const ask = (args: unknown, user = "phone:ana", workspaceId = ws) =>
    h(
      new Request(`http://relay.test/sync/${workspaceId}/ops/fileChanges`, {
        method: "POST",
        headers: { authorization: `Bearer ${user}`, "content-type": "application/json" },
        body: JSON.stringify(args),
      }),
    );
  const read = async (objectId: string, since: string) => {
    const response = await ask({ objectId, since });
    expect(response.status, await response.clone().text()).toBe(200);
    return PHONE_READS.fileChanges.parse((await json(response)).result);
  };
  const last = new Map<string, { path: string; text: string }>();
  const write = async (
    objectId: string,
    momentId: string,
    text: string,
    options: {
      path?: string;
      authors?: unknown[];
      versionId?: string;
      /** The text it started from, when that isn't the last one written here. */
      from?: string;
      payload?: Record<string, unknown>;
    } = {},
  ) => {
    const newest = last.get(objectId);
    const before =
      newest && options.from !== undefined ? { ...newest, text: options.from } : newest;
    const path = options.path ?? before?.path ?? `docs/${objectId}.md`;
    await putBlob(h, "ana", ws, text);
    await appendLog(h, "ana", ws, [
      moment(path, text, {
        objectId,
        momentId,
        versionId: options.versionId ?? "main",
        ...(before && { beforeContent: before.text, beforePath: before.path }),
        ...(before && before.path !== path ? { operation: "rename" } : {}),
        ...(options.payload && { payload: options.payload }),
      }),
    ]);
    if (!options.versionId && options.from === undefined) last.set(objectId, { path, text });
    if (options.authors)
      storage.db
        .prepare(
          `UPDATE sync_relay_log SET admitted_author_snapshot_json = ?
             WHERE workspace_id = ? AND json_extract(payload_json, '$.momentId') = ?`,
        )
        .run(JSON.stringify(options.authors), ws, momentId);
  };
  return { h, storage, ask, read, write };
}

const ana = { kind: "human", humanId: "ana", humanName: "Ana" };
const scout = { kind: "agent", agentId: "a", agentName: "Scout", onBehalfOf: "ana" };

describe("what changed in a file since the phone last showed it", () => {
  it("lists every change since then with everyone recorded, and compares the two texts", async () => {
    const { storage, read, write } = await fixture();
    saveAccountName(storage, "ben", "Ben", 1);
    await write("plan", "one", "Pack\n");
    await write("plan", "two", "Pack\nBook\n", { authors: [scout] });
    await write("plan", "three", "Pack\nBook\nPay\n", {
      authors: [ana, { kind: "human", humanId: "ben", humanName: "Ben" }, { kind: "unattributed" }],
    });
    await write("plan", "four", "Pack\nBook it\nPay\n", { authors: [ana] });
    const answer = await read("plan", "one");
    // The owner's own latest edit doesn't hide the agent's before it.
    expect(answer).toEqual({
      ok: true,
      path: "docs/plan.md",
      since: { atMs: 1000 },
      changes: [
        { id: "four", atMs: 1003, by: [{ kind: "you" }] },
        { id: "three", atMs: 1002, by: [{ kind: "you" }, { kind: "person", name: "Ben" }, null] },
        { id: "two", atMs: 1001, by: [{ kind: "agent", name: "Scout", yours: true }] },
      ],
      more: false,
      comparison: { kind: "text", before: "Pack\n", after: "Pack\nBook it\nPay\n" },
    });
    expect(await read("plan", "four")).toMatchObject({ changes: [], more: false });
  });

  it("says when it can't list everything or compare", async () => {
    const { read, write, storage } = await fixture();
    await write("plan", "one", "Pack\n");
    await write("plan", "two", "Book\n");
    // A change the server has no record of, as after a restore, and another file's change.
    await write("other", "elsewhere", "Other\n");
    for (const since of ["gone", "elsewhere"])
      expect(await read("plan", since)).toEqual({
        ok: true,
        path: "docs/plan.md",
        since: null,
        changes: [{ id: "two", atMs: 1001, by: [] }],
        more: true,
        comparison: { kind: "not-kept" },
      });
    await write("sketch", "s1", sketch, { path: "docs/map.excalidraw" });
    await write("sketch", "s2", `${sketch} `);
    expect(await read("sketch", "s1")).toMatchObject({ comparison: { kind: "unsupported" } });
    await write("list", "l1", "fields: []\n", { path: "docs/Tasks/collection.yaml" });
    await write("list", "l2", "fields: [ ]\n");
    expect(await read("list", "l1")).toMatchObject({ comparison: { kind: "unsupported" } });
    await write("big", "b1", "small\n");
    await write("big", "b2", "x".repeat(PHONE_FILE_CHANGES_TEXT_MAX_BYTES + 1));
    expect(await read("big", "b1")).toMatchObject({
      comparison: {
        kind: "too-large",
        limitBytes: PHONE_FILE_CHANGES_TEXT_MAX_BYTES,
        actualBytes: PHONE_FILE_CHANGES_TEXT_MAX_BYTES + 1,
      },
    });
    await write("blob", "z1", "text\n");
    await write("blob", "z2", "a\0b");
    expect(await read("blob", "z1")).toMatchObject({ comparison: { kind: "binary" } });
    await write("busy", "busy-0", "0");
    for (let n = 1; n <= PHONE_FILE_CHANGES_MAX + 1; n++) await write("busy", `busy-${n}`, `${n}`);
    const busy = await read("busy", "busy-0");
    expect(busy).toMatchObject({ more: true, comparison: { kind: "text", before: "0" } });
    expect(busy.ok && busy.changes).toHaveLength(PHONE_FILE_CHANGES_MAX);
    // The text it had then is gone.
    storage.db
      .prepare(
        "DELETE FROM sync_relay_blobs WHERE workspace_id = ? AND sha256 = (SELECT blob_sha256 FROM sync_relay_object_moments WHERE moment_id = 'one')",
      )
      .run(ws);
    expect(await read("plan", "one")).toMatchObject({
      since: { atMs: 1000 },
      comparison: { kind: "not-kept" },
    });
  });

  it("follows the saves the file took, not one that lost to another", async () => {
    const { storage, read, write } = await fixture();
    const marked = (path: string, objectId: string) =>
      phoneFileChange(storage, { workspaceId: ws, userId: "ana", path, objectId }).currentChange
        ?.id;
    await write("tasks", "a", "A\n", { path: "docs/tasks.txt" });
    await write("tasks", "b", "B\n");
    // Saved from A on another computer, and refused: the file still holds B. It claims a size and kind of its own.
    await write("tasks", "c", "C\n", {
      from: "A\n",
      payload: { payloadAfterContentKind: "binary", payloadAfterByteLength: 9_000_000 },
    });
    expect(marked("docs/tasks.txt", "tasks")).toBe("b");
    expect(await read("tasks", "a")).toMatchObject({
      changes: [{ id: "b" }],
      more: true,
      comparison: { kind: "text", before: "A\n", after: "B\n" },
    });
    await write("tasks", "d", "D\n");
    expect(await read("tasks", "b")).toMatchObject({
      since: { atMs: 1001 },
      changes: [{ id: "d" }],
      more: true,
      comparison: { kind: "text", before: "B\n", after: "D\n" },
    });
    // A refused rename doesn't take the file away, or give it another name.
    await write("tasks", "stale-move", "C\n", { from: "C\n", path: "docs/other.txt" });
    expect(marked("docs/tasks.txt", "tasks")).toBe("d");
    expect(await read("tasks", "d")).toMatchObject({
      ok: true,
      path: "docs/tasks.txt",
      changes: [],
    });
    // The owner's page takes a save made from an older text, which replaces the one before it.
    await write("plan", "one", "A\n");
    await write("plan", "two", "B\n");
    await write("plan", "three", "C\n", { from: "A\n" });
    expect(marked("docs/plan.md", "plan")).toBe("three");
    expect(await read("plan", "two")).toMatchObject({
      changes: [{ id: "three" }],
      more: false,
      comparison: { kind: "text", before: "B\n", after: "C\n" },
    });
    expect(await read("plan", "one")).toMatchObject({
      changes: [{ id: "three" }, { id: "two" }],
      more: false,
      comparison: { kind: "text", before: "A\n", after: "C\n" },
    });
  });

  it("credits the save the file took when two computers saved the same thing", async () => {
    const { read, write } = await fixture();
    const nova = { ...scout, agentId: "b", agentName: "Nova" };
    await write("tasks", "a", "A\n", { path: "docs/tasks.txt" });
    await write("tasks", "b", "B\n", { authors: [scout] });
    await write("tasks", "same", "B\n", { from: "A\n", authors: [nova] });
    // The refused save is newer than the one the file holds, so nothing can be told from it.
    expect(await read("tasks", "same")).toMatchObject({ since: null, more: true });
    await write("tasks", "d", "D\n");
    expect(await read("tasks", "a")).toMatchObject({
      changes: [{ id: "d" }, { id: "b", by: [{ name: "Scout" }] }],
      more: true,
    });
    expect(await read("tasks", "b")).toMatchObject({ changes: [{ id: "d" }], more: true });
    // Nor does a stale save of the text the file is about to hold.
    await write("list", "z", "Z\n", { path: "docs/list.txt" });
    await write("list", "a2", "A\n");
    await write("list", "stale", "B\n", { from: "Z\n", authors: [nova] });
    await write("list", "b2", "B\n", { authors: [scout] });
    await write("list", "d2", "D\n");
    expect(await read("list", "a2")).toMatchObject({
      changes: [{ id: "d2" }, { id: "b2", by: [{ name: "Scout" }] }],
      more: true,
    });
    // The same text again after another is a change of its own, and so is a save that changed nothing.
    await write("tasks", "back", "B\n");
    await write("tasks", "again", "B\n");
    await write("tasks", "e", "E\n");
    expect(await read("tasks", "d")).toMatchObject({
      changes: [{ id: "e" }, { id: "again" }, { id: "back" }],
      more: false,
    });
  });

  it.each([
    { kind: "page", path: "docs/any.md" },
    { kind: "text file", path: "docs/any.txt" },
  ])(
    "never lists a save of a $kind that the file didn't take, whatever the order",
    async ({ kind, path }) => {
      const { h, storage } = await fixture();
      // A fixed sequence, so a failure repeats.
      let seed = 7;
      const pick = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
      const texts = ["A\n", "B\n", "C\n"];
      for (const text of texts) await putBlob(h, "ana", ws, text);
      const holds = (objectId: string) =>
        storage.db
          .prepare(
            `SELECT m.moment_id FROM sync_relay_current_files f JOIN sync_relay_object_moments m
             ON m.workspace_id = f.workspace_id AND m.relay_seq = f.state_relay_seq
             WHERE m.workspace_id = ? AND m.object_id = ?`,
          )
          .get(ws, objectId)?.moment_id;
      for (let file = 0; file < 40; file += 1) {
        const objectId = `any-${file}`;
        const at = path.replace("any", objectId);
        const took: string[] = [];
        for (let n = 0; n < 9; n += 1) {
          const momentId = `${objectId}-${n}`;
          await appendLog(h, "ana", ws, [
            moment(at, texts[pick(3)]!, {
              objectId,
              momentId,
              ...(n > 0 && { beforeContent: texts[pick(3)]!, beforePath: at }),
            }),
          ]);
          if (holds(objectId) === momentId) took.push(momentId);
        }
        // From every version the file really held, as the phone would have remembered it.
        for (const [index, since] of took.entries()) {
          const args = { objectId, since };
          const answer = runPhoneFileChanges(storage, { workspaceId: ws, userId: "ana", args });
          if (!answer.ok) throw new Error("The file is there.");
          const listed = answer.changes.map(({ id }) => id).reverse();
          const truth = took.slice(index + 1);
          expect(truth, `${objectId} since ${since}`).toEqual(expect.arrayContaining(listed));
          expect(listed.at(-1)).toBe(truth.at(-1));
          // Only a page can take a save made from an older text, so only a page's list can be unsure.
          if (kind === "text file") expect(listed).toEqual(truth);
          if (listed.length < truth.length) expect(answer.more).toBe(true);
        }
      }
    },
  );

  it("gives the size of a version stored in parts, which has no text of its own to read", async () => {
    const { read, write, storage } = await fixture();
    await write("film", "f1", "small\n", { path: "docs/film.txt" });
    await write("film", "f2", "parts\n", { payload: { payloadAfterByteLength: 12_000_000 } });
    storage.db
      .prepare("DELETE FROM sync_relay_blobs WHERE content = CAST('parts\n' AS BLOB)")
      .run();
    expect(await read("film", "f1")).toMatchObject({
      comparison: { kind: "too-large", actualBytes: 12_000_000 },
    });
  });

  it("starts over after a restore, and lists everyone however many there are", async () => {
    const { read, write, storage } = await fixture();
    await write("plan", "one", "Pack\n");
    await write("plan", "two", "Book\n");
    storage.db
      .prepare(
        `UPDATE sync_relay_workspaces SET epoch_log_floor =
           (SELECT relay_seq FROM sync_relay_object_moments WHERE moment_id = 'one') WHERE workspace_id = ?`,
      )
      .run(ws);
    expect(await read("plan", "one")).toMatchObject({
      since: null,
      changes: [{ id: "two" }],
      more: true,
      comparison: { kind: "not-kept" },
    });
    const many = Array.from({ length: 65 }, (_, n) => ({
      kind: "human",
      humanId: `person-${n}`,
      humanName: `Person ${n}`,
    }));
    await write("plan", "three", "Pay\n", { authors: many });
    const answer = await read("plan", "two");
    expect(answer.ok && answer.changes[0]!.by).toHaveLength(65);
  });

  it("follows a file through a deletion and back", async () => {
    const { h, read, write } = await fixture();
    await write("plan", "one", "Pack\n");
    const at = { objectId: "plan", beforePath: "docs/plan.md" };
    await appendLog(h, "ana", ws, [
      moment("docs/plan.md", "", {
        ...at,
        momentId: "gone",
        operation: "delete",
        beforeContent: "Pack\n",
        afterContent: null,
        afterPath: null,
      }),
      moment("docs/plan.md", "Pack\n", { objectId: "plan", momentId: "restored" }),
    ]);
    await write("plan", "two", "Book\n");
    expect(await read("plan", "one")).toMatchObject({
      since: { atMs: 1000 },
      changes: [{ id: "two" }, { id: "restored" }, { id: "gone" }],
      more: false,
      comparison: { kind: "text", before: "Pack\n", after: "Book\n" },
    });
  });

  it("names a rename, and never a hidden path or what the file held there", async () => {
    const { read, write } = await fixture();
    await write("plan", "one", "Pack\n");
    await write("plan", "two", "Pack\n", { path: "docs/trip.md" });
    expect(await read("plan", "one")).toMatchObject({ renamedFrom: "docs/plan.md" });
    await write("key", "secret", "token=1\n", { path: "docs/.env" });
    await write("key", "still", "token=2\n");
    expect(await read("key", "secret")).toEqual({ ok: false, refusal: "missing" });
    await write("key", "shown", "nothing\n", { path: "docs/key.md" });
    await write("key", "later", "something\n");
    const answer = await read("key", "secret");
    expect(answer).toMatchObject({ since: null, comparison: { kind: "not-kept" } });
    expect(JSON.stringify(answer)).not.toMatch(/token|\.env/u);
    // Between two versions that show, the one that didn't is left out, and the answer says so.
    await write("key", "hidden", "token=3\n", { path: "docs/.env" });
    await write("key", "back", "nothing more\n", { path: "docs/key.md" });
    await write("key", "again", "nothing at all\n");
    const across = await read("key", "shown");
    expect(across).toMatchObject({
      more: true,
      changes: [{ id: "again" }, { id: "later" }],
    });
    expect(JSON.stringify(across)).not.toMatch(/token|\.env/u);
  });

  it("leaves out other versions and files that are gone", async () => {
    const { h, read, write } = await fixture();
    await write("plan", "one", "Pack\n");
    await write("plan", "draft", "Draft\n", { versionId: "draft" });
    expect(await read("plan", "one")).toMatchObject({ changes: [], since: { atMs: 1000 } });
    expect(await read("plan", "draft")).toMatchObject({ since: null });
    await appendLog(h, "ana", ws, [
      moment("docs/plan.md", "", {
        objectId: "plan",
        momentId: "deleted",
        operation: "delete",
        beforeContent: "Pack\n",
        beforePath: "docs/plan.md",
        afterContent: null,
        afterPath: null,
      }),
    ]);
    expect(await read("plan", "one")).toEqual({ ok: false, refusal: "missing" });
    expect(await read("never", "one")).toEqual({ ok: false, refusal: "missing" });
  });

  it("answers only the owner's phone, for a file in the workspace it asked about", async () => {
    const { ask, write, storage } = await fixture();
    await write("plan", "one", "Pack\n");
    const args = { objectId: "plan", since: "one" };
    const missing = await denialBytes(await ask(args, "phone:cara", "nowhere"));
    for (const [user, workspaceId] of [
      ["phone:ben", ws],
      ["phone:cara", ws],
      ["browser:ana", ws],
    ] as const)
      expect(await denialBytes(await ask(args, user, workspaceId)), user).toBe(missing);
    expect((await json(await ask(args, "phone:ana", "notes"))).result).toEqual({
      ok: false,
      refusal: "missing",
    });
    for (const bad of [
      {},
      { objectId: "plan" },
      { ...args, path: "docs/plan.md" },
      { objectId: "", since: "one" },
    ])
      expect((await ask(bad)).status).toBe(400);
    expect((await ask(args)).status).toBe(200);
    storage.setShowOnPhone({ userId: "ana", workspaceId: ws, showOnPhone: false });
    expect(await denialBytes(await ask(args))).toBe(missing);
  });
});
