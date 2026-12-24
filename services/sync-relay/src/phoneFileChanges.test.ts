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
    options: { path?: string; authors?: unknown[]; versionId?: string } = {},
  ) => {
    const before = last.get(objectId);
    const path = options.path ?? before?.path ?? `docs/${objectId}.md`;
    await putBlob(h, "ana", ws, text);
    await appendLog(h, "ana", ws, [
      moment(path, text, {
        objectId,
        momentId,
        versionId: options.versionId ?? "main",
        ...(before && { beforeContent: before.text, beforePath: before.path }),
        ...(before && before.path !== path ? { operation: "rename" } : {}),
      }),
    ]);
    if (!options.versionId) last.set(objectId, { path, text });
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
    expect(await read("big", "b1")).toMatchObject({ comparison: { kind: "too-large" } });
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
    const across = await read("key", "shown");
    expect(across).toMatchObject({ more: true, changes: [{ id: "back" }, { id: "later" }] });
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
