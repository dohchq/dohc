import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as Y from "yjs";
import type { SyncRelayHandler } from "./server";
import type { SyncRelayStorage } from "./storage";
import type { StorageContext } from "./storage/context";
import {
  appendLog,
  claimWorkspace,
  closeTestStorages,
  createShare,
  json,
  logOp,
  moment,
  putBlob,
  replayNamedShare,
  request,
  resetOpSeq,
  seedDependentGrant,
  seedLinkGrant,
  sha256,
  testHandler,
  testStorage,
} from "./testing";

// A named recipient with View or Comment reads current files only, as a View
// or Comment link does. Edit keeps the retained history.

afterEach(closeTestStorages);
beforeEach(resetOpSeq);

const GRANTER = "granter";
const WORKSPACE = "workspace-a";

type ServedOp = { relaySeq: number; opKind: string; payload: Record<string, unknown> };

// Every content version the owner replaced or removed before any share existed.
const REPLACED = ["first draft", "old name body", "gone body"];

async function seedHistory(): Promise<{ storage: SyncRelayStorage; h: SyncRelayHandler }> {
  const storage = await testStorage();
  const h = testHandler(storage);
  await claimWorkspace(h, GRANTER, WORKSPACE);
  for (const body of [...REPLACED, "second draft", "moved body"])
    await putBlob(h, GRANTER, WORKSPACE, body);
  await appendLog(h, GRANTER, WORKSPACE, [
    moment("docs/plan.md", "first draft", { objectId: "object-plan" }),
    moment("docs/plan.md", "second draft", {
      objectId: "object-plan",
      beforeContent: "first draft",
      beforePath: "docs/plan.md",
    }),
    moment("docs/old-name.md", "old name body", { objectId: "object-moved" }),
    moment("docs/moved.md", "old name body", {
      objectId: "object-moved",
      operation: "rename",
      beforeContent: "old name body",
      beforePath: "docs/old-name.md",
    }),
    moment("docs/moved.md", "moved body", {
      objectId: "object-moved",
      beforeContent: "old name body",
      beforePath: "docs/moved.md",
    }),
    moment("docs/gone.md", "gone body", { objectId: "object-gone" }),
    moment("docs/gone.md", "gone body", {
      objectId: "object-gone",
      operation: "delete",
      beforeContent: "gone body",
      beforePath: "docs/gone.md",
      // The engine records a delete with the deleted content as its after-hash.
      afterPath: "docs/gone.md",
    }),
  ]);
  return { storage, h };
}

async function readLog(h: SyncRelayHandler, user: string, shareId: string, since = 0) {
  const response = await h(request(user, `/sync/shares/${shareId}/log?since=${since}`));
  expect(response.status, await response.clone().text()).toBe(200);
  const page = await json(response);
  return { ops: page.ops as ServedOp[], nextCursor: page.nextCursor as number, body: page };
}

async function blobStatus(
  h: SyncRelayHandler,
  user: string,
  shareId: string,
  body: string | Uint8Array,
) {
  const response = await h(request(user, `/sync/shares/${shareId}/blobs/${sha256(body)}`));
  return { status: response.status, text: await response.text() };
}

describe("named recipient History by access level", () => {
  for (const access of ["view"] as const) {
    it(`gives a ${access} recipient current files only, through the log and the blob door`, async () => {
      const { h } = await seedHistory();
      const shareId = await createShare(h, GRANTER, WORKSPACE, {
        recipientEmail: "reader@dohc.test",
        paths: ["docs"],
        access,
      });

      const first = await readLog(h, "reader", shareId);
      const served = JSON.stringify(first.body);
      for (const body of REPLACED) expect(served).not.toContain(sha256(body));
      expect([...replayNamedShare(new Map(), first.ops)]).toEqual(
        expect.arrayContaining([
          ["docs/plan.md", sha256("second draft")],
          ["docs/moved.md", sha256("moved body")],
        ]),
      );
      expect(replayNamedShare(new Map(), first.ops).size).toBe(2);
      for (const body of REPLACED) {
        const blob = await blobStatus(h, "reader", shareId, body);
        expect(blob.status).toBe(404);
        expect(blob.text).not.toContain(body);
      }
      expect(await blobStatus(h, "reader", shareId, "second draft")).toEqual({
        status: 200,
        text: "second draft",
      });

      // Following later changes keeps working; what they replace becomes unreadable.
      await putBlob(h, GRANTER, WORKSPACE, "third draft");
      await appendLog(h, GRANTER, WORKSPACE, [
        moment("docs/plan.md", "third draft", {
          objectId: "object-plan",
          beforeContent: "second draft",
          beforePath: "docs/plan.md",
        }),
        moment("docs/renamed.md", "moved body", {
          objectId: "object-moved",
          operation: "rename",
          beforeContent: "moved body",
          beforePath: "docs/moved.md",
        }),
      ]);
      const later = await readLog(h, "reader", shareId, first.nextCursor);
      expect(JSON.stringify(later.body)).not.toContain(sha256("second draft"));
      expect(replayNamedShare(replayNamedShare(new Map(), first.ops), later.ops)).toEqual(
        new Map([
          ["docs/plan.md", sha256("third draft")],
          ["docs/renamed.md", sha256("moved body")],
        ]),
      );
      // A recipient that never read the first page reaches the same files.
      expect(replayNamedShare(new Map(), (await readLog(h, "reader", shareId)).ops)).toEqual(
        new Map([
          ["docs/plan.md", sha256("third draft")],
          ["docs/renamed.md", sha256("moved body")],
        ]),
      );
      expect((await blobStatus(h, "reader", shareId, "second draft")).status).toBe(404);
      expect((await blobStatus(h, "reader", shareId, "third draft")).status).toBe(200);
    });
  }

  // A live note keeps the text its edits deleted. Below Edit no named door
  // serves its document updates: the log filter refuses `ydoc.update`, and
  // every named live-document route requires Edit.
  for (const access of ["view"] as const) {
    it(`gives a ${access} recipient none of a live note's document updates`, async () => {
      const { h } = await seedHistory();
      const doc = new Y.Doc({ gc: false });
      doc.getText("body").insert(0, "the old budget");
      doc.getText("body").delete(0, "the old budget".length);
      doc.getText("body").insert(0, "second draft");
      const update = Y.encodeStateAsUpdate(doc);
      // The update still holds the deleted text.
      expect(Buffer.from(update).toString("utf8")).toContain("old budget");
      const updateSha = await putBlob(h, GRANTER, WORKSPACE, update);
      await appendLog(h, GRANTER, WORKSPACE, [
        logOp("ydoc.update", {
          versionId: "main",
          objectId: "object-plan",
          path: "docs/plan.md",
          contentKind: "plaintext",
          updateBlobSha256: updateSha,
          isBaseState: true,
        }),
      ]);
      const shareId = await createShare(h, GRANTER, WORKSPACE, {
        recipientEmail: "reader@dohc.test",
        paths: ["docs"],
        access,
      });
      const { ops, body } = await readLog(h, "reader", shareId);
      expect(ops.map((op) => op.opKind)).not.toContain("ydoc.update");
      expect(JSON.stringify(body)).not.toContain(updateSha);
      expect((await blobStatus(h, "reader", shareId, update)).status).toBe(404);
    });
  }

  it("serves a current file to a view recipient however many other files once held its bytes", async () => {
    const { h } = await seedHistory();
    await putBlob(h, GRANTER, WORKSPACE, "template");
    const ops = [moment("docs/kept.md", "template", { objectId: "object-kept" })];
    // More objects than the blob route's candidate limit, each newer than the
    // kept file, that held the same bytes and then changed.
    for (let index = 0; index < 65; index += 1) {
      await putBlob(h, GRANTER, WORKSPACE, `filled ${index}`);
      ops.push(
        moment(`docs/note-${index}.md`, "template", { objectId: `object-note-${index}` }),
        moment(`docs/note-${index}.md`, `filled ${index}`, {
          objectId: `object-note-${index}`,
          beforeContent: "template",
          beforePath: `docs/note-${index}.md`,
        }),
      );
    }
    await appendLog(h, GRANTER, WORKSPACE, ops);
    const shareId = await createShare(h, GRANTER, WORKSPACE, {
      recipientEmail: "reader@dohc.test",
      paths: ["docs"],
      access: "view",
    });
    expect(await blobStatus(h, "reader", shareId, "template")).toEqual({
      status: 200,
      text: "template",
    });
  });

  it("gives an edit recipient the retained history, including what came before the share", async () => {
    const { h } = await seedHistory();
    const shareId = await createShare(h, GRANTER, WORKSPACE, {
      recipientEmail: "editor@dohc.test",
      paths: ["docs"],
      access: "edit",
    });
    const served = JSON.stringify((await readLog(h, "editor", shareId)).body);
    for (const body of REPLACED) expect(served).toContain(sha256(body));
    expect(await blobStatus(h, "editor", shareId, "first draft")).toEqual({
      status: 200,
      text: "first draft",
    });
  });

  it("follows the grant's current level when it is lowered or a person is shared again at Edit", async () => {
    const { storage, h } = await seedHistory();
    const shareId = await createShare(h, GRANTER, WORKSPACE, {
      recipientEmail: "someone-else@dohc.test",
      paths: ["docs"],
      access: "edit",
    });
    // A person who converted an Edit link holds an Edit grant that follows the
    // link when the owner narrows it.
    seedLinkGrant(storage, {
      grantId: "grant-link",
      shareId,
      secretHash: "link-secret-hash",
      access: "edit",
    });
    expect(
      seedDependentGrant(storage, {
        shareId,
        parentGrantId: "grant-link",
        grantId: "grant-converted",
        principalUserId: "converted",
        createdAtMs: 2_002,
      }),
    ).toMatchObject({ ok: true });
    expect((await blobStatus(h, "converted", shareId, "first draft")).status).toBe(200);

    expect(
      storage.retuneShareGrant({
        shareId,
        grantId: "grant-link",
        access: "view",
        changedAtMs: 2_003,
        expectedDependentGrantIds: ["grant-converted"],
        guard: () => undefined,
      }),
    ).toMatchObject({ ok: true });
    expect(storage.getShareGrant("grant-converted")).toMatchObject({ access: "view" });
    expect((await blobStatus(h, "converted", shareId, "first draft")).status).toBe(404);
    const lowered = JSON.stringify((await readLog(h, "converted", shareId)).body);
    for (const body of REPLACED) expect(lowered).not.toContain(sha256(body));

    // Raising a named person to Edit is a new share at Edit; it reads history.
    const raised = await createShare(h, GRANTER, WORKSPACE, {
      recipientEmail: "converted@dohc.test",
      paths: ["docs"],
      access: "edit",
    });
    expect((await blobStatus(h, "converted", raised, "first draft")).status).toBe(200);
    expect((await blobStatus(h, "converted", shareId, "first draft")).status).toBe(404);
  });
});

describe("a file moved across the edge of a named share", () => {
  const rename = (from: string, to: string, objectId: string, before: string, after = before) =>
    moment(to, after, {
      objectId,
      operation: "rename",
      beforePath: from,
      beforeContent: before,
    });

  async function sharedDocs(access: "view" | "edit") {
    const storage = await testStorage();
    const h = testHandler(storage);
    await claimWorkspace(h, GRANTER, WORKSPACE);
    for (const body of ["arriving", "leaving", "staying"])
      await putBlob(h, GRANTER, WORKSPACE, body);
    await appendLog(h, GRANTER, WORKSPACE, [
      moment("private/a.md", "arriving", { objectId: "object-a" }),
      moment("docs/b.md", "leaving", { objectId: "object-b" }),
      moment("docs/c.md", "staying", { objectId: "object-c" }),
    ]);
    const shareId = await createShare(h, GRANTER, WORKSPACE, {
      recipientEmail: "reader@dohc.test",
      paths: ["docs"],
      access,
    });
    return { h, shareId };
  }

  it.each(["view", "edit"] as const)(
    "gives a %s recipient the half of the move they can see",
    async (access) => {
      const { h, shareId } = await sharedDocs(access);
      const first = await readLog(h, "reader", shareId);
      const copy = replayNamedShare(new Map(), first.ops);
      expect([...copy.keys()].sort()).toEqual(["docs/b.md", "docs/c.md"]);

      await appendLog(h, GRANTER, WORKSPACE, [
        rename("private/a.md", "docs/a.md", "object-a", "arriving"),
        rename("docs/b.md", "private/b.md", "object-b", "leaving"),
      ]);
      const moved = await readLog(h, "reader", shareId, first.nextCursor);
      const expected = new Map([
        ["docs/a.md", sha256("arriving")],
        ["docs/c.md", sha256("staying")],
      ]);
      expect(moved.ops.map((op) => op.payload.operation)).toEqual(["write", "delete"]);
      expect(replayNamedShare(copy, moved.ops)).toEqual(expected);
      expect(await blobStatus(h, "reader", shareId, "arriving")).toEqual({
        status: 200,
        text: "arriving",
      });

      // A copy opened after the move reaches the same files.
      const whole = await readLog(h, "reader", shareId);
      expect(replayNamedShare(new Map(), whole.ops)).toEqual(expected);
      for (const { body } of [moved, whole]) expect(JSON.stringify(body)).not.toContain("private");

      // Later changes to the file that arrived follow it. The other's don't.
      for (const body of ["arrived, edited", "left, edited"])
        await putBlob(h, GRANTER, WORKSPACE, body);
      await appendLog(h, GRANTER, WORKSPACE, [
        moment("docs/a.md", "arrived, edited", {
          objectId: "object-a",
          beforePath: "docs/a.md",
          beforeContent: "arriving",
        }),
        moment("private/b.md", "left, edited", {
          objectId: "object-b",
          beforePath: "private/b.md",
          beforeContent: "leaving",
        }),
      ]);
      const later = await readLog(h, "reader", shareId, moved.nextCursor);
      expect(replayNamedShare(copy, later.ops).get("docs/a.md")).toBe(sha256("arrived, edited"));
      expect(JSON.stringify(later.body)).not.toContain(sha256("left, edited"));
      expect((await blobStatus(h, "reader", shareId, "left, edited")).status).toBe(404);
      expect((await blobStatus(h, "reader", shareId, "arriving")).status).toBe(404);
    },
  );

  it.each(["view", "edit"] as const)(
    "keeps what a file held before it arrived from a %s recipient",
    async (access) => {
      const { h, shareId } = await sharedDocs(access);
      await putBlob(h, GRANTER, WORKSPACE, "changed as it moved");
      await appendLog(h, GRANTER, WORKSPACE, [
        rename("private/a.md", "docs/a.md", "object-a", "arriving", "changed as it moved"),
      ]);
      const { ops, body } = await readLog(h, "reader", shareId);
      expect(replayNamedShare(new Map(), ops).get("docs/a.md")).toBe(sha256("changed as it moved"));
      expect(JSON.stringify(body)).not.toContain(sha256("arriving"));
      expect((await blobStatus(h, "reader", shareId, "changed as it moved")).status).toBe(200);
      expect((await blobStatus(h, "reader", shareId, "arriving")).status).toBe(404);
    },
  );

  it.each(["view", "edit"] as const)(
    "keeps what a file became as it left from a %s recipient",
    async (access) => {
      const { h, shareId } = await sharedDocs(access);
      await putBlob(h, GRANTER, WORKSPACE, "changed as it left");
      await appendLog(h, GRANTER, WORKSPACE, [
        rename("docs/b.md", "private/b.md", "object-b", "leaving", "changed as it left"),
      ]);
      const { ops, body } = await readLog(h, "reader", shareId);
      expect(replayNamedShare(new Map(), ops).has("docs/b.md")).toBe(false);
      expect(JSON.stringify(body)).not.toContain(sha256("changed as it left"));
      expect((await blobStatus(h, "reader", shareId, "changed as it left")).status).toBe(404);
    },
  );

  it.each(["view", "edit"] as const)(
    "tells a %s recipient nothing of a move the server refused",
    async (access) => {
      const { h, shareId } = await sharedDocs(access);
      const first = await readLog(h, "reader", shareId);
      const copy = replayNamedShare(new Map(), first.ops);
      await putBlob(h, GRANTER, WORKSPACE, "leaving, edited");
      await appendLog(h, GRANTER, WORKSPACE, [
        moment("docs/b.md", "leaving, edited", {
          objectId: "object-b",
          beforePath: "docs/b.md",
          beforeContent: "leaving",
        }),
        // Another device moved the text it still had.
        rename("docs/b.md", "private/b.md", "object-b", "leaving"),
        // A file is already at each of these names.
        rename("docs/c.md", "private/a.md", "object-c", "staying"),
        rename("private/a.md", "docs/c.md", "object-a", "arriving"),
      ]);
      const expected = new Map([
        ["docs/b.md", sha256("leaving, edited")],
        ["docs/c.md", sha256("staying")],
      ]);
      const next = await readLog(h, "reader", shareId, first.nextCursor);
      expect(replayNamedShare(copy, next.ops)).toEqual(expected);
      const whole = await readLog(h, "reader", shareId);
      expect(replayNamedShare(new Map(), whole.ops)).toEqual(expected);
      expect(JSON.stringify(whole.body)).not.toContain(sha256("arriving"));
      expect((await blobStatus(h, "reader", shareId, "arriving")).status).toBe(404);
      expect((await blobStatus(h, "reader", shareId, "leaving, edited")).status).toBe(200);
    },
  );

  it.each(["view", "edit"] as const)(
    "follows a %s recipient's file through several moves",
    async (access) => {
      const { h, shareId } = await sharedDocs(access);
      await appendLog(h, GRANTER, WORKSPACE, [
        rename("private/a.md", "docs/a.md", "object-a", "arriving"),
        rename("docs/a.md", "docs/kept.md", "object-a", "arriving"),
        rename("docs/b.md", "private/b.md", "object-b", "leaving"),
        rename("private/b.md", "docs/back.md", "object-b", "leaving"),
        // Another file takes the name that was left.
        rename("docs/c.md", "docs/b.md", "object-c", "staying"),
      ]);
      const { ops, body } = await readLog(h, "reader", shareId);
      expect(replayNamedShare(new Map(), ops)).toEqual(
        new Map([
          ["docs/kept.md", sha256("arriving")],
          ["docs/back.md", sha256("leaving")],
          ["docs/b.md", sha256("staying")],
        ]),
      );
      expect(JSON.stringify(body)).not.toContain("private");
      for (const content of ["arriving", "leaving", "staying"])
        expect((await blobStatus(h, "reader", shareId, content)).status, content).toBe(200);
    },
  );

  // An Edit reader's copy downloads every version the log names, and stops at one it can't.
  const back = () => rename("private/b.md", "docs/back.md", "object-b", "leaving");
  it.each([
    ["left again", () => [back(), rename("docs/back.md", "private/b.md", "object-b", "leaving")]],
    [
      "was edited and deleted",
      () => [
        back(),
        moment("docs/back.md", "staying", {
          objectId: "object-b",
          beforePath: "docs/back.md",
          beforeContent: "leaving",
        }),
        moment("docs/back.md", "staying", {
          objectId: "object-b",
          operation: "delete",
          beforePath: "docs/back.md",
          beforeContent: "staying",
          afterPath: "docs/back.md",
        }),
      ],
    ],
    ["could not return", () => [rename("private/b.md", "docs/c.md", "object-b", "leaving")]],
  ])("serves an edit recipient every version the log names after a file %s", async (_, then) => {
    const { h, shareId } = await sharedDocs("edit");
    // Sent one at a time, so each takes its place in order.
    for (const op of [rename("docs/b.md", "private/b.md", "object-b", "leaving"), ...then()])
      await appendLog(h, GRANTER, WORKSPACE, [op]);
    const { ops } = await readLog(h, "reader", shareId);
    const named = ops
      .filter(({ payload }) => payload.operation !== "delete")
      .map(({ payload }) => payload.payloadAfterBlobSha256 as string);
    expect(named).toContain(sha256("leaving"));
    for (const hash of named) {
      const response = await h(request("reader", `/sync/shares/${shareId}/blobs/${hash}`));
      expect(response.status).toBe(200);
    }
  });

  it("keeps a refused arrival from an edit recipient once another file has its name", async () => {
    const { h, shareId } = await sharedDocs("edit");
    await putBlob(h, GRANTER, WORKSPACE, "arriving, edited");
    await appendLog(h, GRANTER, WORKSPACE, [
      moment("private/a.md", "arriving, edited", {
        objectId: "object-a",
        beforePath: "private/a.md",
        beforeContent: "arriving",
      }),
      // Another device moved the text it still had.
      rename("private/a.md", "docs/a.md", "object-a", "arriving"),
      moment("docs/a.md", "staying", { objectId: "object-later" }),
    ]);
    const { ops, body } = await readLog(h, "reader", shareId);
    expect(replayNamedShare(new Map(), ops).get("docs/a.md")).toBe(sha256("staying"));
    expect(JSON.stringify(body)).not.toContain(sha256("arriving"));
    expect((await blobStatus(h, "reader", shareId, "arriving")).status).toBe(404);
  });

  it("serves only the shared form of a canvas layout that moved in as another file", async () => {
    const { h, shareId } = await sharedDocs("edit");
    const layout = "canvas-11111111-2222-4333-8444-555555555555/canvas.dohc.json";
    const raw = JSON.stringify({ cards: [{ browser: { url: "https://example.org/receipt" } }] });
    await putBlob(h, GRANTER, WORKSPACE, raw);
    await appendLog(h, GRANTER, WORKSPACE, [
      moment(layout, raw, { objectId: "object-layout" }),
      rename(layout, "docs/backup.json", "object-layout", raw),
    ]);
    const { ops, body } = await readLog(h, "reader", shareId);
    expect(replayNamedShare(new Map(), ops).has("docs/backup.json")).toBe(true);
    expect(JSON.stringify(body)).not.toContain(sha256(raw));
    expect((await blobStatus(h, "reader", shareId, raw)).status).toBe(404);
  });
});

// Main keeps a file when a change to it started from what another computer had replaced, or when
// another file has the name. The log keeps such a change. The owner's other computers don't apply it.
describe("a change the server refused", () => {
  const change = (
    operation: "write" | "rename" | "delete",
    [from, before]: [path: string, content: string],
    [to, after]: [path: string, content: string],
    objectId: string,
  ) => moment(to, after, { objectId, operation, beforePath: from, beforeContent: before });
  const A = "docs/a.txt";
  const B = "docs/b.txt";

  async function shared(access: "view" | "edit") {
    const storage = await testStorage();
    const h = testHandler(storage);
    await claimWorkspace(h, GRANTER, WORKSPACE);
    for (const body of ["old", "new", "newer", "stale", "other", "hidden"])
      await putBlob(h, GRANTER, WORKSPACE, body);
    const send = (...ops: ReturnType<typeof moment>[]) => appendLog(h, GRANTER, WORKSPACE, ops);
    await send(
      moment(A, "old", { objectId: "object-a" }),
      moment(B, "other", { objectId: "object-b" }),
      moment("private/p.txt", "hidden", { objectId: "object-p" }),
    );
    const shareId = await createShare(h, GRANTER, WORKSPACE, {
      recipientEmail: "reader@dohc.test",
      paths: ["docs"],
      access,
    });
    const copy = new Map<string, string>();
    let since = 0;
    /** What the reader's copy holds after its next pull, and what a new copy holds. */
    const follow = async () => {
      const next = await readLog(h, "reader", shareId, since);
      since = next.nextCursor;
      replayNamedShare(copy, next.ops);
      const whole = await readLog(h, "reader", shareId);
      return { copy, whole: replayNamedShare(new Map(), whole.ops), text: JSON.stringify(whole) };
    };
    /** Main's files in the share, as the owner's other computers have them. */
    const main = () =>
      new Map(
        storage
          .readCurrentFileState({
            workspaceId: WORKSPACE,
            versionId: "main",
            selectorPaths: ["docs"],
            limit: 100,
          })
          .files.map((file) => [file.path, file.blobSha256]),
      );
    await follow();
    await send(change("write", [A, "old"], [A, "new"], "object-a"));
    return { storage, h, shareId, send, follow, main };
  }

  const REFUSED = {
    "an outdated delete": () => change("delete", [A, "old"], [A, "old"], "object-a"),
    "an outdated rename": () => change("rename", [A, "old"], ["docs/c.txt", "old"], "object-a"),
    "a rename to a name in use": () => change("rename", [A, "new"], [B, "new"], "object-a"),
    "an outdated save": () => change("write", [A, "old"], [A, "stale"], "object-a"),
    "a new file at a name in use": () => moment(A, "stale", { objectId: "object-late" }),
    "an outdated move out": () =>
      change("rename", [A, "old"], ["private/a.txt", "old"], "object-a"),
  };
  for (const access of ["view", "edit"] as const)
    it.each(Object.entries(REFUSED))(
      `leaves a ${access} recipient's files after %s`,
      async (_, op) => {
        const { h, shareId, send, follow, main } = await shared(access);
        await send(op());
        const { copy, whole } = await follow();
        expect(main()).toEqual(
          new Map([
            [A, sha256("new")],
            [B, sha256("other")],
          ]),
        );
        expect(copy).toEqual(main());
        expect(whole).toEqual(main());
        expect((await blobStatus(h, "reader", shareId, "stale")).status).toBe(404);

        // The next changes Main takes go on from there.
        await send(change("write", [A, "new"], [A, "newer"], "object-a"));
        expect((await follow()).copy).toEqual(main());
        await send(change("delete", [A, "newer"], [A, "newer"], "object-a"));
        const last = await follow();
        expect([...main().keys()]).toEqual([B]);
        expect(last.copy).toEqual(main());
        expect(last.whole).toEqual(main());
      },
    );

  it.each(["view", "edit"] as const)(
    "leaves a %s recipient no file under a refused name once the file is gone",
    async (access) => {
      const { send, follow, main } = await shared(access);
      await send(
        change("rename", [A, "old"], ["docs/c.txt", "old"], "object-a"),
        change("delete", [A, "new"], [A, "new"], "object-a"),
      );
      const { copy, whole } = await follow();
      expect([...main().keys()]).toEqual([B]);
      expect(copy).toEqual(main());
      expect(whole).toEqual(main());
    },
  );

  it.each(["view", "edit"] as const)(
    "still takes away what a %s recipient lost, whatever the server refused before",
    async (access) => {
      const { h, shareId, send, follow, main } = await shared(access);
      await send(change("delete", [A, "old"], [A, "old"], "object-a"));
      await follow();
      await send(
        change("rename", [A, "new"], ["private/a.txt", "new"], "object-a"),
        change("delete", [B, "other"], [B, "other"], "object-b"),
        // Both came too late to bring anything back.
        change("rename", ["private/a.txt", "old"], [A, "old"], "object-a"),
        change("rename", ["private/p.txt", "old"], ["docs/p.txt", "old"], "object-p"),
      );
      const { copy, whole, text } = await follow();
      expect(main().size).toBe(0);
      expect(copy).toEqual(main());
      expect(whole).toEqual(main());
      for (const hidden of ["private", sha256("hidden")]) expect(text).not.toContain(hidden);
      await putBlob(h, GRANTER, WORKSPACE, "after it left");
      await send(
        change("write", ["private/a.txt", "new"], ["private/a.txt", "after it left"], "object-a"),
      );
      expect((await blobStatus(h, "reader", shareId, "after it left")).status).toBe(404);
      if (access === "view")
        for (const body of ["new", "other", "hidden"])
          expect((await blobStatus(h, "reader", shareId, body)).status, body).toBe(404);

      await h(request(GRANTER, `/sync/shares/${shareId}/revoke`, { method: "POST" }));
      await send(change("delete", ["private/a.txt", "old"], ["private/a.txt", "old"], "object-a"));
      expect((await h(request("reader", `/sync/shares/${shareId}/log?since=0`))).ok).toBe(false);
    },
  );

  it("keeps a notice about the file on the recipient's phone until the file is really gone", async () => {
    const { storage, shareId, send } = await shared("view");
    storage.postNotice({
      noticeId: "about-a",
      recipientUserId: "reader",
      reach: { shareId },
      kind: "mention",
      title: "Look at this",
      body: "",
      target: { path: A },
      originInstallId: "install",
      senderUserId: "reader",
      senderLabel: "Reader",
      nowMs: 1,
    });
    const shown = () =>
      storage
        .readNoticeChanges({
          recipientUserId: "reader",
          cursor: null,
          limit: 50,
          nowMs: 2,
          scope: "phone",
        })
        .notices.map((notice) => notice.noticeId)
        .includes("about-a");
    expect(shown()).toBe(true);
    for (const op of Object.values(REFUSED)) {
      await send(op());
      expect(shown()).toBe(true);
    }
    await send(change("rename", [A, "new"], ["private/a.txt", "new"], "object-a"));
    expect(shown()).toBe(false);
    // Too late to bring it back.
    await send(change("rename", ["private/a.txt", "old"], [A, "old"], "object-a"));
    expect(shown()).toBe(false);
  });

  it("knows a refused change from before the server kept places, and a real one", async () => {
    const { storage, send, follow, main } = await shared("edit");
    const forget = () =>
      (storage as StorageContext).db.exec("DELETE FROM sync_relay_object_places");
    await send(change("delete", [A, "old"], [A, "old"], "object-a"));
    forget();
    expect((await follow()).whole).toEqual(main());
    expect(main().size).toBe(2);
    await send(change("delete", [A, "new"], [A, "new"], "object-a"));
    forget();
    const { copy, whole } = await follow();
    expect(main().size).toBe(1);
    expect(copy).toEqual(main());
    expect(whole).toEqual(main());
  });
});
